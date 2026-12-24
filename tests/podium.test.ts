import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { PodiumClient, REPEAT_SEND_WINDOW_MS, normalizeContactIdentifier, normalizePhone, type RecentWriteLookup, type SendMessageInput, type WriteAuditor } from "../src/podium/client.js";
import { JobNimbusApiError } from "../src/jobnimbus/errors.js";
import { STORED_DRAFT_ID_PATTERN, d1DraftStore, newDraftId, type PendingDraftStore } from "../src/podium/draft-store.js";
import { PodiumApiError, safePodiumErrorMessage } from "../src/podium/errors.js";
import { PODIUM_CONNECTION_KEY, PodiumTokenManager, PodiumTokenStore, REFRESH_RACE_RECHECK_MS, decryptJson, encryptJson, type KvLike, type StoredConnection } from "../src/podium/tokens.js";
import { GET_RETRY_PAUSE_MS } from "../src/jobnimbus/client.js";
import { upstreamRequestCount, withRequestCounter } from "../src/request-count.js";
import { createServer } from "../src/server.js";
import { draftHash } from "../src/draft-id.js";
import { MemoryDraftDb } from "./support/memory-drafts.js";

const KEY = "unit-test-podium-token-key-0123456789abcdef";
const SECRET = "podium-client-secret-never-returned";
const SETTINGS = { clientId: "client-id", clientSecret: SECRET, redirectUri: "https://mcp.example/podium/callback", timeoutMs: 1_000 };
const LOCATION = "11111111-1111-4111-8111-111111111111";
const CONVERSATION = "22222222-2222-4222-8222-222222222222";

export class MemoryKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async put(key: string, value: string) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function connected(overrides: Partial<StoredConnection> = {}, now = Date.now()) {
  const kv = new MemoryKv();
  const store = new PodiumTokenStore(kv, KEY);
  await store.save({ access_token: "access-1", refresh_token: "refresh-1", expires_at: now + 3600_000, connected_by: "admin@summit-roofing.example", connected_at: "2026-11-04T00:00:00.000Z", ...overrides });
  return { kv, store };
}

/** The pause before a read retry and the wait before a refresh re-check are instant unless a test passes its own. */
const instant = async (_ms: number) => undefined;

function podiumWith(fetchMock: typeof fetch, store: PodiumTokenStore, audit?: WriteAuditor, now = () => Date.now(), sleep: (ms: number) => Promise<void> = instant, findRecentWrite?: RecentWriteLookup, drafts?: PendingDraftStore) {
  return new PodiumClient({
    findRecentWrite,
    drafts,
    tokens: new PodiumTokenManager(store, SETTINGS, fetchMock, now, sleep),
    store,
    fetchImplementation: fetchMock,
    timeoutMs: 1_000,
    maxResponseBytes: 65_536,
    apiVersion: "2021.04.01",
    audit,
    actorEmail: "ops@summit-roofing.example",
    retry: { sleep },
  });
}

/** Store reads of the Podium connection (each one is a KV read and a decryption). */
const storeReads = (get: { mock: { calls: unknown[][] } }) => get.mock.calls.filter(([key]) => key === PODIUM_CONNECTION_KEY).length;

const call = (fetchMock: ReturnType<typeof vi.fn>, index: number) => {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return { url: new URL(url), init, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
};

describe("Podium token storage", () => {
  it("encrypts tokens at rest and decrypts them with the same key only", async () => {
    const sealed = await encryptJson(KEY, { refresh_token: "secret-refresh" });
    expect(sealed).not.toContain("secret-refresh");
    await expect(decryptJson(KEY, sealed)).resolves.toEqual({ refresh_token: "secret-refresh" });
    await expect(decryptJson("another-key-another-key-another-key-xx", sealed)).rejects.toThrow();
    await expect(encryptJson("short", {})).rejects.toThrow(/32 characters/);
  });

  it("asks for a reconnect when the key changed", async () => {
    const { kv } = await connected();
    const store = new PodiumTokenStore(kv, "a-different-key-a-different-key-12345");
    await expect(store.load()).rejects.toThrow(/reconnect at \/podium\/connect/);
  });

  it("reports not connected without calling Podium", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const store = new PodiumTokenStore(new MemoryKv(), KEY);
    const podium = podiumWith(fetchMock, store);
    const result = await podium.listLocations({}).catch((error) => safePodiumErrorMessage(error));
    expect(result).toMatch(/Podium is not connected yet/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await podium.connectionStatus()).toMatchObject({ connected: false });
  });

  it("refreshes shortly before expiry and keeps the newest refresh token", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now + 60_000 }, now);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ access_token: "access-2", refresh_token: "refresh-2" }))
      .mockResolvedValueOnce(json({ data: [], metadata: {} }));
    await podiumWith(fetchMock, store, undefined, () => now).listLocations({});
    const refresh = call(fetchMock, 0);
    expect(refresh.url.href).toBe("https://api.podium.com/oauth/token");
    expect(refresh.body).toEqual({ client_id: "client-id", client_secret: SECRET, grant_type: "refresh_token", refresh_token: "refresh-1" });
    expect(call(fetchMock, 1).headers.Authorization).toBe("Bearer access-2");
    const saved = await store.load();
    expect(saved).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2" });
    expect(saved!.expires_at).toBe(now + 10 * 3600_000);
  });

  it("keeps the old refresh token when Podium does not return a new one", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ access_token: "access-2", expires_in: 7200 }))
      .mockResolvedValueOnce(json({ data: [], metadata: {} }));
    await podiumWith(fetchMock, store, undefined, () => now).listUsers({});
    expect(await store.load()).toMatchObject({ refresh_token: "refresh-1", expires_at: now + 7_200_000 });
  });

  it("uses a token another request already rotated when its own refresh fails", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      await store.save({ access_token: "access-other", refresh_token: "refresh-other", expires_at: now + 3600_000, connected_by: "a", connected_at: "b" });
      return json({ code: "unauthorized", message: "invalid_grant" }, 400);
    }).mockResolvedValueOnce(json({ data: [], metadata: {} }));
    await podiumWith(fetchMock, store, undefined, () => now).listLocations({});
    expect(call(fetchMock, 1).headers.Authorization).toBe("Bearer access-other");
  });

  it("asks for a reconnect when Podium refuses the refresh token, after one wait and one more store read", async () => {
    const now = Date.now();
    const { kv, store } = await connected({ expires_at: now - 1 }, now);
    const get = vi.spyOn(kv, "get");
    const sleep = vi.fn(instant);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ code: "unauthorized", message: "bad refresh" }, 400));
    const message = await podiumWith(fetchMock, store, undefined, () => now, sleep).listLocations({}).catch(safePodiumErrorMessage);
    expect(message).toMatch(/reconnect at \/podium\/connect/);
    expect(message).not.toContain(SECRET);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(REFRESH_RACE_RECHECK_MS);
    // The first read, the re-read right after the refusal, and the one after the wait.
    expect(storeReads(get)).toBe(3);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([400, 401])("uses the token another isolate saves while the refresh refused with HTTP %i was coming back", async (status) => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    // The other isolate's save lands only during the wait, after the refusal and the first re-read.
    const sleep = vi.fn(async (_ms: number) => {
      await store.save({ access_token: "access-other", refresh_token: "refresh-other", expires_at: now + 3600_000, connected_by: "a", connected_at: "b" });
    });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "unauthorized", message: "invalid_grant" }, status))
      .mockResolvedValueOnce(json({ data: [], metadata: {} }));
    const result = await podiumWith(fetchMock, store, undefined, () => now, sleep).listLocations({});
    expect(result).toMatchObject({ count: 0, incomplete: false });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(REFRESH_RACE_RECHECK_MS);
    expect(call(fetchMock, 0).url.href).toBe("https://api.podium.com/oauth/token");
    expect(call(fetchMock, 1).headers.Authorization).toBe("Bearer access-other");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not use a different stored token that has already expired", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const sleep = vi.fn(async (_ms: number) => {
      await store.save({ access_token: "access-old", refresh_token: "refresh-old", expires_at: now - 1, connected_by: "a", connected_at: "b" });
    });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ code: "unauthorized" }, 400));
    const message = await podiumWith(fetchMock, store, undefined, () => now, sleep).listLocations({}).catch(safePodiumErrorMessage);
    expect(message).toMatch(/reconnect at \/podium\/connect/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not wait or ask for a reconnect when the refresh fails for another reason", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const sleep = vi.fn(instant);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ code: "internal_server_error" }, 503));
    const error = await podiumWith(fetchMock, store, undefined, () => now, sleep).listLocations({}).catch((caught) => caught);
    expect(error).toMatchObject({ status: 503 });
    expect(safePodiumErrorMessage(error)).not.toMatch(/reconnect/);
    expect(sleep).not.toHaveBeenCalled();
    // The token request is never retried, and the read is not retried after it.
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("waits about 300 ms by default before asking for a reconnect", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ code: "unauthorized" }, 400));
    const tokens = new PodiumTokenManager(store, SETTINGS, fetchMock, () => now);
    const started = Date.now();
    await expect(tokens.accessToken()).rejects.toThrow(/reconnect at \/podium\/connect/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(REFRESH_RACE_RECHECK_MS - 50);
  });

  it("refreshes once and retries after a 401", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "unauthenticated" }, 401))
      .mockResolvedValueOnce(json({ access_token: "access-2", refresh_token: "refresh-2" }))
      .mockResolvedValueOnce(json({ data: [{ uid: LOCATION, name: "Summit Roofing - Maple Hollow" }], metadata: {} }));
    const result = await podiumWith(fetchMock, store).listLocations({});
    expect(result.results[0]).toMatchObject({ uid: LOCATION, name: "Summit Roofing - Maple Hollow" });
    expect(call(fetchMock, 2).headers.Authorization).toBe("Bearer access-2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each(["page", 1, ["more"]])("fails a location list whose metadata is %j", async (metadata) => {
    const { store } = await connected();
    await expect(podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: [{ uid: LOCATION, name: "Summit office" }], metadata })), store).listLocations({}))
      .rejects.toThrow("Podium returned an invalid list response.");
  });

  it.each([undefined, null])("keeps a location list whose metadata is %j", async (metadata) => {
    const { store } = await connected();
    const body = metadata === undefined ? { data: [{ uid: LOCATION, name: "Summit office" }] } : { data: [{ uid: LOCATION, name: "Summit office" }], metadata };
    const result = await podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json(body)), store).listLocations({});
    expect(result).toMatchObject({ count: 1, incomplete: false, next_cursor: null });
  });

  it("still reads a contact when metadata is a string", async () => {
    const { store } = await connected();
    const result = await podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", name: "Ana" }, metadata: "page" })), store).getContact("+15555550100");
    expect(result.contact.uid).toBe("c1");
  });
});

describe("Podium token kept for one client (one MCP request)", () => {
  /** Answers every API read; the conversation read gets a conversation. */
  const reads = () => vi.fn<typeof fetch>().mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === `/v4/conversations/${CONVERSATION}`) return json({ data: { uid: CONVERSATION }, metadata: {} });
    return json({ data: [], metadata: {} });
  });

  it("reads the stored token once for all the requests of one client, also when they run together", async () => {
    const { kv, store } = await connected();
    const get = vi.spyOn(kv, "get");
    const fetchMock = reads();
    const podium = podiumWith(fetchMock, store);
    await Promise.all([podium.listLocations({}), podium.listUsers({}), podium.listCalls({})]);
    await podium.getConversation({ uid: CONVERSATION });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls.map((_, index) => call(fetchMock, index).headers.Authorization)).toEqual(Array(5).fill("Bearer access-1"));
    expect(storeReads(get)).toBe(1);

    // Another client (the next MCP request) reads the store again.
    await podiumWith(fetchMock, store).listLocations({});
    expect(storeReads(get)).toBe(2);
  });

  it("does not keep a failed store read", async () => {
    const kv = new MemoryKv();
    const store = new PodiumTokenStore(kv, KEY);
    const fetchMock = reads();
    const podium = podiumWith(fetchMock, store);
    await expect(podium.listLocations({})).rejects.toThrow(/not connected yet/);
    await store.save({ access_token: "access-late", refresh_token: "refresh-late", expires_at: Date.now() + 3600_000, connected_by: "a", connected_at: "b" });
    await podium.listLocations({});
    expect(call(fetchMock, 0).headers.Authorization).toBe("Bearer access-late");
  });

  it("refreshes once when several requests get a 401 together, then keeps the new token", async () => {
    const { kv, store } = await connected();
    const get = vi.spyOn(kv, "get");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input) === "https://api.podium.com/oauth/token") return json({ access_token: "access-2", refresh_token: "refresh-2" });
      const auth = (init!.headers as Record<string, string>).Authorization;
      return auth === "Bearer access-1" ? json({ code: "unauthenticated" }, 401) : json({ data: [], metadata: {} });
    });
    const podium = podiumWith(fetchMock, store);
    await Promise.all([podium.listLocations({}), podium.listUsers({}), podium.listCalls({})]);
    const tokenRequests = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith("/oauth/token")).length;
    expect(tokenRequests()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(7); // three 401s, one refresh, three resends
    const readsAfterRefresh = storeReads(get);
    expect(readsAfterRefresh).toBe(2); // the first read and the refresh's own read

    await podium.listContacts({});
    expect(call(fetchMock, 7).headers.Authorization).toBe("Bearer access-2");
    expect(tokenRequests()).toBe(1);
    expect(storeReads(get)).toBe(readsAfterRefresh);
    expect(await store.load()).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2" });
  });

  it("refreshes again on a later 401 when the first refresh failed", async () => {
    const { store } = await connected();
    let tokenCalls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input) === "https://api.podium.com/oauth/token") {
        tokenCalls += 1;
        return tokenCalls === 1 ? json({ code: "internal_server_error" }, 503) : json({ access_token: "access-2", refresh_token: "refresh-2" });
      }
      const auth = (init!.headers as Record<string, string>).Authorization;
      return auth === "Bearer access-1" ? json({ code: "unauthenticated" }, 401) : json({ data: [], metadata: {} });
    });
    const podium = podiumWith(fetchMock, store);
    await expect(podium.listLocations({})).rejects.toMatchObject({ status: 503 });
    await expect(podium.listUsers({})).resolves.toMatchObject({ count: 0 });
    expect(tokenCalls).toBe(2);
    const last = call(fetchMock, fetchMock.mock.calls.length - 1);
    expect(last.url.pathname).toBe("/v4/users");
    expect(last.headers.Authorization).toBe("Bearer access-2");
  });
});

type Failure = "network" | "timeout" | "cut-off body" | 408 | 429 | 500 | 502 | 503;
const FAILURES: Failure[] = ["network", "timeout", "cut-off body", 429, 500, 502, 503];
function fail(kind: Failure): Promise<Response> {
  if (kind === "network") return Promise.reject(new Error("private transport details"));
  if (kind === "timeout") return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
  if (kind === "cut-off body") {
    return Promise.resolve(new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }), { status: 200 }));
  }
  return Promise.resolve(json({ code: kind === 429 ? "rate_limit" : "internal_server_error" }, kind));
}

describe("Podium read retry", () => {
  /** A client with a fake clock and an instant, recorded pause. */
  async function retrying(fetchMock: typeof fetch, timeoutMs = 1_000) {
    const { store } = await connected();
    const clock = { now: 0 };
    const sleep = vi.fn(async (ms: number) => { clock.now += ms; });
    const podium = new PodiumClient({
      tokens: new PodiumTokenManager(store, SETTINGS, fetchMock), store, fetchImplementation: fetchMock, timeoutMs, maxResponseBytes: 65_536,
      retry: { sleep, now: () => clock.now },
    });
    return { podium, sleep, clock };
  }
  const ok = () => json({ data: [{ uid: LOCATION, name: "Summit Roofing - Maple Hollow" }], metadata: {} });

  it.each(FAILURES)("retries a GET once after %s, counts both attempts and returns the second answer", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(() => fail(kind)).mockResolvedValueOnce(ok());
    const { podium, sleep } = await retrying(fetchMock);
    const { result, count } = await withRequestCounter(async () => {
      const result = await podium.listLocations({});
      return { result, count: upstreamRequestCount() };
    });
    expect(result.results[0]).toMatchObject({ uid: LOCATION });
    expect(count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(call(fetchMock, 1).url.href).toBe(call(fetchMock, 0).url.href);
    expect([call(fetchMock, 0).init.method, call(fetchMock, 1).init.method]).toEqual(["GET", "GET"]);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(GET_RETRY_PAUSE_MS);
  });

  it.each(FAILURES)("sends a GET at most twice when %s repeats, and the error is not a write warning", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => fail(kind));
    const { podium } = await retrying(fetchMock);
    const error = await podium.listLocations({}).catch((caught) => caught);
    expect(error).toBeInstanceOf(PodiumApiError);
    expect((error as PodiumApiError).writeOutcomeUnknown).toBe(false);
    expect(safePodiumErrorMessage(error)).not.toMatch(/unconfirmed/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the status of the last failure", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(() => fail(503)).mockImplementationOnce(() => fail(500));
    const { podium } = await retrying(fetchMock);
    const error = await podium.listLocations({}).catch((caught) => caught);
    expect(error).toMatchObject({ status: 500 });
    expect(safePodiumErrorMessage(error)).toMatch(/server error \(HTTP 500\)/);
  });

  it.each([400, 403, 404, 302])("does not retry HTTP %i", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "bad_request" }, status));
    const { podium, sleep } = await retrying(fetchMock);
    await expect(podium.listLocations({})).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a 401 that comes back after the refresh", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "unauthenticated" }, 401))
      .mockResolvedValueOnce(json({ access_token: "access-2", refresh_token: "refresh-2" }))
      .mockResolvedValueOnce(json({ code: "unauthenticated" }, 401));
    const { podium, sleep } = await retrying(fetchMock);
    const message = await podium.listLocations({}).catch(safePodiumErrorMessage);
    expect(message).toMatch(/reconnect at \/podium\/connect/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries with the refreshed token when the resend after a 401 fails with 503", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "unauthenticated" }, 401))
      .mockResolvedValueOnce(json({ access_token: "access-2", refresh_token: "refresh-2" }))
      .mockImplementationOnce(() => fail(503))
      .mockResolvedValueOnce(ok());
    const { podium } = await retrying(fetchMock);
    await expect(podium.listLocations({})).resolves.toMatchObject({ count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(call(fetchMock, 3).headers.Authorization).toBe("Bearer access-2");
  });

  it.each([
    ["invalid JSON", () => new Response("not json", { status: 200 })],
    ["an oversized body", () => json({ data: [{ name: "y".repeat(70_000) }], metadata: {} })],
  ])("does not retry %s", async (_label, response) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => response());
    const { podium } = await retrying(fetchMock);
    await expect(podium.listLocations({})).rejects.toBeInstanceOf(PodiumApiError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not retry when the read's time budget is nearly spent", async () => {
    const holder: { clock?: { now: number } } = {};
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      // The first attempt used almost all of the budget (two timeouts).
      holder.clock!.now += 2 * 1_000 - 500;
      return json({ code: "internal_server_error" }, 503);
    });
    const setup = await retrying(fetchMock);
    holder.clock = setup.clock;
    await expect(setup.podium.listLocations({})).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(setup.sleep).not.toHaveBeenCalled();
  });

  it("gives the retry only the time left in the budget", async () => {
    const holder: { clock?: { now: number } } = {};
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        // The first attempt took 12 s of the 20 s budget, then failed with 503.
        holder.clock!.now += 12_000;
        return json({ code: "internal_server_error" }, 503);
      })
      .mockResolvedValueOnce(ok());
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const setup = await retrying(fetchMock, 10_000);
      holder.clock = setup.clock;
      await setup.podium.listLocations({});
      // 20 s budget - 12 s used - 0.4 s pause = 7.6 s for the retry (less than the 10 s timeout).
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([10_000, 7_600]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("does not retry the token request a read needs", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("private transport details"));
    const sleep = vi.fn(instant);
    const message = await podiumWith(fetchMock, store, undefined, () => now, sleep).listLocations({}).catch(safePodiumErrorMessage);
    expect(message).toMatch(/token endpoint/);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["get", "put"] as const)("does not retry a read when the token store %s fails during the refresh after a 401", async (operation) => {
    const { kv, store } = await connected();
    const original = { get: kv.get.bind(kv), put: kv.put.bind(kv) };
    let gets = 0;
    vi.spyOn(kv, "get").mockImplementation(async (key) => {
      gets += 1;
      if (operation === "get" && gets > 1) throw new Error("storage unavailable");
      return original.get(key);
    });
    vi.spyOn(kv, "put").mockImplementation(async (key, value) => {
      if (operation === "put") throw new Error("storage unavailable");
      return original.put(key, value);
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) =>
      String(input).endsWith("/oauth/token") ? json({ access_token: "access-2", refresh_token: "refresh-2" }) : json({ code: "unauthenticated" }, 401));
    const sleep = vi.fn(instant);
    const error = await podiumWith(fetchMock, store, undefined, undefined, sleep).listLocations({}).catch((caught) => caught);
    expect(error).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(error)).toBe("Could not reach Podium.");
    expect(sleep).not.toHaveBeenCalled();
    // The 401 read, plus the token request when the store could be read: never a second read or token request.
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(operation === "get" ? ["/v4/locations"] : ["/v4/locations", "/oauth/token"]);
  });

  /** An answer with this status whose body breaks off while it is read. */
  const cutOff = (status: number) => new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }), { status });

  it.each([400, 403, 404, 302])("keeps HTTP %i and does not retry when its error body is cut off", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => cutOff(status));
    const { podium, sleep } = await retrying(fetchMock);
    await expect(podium.listLocations({})).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries a 503 whose error body is cut off", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => cutOff(503)).mockResolvedValueOnce(ok());
    const { podium } = await retrying(fetchMock);
    await expect(podium.listLocations({})).resolves.toMatchObject({ count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("waits a real pause by default", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(() => fail(500)).mockResolvedValueOnce(ok());
    const podium = new PodiumClient({ tokens: new PodiumTokenManager(store, SETTINGS, fetchMock), store, fetchImplementation: fetchMock, timeoutMs: 1_000, maxResponseBytes: 65_536 });
    const started = Date.now();
    await podium.listLocations({});
    expect(Date.now() - started).toBeGreaterThanOrEqual(GET_RETRY_PAUSE_MS - 50);
  });
});

describe("Podium writes are never retried", () => {
  const unknownOutcome: Failure[] = ["network", "timeout", "cut-off body", 408, 429, 500, 502, 503];

  it.each(unknownOutcome)("sends a POST exactly once on %s and marks it unconfirmed", async (kind) => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => fail(kind));
    const sleep = vi.fn(instant);
    const error = await podiumWith(fetchMock, store, undefined, undefined, sleep).createConversationNote({ conversation_uid: CONVERSATION, body: "Called back" }).catch((caught) => caught);
    expect(error).toMatchObject({ writeOutcomeUnknown: true });
    expect(safePodiumErrorMessage(error)).toMatch(/unconfirmed/);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(call(fetchMock, 0).init.method).toBe("POST");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("sends a PATCH exactly once on 503 and marks it unconfirmed", async () => {
    const { store } = await connected();
    const drafts = d1DraftStore(new MemoryDraftDb(), KEY, "ops@summit-roofing.example");
    const contact = () => json({ data: { uid: "c1", name: "Ana", channels: [{ type: "phone", identifier: "+15555550100" }], locations: [{ uid: LOCATION }] }, metadata: {} });
    const draftFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(contact());
    const { draft_id: draftId } = await podiumWith(draftFetch, store, undefined, undefined, undefined, undefined, drafts).updateContact({ identifier: "+15555550100", name: "Ana B" }) as { draft_id: string };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(contact()).mockImplementation(() => fail(503));
    await expect(podiumWith(fetchMock, store, undefined, undefined, undefined, undefined, drafts).updateContact({ confirm: true, draft_id: draftId })).rejects.toMatchObject({ writeOutcomeUnknown: true, status: 503 });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PATCH"]);
  });

  it("sends a POST exactly once on 429", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => fail(429));
    const sleep = vi.fn(instant);
    await expect(podiumWith(fetchMock, store, undefined, undefined, sleep).createConversationNote({ conversation_uid: CONVERSATION, body: "Called back" })).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("Podium reads", () => {
  it.each(["", "{}", '{"data":null}', '{"data":{}}'])("rejects a malformed HTTP 200 contact list %j", async (body) => {
    const { store } = await connected();
    const podium = podiumWith(vi.fn<typeof fetch>().mockResolvedValue(new Response(body)), store);
    await expect(podium.listContacts({})).rejects.toThrow(PodiumApiError);
  });

  it("keeps empty pages and their cursors distinct from a malformed continuation", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: [], metadata: { nextCursor: "more" } }))
      .mockResolvedValueOnce(json({ data: { message: "private provider text" } }))
      .mockResolvedValueOnce(json([]));
    const podium = podiumWith(fetchMock, store);
    const first = await podium.listContacts({});
    expect(first).toEqual({ count: 0, results: [], next_cursor: "more", incomplete: true });
    const failure = await podium.listContacts({ cursor: first.next_cursor! }).catch(safePodiumErrorMessage);
    expect(failure).toBe("Podium returned an invalid list response.");
    expect(call(fetchMock, 1).url.searchParams.get("cursor")).toBe("more");
    await expect(podium.listContacts({})).resolves.toEqual({ count: 0, results: [], next_cursor: null, incomplete: false });
  });

  it("keeps the conversation and reports a malformed older messages page as an error", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION } }))
      .mockResolvedValueOnce(json({ data: null }));
    const result = await podiumWith(fetchMock, store).getConversation({ uid: CONVERSATION, messages_cursor: "older" });
    expect(call(fetchMock, 1).url.searchParams.get("cursor")).toBe("older");
    expect(result.conversation.uid).toBe(CONVERSATION);
    expect(result.messages).toEqual({ status: "error", error: "Podium returned an invalid list response." });
  });

  it("sends the version header, a bounded page and returns the cursor", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({
      data: [{ uid: CONVERSATION, contactName: "Ana", channel: { type: "phone", identifier: "+15555550100" }, closed: false, locationUid: LOCATION, lastItemAt: "2026-11-03T10:00:00Z", secretField: "x" }],
      metadata: { nextCursor: "next-1" },
    }));
    const result = await podiumWith(fetchMock, store).listConversations({ location_uid: LOCATION, limit: 500 });
    const request = call(fetchMock, 0);
    expect(request.url.pathname).toBe("/v4/conversations");
    expect(request.url.searchParams.get("limit")).toBe("100");
    expect(request.url.searchParams.get("locationUid")).toBe(LOCATION);
    expect(request.headers["podium-version"]).toBe("2021.04.01");
    expect(request.init.redirect).toBe("manual");
    expect(result).toMatchObject({ count: 1, next_cursor: "next-1", incomplete: true });
    expect(JSON.stringify(result)).not.toContain("secretField");
  });

  it("sends only the cursor when paging", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ data: [], metadata: {} }));
    await podiumWith(fetchMock, store).listCalls({ cursor: "abc", location_uid: LOCATION, updated_since: "2026-01-01T00:00:00Z" });
    const params = call(fetchMock, 0).url.searchParams;
    expect(params.get("cursor")).toBe("abc");
    for (const filter of ["since", "locationUid", "order"]) expect(params.has(filter), filter).toBe(false);
  });

  it("reads a conversation with shortened messages and keeps a message error separate", async () => {
    const { store } = await connected();
    const long = "x".repeat(1500);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION, contactName: "Ana" }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: [{ uid: "m1", body: long, items: [{ type: "attachment", attachmentUrl: "https://secret.example/file", attachmentContentType: "image/jpeg" }] }], metadata: {} }));
    const result = await podiumWith(fetchMock, store).getConversation({ uid: CONVERSATION, message_limit: 5 });
    expect(call(fetchMock, 1).url.pathname).toBe(`/v4/conversations/${CONVERSATION}/messages`);
    const messages = result.messages as { results: Array<{ body: string; body_truncated: boolean }> };
    expect(messages.results[0]!.body).toHaveLength(1000);
    expect(messages.results[0]!.body_truncated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret.example");

    const failing = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockImplementation(async () => json({ code: "internal_server_error" }, 500));
    const partial = await podiumWith(failing, store).getConversation({ uid: CONVERSATION });
    expect(partial.messages).toMatchObject({ status: "error" });
    expect(failing).toHaveBeenCalledTimes(3); // the conversation, then the messages read and its one retry
  });

  it("reads the messages page in one request without limit, and shows Podium's reason on failure", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: [{ uid: "m1", body: "hi" }, { uid: "m2", body: "yo" }], metadata: { nextCursor: "older-1" } }));
    const result = await podiumWith(fetchMock, store).getConversation({ uid: CONVERSATION, message_limit: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const params = call(fetchMock, 1).url.searchParams;
    expect(params.has("limit")).toBe(false);
    expect(params.get("order")).toBe("desc");
    expect(result.messages).toMatchObject({ count: 2, hidden_in_page: 0, next_cursor: "older-1", incomplete: true });
    expect(result.messages).not.toHaveProperty("next_step");

    const failing = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ code: "invalid_request_values", message: "no inbox permission" }, 400));
    const partial = await podiumWith(failing, store).getConversation({ uid: CONVERSATION });
    expect(failing).toHaveBeenCalledTimes(2);
    expect((partial.messages as { error: string }).error).toMatch(/400.*code=invalid_request_values/);
    expect(JSON.stringify(partial)).not.toContain("no inbox permission");
  });

  it("never returns a cursor that skips messages cut by message_limit", async () => {
    const { store } = await connected();
    const thirteen = Array.from({ length: 13 }, (_, index) => ({ uid: `m${index + 1}`, body: `message ${index + 1}` }));
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: thirteen, metadata: { nextCursor: "older-1" } }));
    const result = await podiumWith(fetchMock, store).getConversation({ uid: CONVERSATION, message_limit: 2 });
    expect(call(fetchMock, 1).url.searchParams.has("limit")).toBe(false);
    const messages = result.messages as { results: Array<{ uid: string }>; next_step: string };
    expect(messages).toMatchObject({ count: 2, hidden_in_page: 11, next_cursor: null, incomplete: true });
    expect(messages.results.map((message) => message.uid)).toEqual(["m1", "m2"]);
    expect(messages.next_step).toMatch(/message_limit=50 to read the whole page/);
    expect(messages.next_step).not.toMatch(/messages_cursor/);

    const page = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: thirteen, metadata: {} }));
    const cursorResult = await podiumWith(page, store).getConversation({ uid: CONVERSATION, message_limit: 3, messages_cursor: "older-1" });
    const cursorParams = call(page, 1).url.searchParams;
    expect(cursorParams.get("cursor")).toBe("older-1");
    expect(cursorParams.has("order")).toBe(false);
    expect(cursorParams.has("limit")).toBe(false);
    expect(cursorResult.messages).toMatchObject({ count: 3, hidden_in_page: 10, next_cursor: null, incomplete: true });
    expect((cursorResult.messages as { next_step: string }).next_step).toMatch(/same messages_cursor/);

    const whole = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: CONVERSATION }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: thirteen, metadata: {} }));
    const wholeResult = await podiumWith(whole, store).getConversation({ uid: CONVERSATION, message_limit: 50 });
    expect(wholeResult.messages).toMatchObject({ count: 13, hidden_in_page: 0, next_cursor: null, incomplete: false });
  });

  it("lists conversations newest activity first unless order is given, and sends no order with a cursor", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ data: [], metadata: {} }));
    const podium = podiumWith(fetchMock, store);
    await podium.listConversations({});
    await podium.listConversations({ since: "2026-11-01T00:00:00Z" });
    await podium.listConversations({ order: "asc" });
    await podium.listConversations({ cursor: "next-1", order: "asc", limit: 20 });
    expect(call(fetchMock, 0).url.searchParams.get("order")).toBe("desc");
    expect(call(fetchMock, 1).url.searchParams.get("order")).toBe("desc");
    expect(call(fetchMock, 2).url.searchParams.get("order")).toBe("asc");
    const paging = call(fetchMock, 3).url.searchParams;
    expect(paging.has("order")).toBe(false);
    expect(paging.get("cursor")).toBe("next-1");
    expect(paging.get("limit")).toBe("20");
  });

  it("finds a contact by a US phone in E.164 form", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", name: "Ana", channels: [{ type: "phone", identifier: "+15555550100", transactionalOptedOutAt: null }] }, metadata: {} }));
    const result = await podiumWith(fetchMock, store).getContact("(555) 555-0100");
    expect(call(fetchMock, 0).url.pathname).toBe("/v4/contacts/%2B15555550100");
    expect(result.contact.channels[0]).toMatchObject({ identifier: "+15555550100" });
  });

  it("returns only the contact view, with at most 20 attributes", async () => {
    const { store } = await connected();
    const attributes = [...Array.from({ length: 20 }, (_, i) => ({ label: `Tag ${i}`, value: `v${i}` })), { label: "Hidden JNID", value: "abc123def456" }];
    const result = await podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", name: "Ana", attributes }, metadata: {} })), store).getContact("+15555550100");
    expect(Object.keys(result)).toEqual(["contact"]);
    expect(result.contact.attributes).toHaveLength(20);
    expect(JSON.stringify(result)).not.toContain("Hidden JNID");
    expect(JSON.stringify(result)).not.toContain("linkAttributes");
  });

  it("fails a contact read whose attributes are not an array of records", async () => {
    const { store } = await connected();
    for (const attributes of ["JNID", 1, [{ label: "JNID", value: "abc123" }, "x"], [null]]) {
      await expect(podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", name: "Ana", attributes }, metadata: {} })), store).getContact("+15555550100"))
        .rejects.toThrow(/contact/);
    }
  });

  it("keeps a contact read whose attributes are missing or null", async () => {
    const { store } = await connected();
    for (const data of [{ uid: "c1", name: "Ana" }, { uid: "c1", name: "Ana", attributes: null }]) {
      const result = await podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data, metadata: {} })), store).getContact("+15555550100");
      expect(result.contact.attributes).toEqual([]);
    }
  });

  it("fails a call read whose hasVoicemail is not a boolean", async () => {
    const { store } = await connected();
    await expect(podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "call-1", status: "missed_call", hasVoicemail: "yes" }, metadata: {} })), store).getCall("call-1"))
      .rejects.toThrow(/call/);
  });

  it("keeps a call read whose hasVoicemail is missing or null", async () => {
    const { store } = await connected();
    for (const data of [{ uid: "call-1", status: "missed_call" }, { uid: "call-1", status: "missed_call", hasVoicemail: null }]) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ data, metadata: {} }));
      const result = await podiumWith(fetchMock, store).getCall("call-1");
      expect(result.call.has_voicemail).toBeNull();
      expect(result.voicemail).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("maps 403 and 429 to clear messages without leaking the token", async () => {
    const { store } = await connected();
    const forbidden = await podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ code: "unauthorized", message: "missing scope for access-1" }, 403)), store).listCalls({}).catch(safePodiumErrorMessage);
    expect(forbidden).toMatch(/403/);
    expect(forbidden).toMatch(/scope/);
    expect(forbidden).not.toContain("access-1");
    const limited = await podiumWith(vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "rate_limit" }, 429)), store).listUsers({}).catch(safePodiumErrorMessage);
    expect(limited).toMatch(/rate-limited/);
  });

  it("rejects oversized responses", async () => {
    const { store } = await connected();
    const big = json({ data: [{ name: "y".repeat(70_000) }], metadata: {} });
    await expect(podiumWith(vi.fn<typeof fetch>().mockResolvedValue(big), store).listLocations({})).rejects.toThrow(/safety limit/);
  });
});

describe("Podium writes", () => {
  const recordingAudit = () => {
    const calls: Array<{ action: string; target: string | null }> = [];
    const audit: WriteAuditor = async (action, target, write) => { calls.push({ action, target }); return write(); };
    return { calls, audit };
  };

  const PHONE_SEND = { location_uid: LOCATION, channel_type: "phone" as const, to: "+15555550100", body: "Hello" };
  const OFFICE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T$/;
  /** Podium's answer to the opt-out read of a recipient it does not know: not opted out. */
  const unknownContact = () => json({ code: "resource_not_found" }, 404);
  /** Podium's answer to a contact read by phone or email: a contact with that one channel (not opted out unless `extra` says so). */
  const knownContact = (identifier: string, extra: Record<string, unknown> = {}) =>
    json({ data: { uid: "c1", name: "Ana B", channels: [{ type: identifier.includes("@") ? "email" : "phone", identifier, ...extra }] }, metadata: {} });
  /** Answers GET /contacts/{identifier} with a Podium contact that has that identifier (the recipient check of a `to` draft). */
  const contactRead = async (url: string | URL | Request) => knownContact(decodeURIComponent(new URL(String(url)).pathname.split("/").pop()!));
  const draftsFor = (db = new MemoryDraftDb(), email = "ops@summit-roofing.example", now?: () => Date) => d1DraftStore(db, KEY, email, now);
  /** A client with a draft store (and optionally an audit, a recent-send lookup and a clock for the token manager). */
  const sender = (fetchMock: typeof fetch, store: PodiumTokenStore, drafts: PendingDraftStore | undefined, audit?: WriteAuditor, findRecentWrite?: RecentWriteLookup) =>
    podiumWith(fetchMock, store, audit, undefined, undefined, findRecentWrite, drafts);

  /** Saves a draft of `input` (Podium answers the recipient check with a contact that has `to`) and returns its draft_id. */
  async function drafted(input: Parameters<PodiumClient["sendMessage"]>[0] = PHONE_SEND, drafts: PendingDraftStore = draftsFor()) {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(contactRead);
    const result = await sender(fetchMock, store, drafts).sendMessage(input) as { draft_id: string };
    return { draftId: result.draft_id, drafts, result };
  }

  /** A confirm in which Podium answers the first read (the opt-out, by default with 404) with `read` and the send with `send`. */
  async function confirmed(draftId: string, drafts: PendingDraftStore, extra: Record<string, unknown> = {}, send: () => Promise<Response> = async () => json({ data: { uid: "msg-1" }, metadata: {} }), findRecentWrite?: RecentWriteLookup, read: (url: string | URL | Request) => Promise<Response> = async () => unknownContact()) {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(read).mockImplementationOnce(send);
    const { calls, audit } = recordingAudit();
    const result = await sender(fetchMock, store, drafts, audit, findRecentWrite).sendMessage({ ...extra, confirm: true, draft_id: draftId }).catch((caught) => caught);
    return { result, fetchMock, calls };
  }

  it("saves a draft with a random pd_ draft_id and its expiry, checks the recipient and its opt-out in one read and sends nothing", async () => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(contactRead);
    const { calls, audit } = recordingAudit();
    const podium = sender(fetchMock, store, draftsFor(db), audit);
    const input = { location_uid: LOCATION, channel_type: "phone" as const, to: "555-555-0100", body: "Hi Ana, your inspection is tomorrow at 9." };
    const result = await podium.sendMessage(input) as Record<string, unknown>;
    expect(result).toMatchObject({
      status: "draft_not_sent",
      draft: {
        location_uid: LOCATION, channel: { type: "phone", identifier: "+15555550100" },
        recipient: { source: "podium_contact", name: "Ana B", conversation_uid: null, jobnimbus_contact_id: null },
        contact_name: null, sender_name: null, subject: null, body: input.body, open_in_inbox: false,
      },
      recipient_source: "podium_contact",
      draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN),
      expires_at_local: expect.stringMatching(OFFICE_TIME),
      next_step: expect.stringContaining("draft_id"),
    });
    expect(result.warnings).toBeUndefined();
    expect(String(result.next_step)).toContain(`can be sent once, until ${result.expires_at_local}`);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(call(fetchMock, 0).init.method).toBe("GET");
    expect(call(fetchMock, 0).url.pathname).toBe("/v4/contacts/%2B15555550100");
    expect(calls).toHaveLength(0);
    expect(db.rows.size).toBe(1);
    expect(JSON.stringify([...db.rows.values()])).not.toContain("inspection");
    // Two identical drafts get different ids: the id is not derived from the content.
    const again = await podium.sendMessage(input) as { draft_id: string };
    expect(again.draft_id).toMatch(STORED_DRAFT_ID_PATTERN);
    expect(again.draft_id).not.toBe(result.draft_id);
    expect(db.rows.size).toBe(2);
  });

  it("says at once that a draft is to an opted-out customer, and saves nothing", async () => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ data: { uid: "c1", channels: [{ type: "phone", identifier: "+15555550100", transactionalOptedOutAt: "2026-10-01T00:00:00Z" }] }, metadata: {} }));
    const result = await sender(fetchMock, store, draftsFor(db)).sendMessage(PHONE_SEND) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "not_sent_opted_out", opted_out_at: "2026-10-01T00:00:00Z", draft: { body: "Hello" } });
    expect(result.draft_id).toBeUndefined();
    expect(db.rows.size).toBe(0);
  });

  it("saves a new-recipient draft with a warning when the opt-out cannot be read (the confirm reads it again)", async () => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "internal_server_error" }, 503));
    const result = await sender(fetchMock, store, draftsFor(db)).sendMessage({ ...PHONE_SEND, new_recipient: true }) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "draft_not_sent", recipient_source: "new_recipient", draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN) });
    expect(result.warnings).toEqual([
      "New recipient (new_recipient: true): this phone or email was not checked against any Podium or JobNimbus record.",
      expect.stringMatching(/^Podium could not be read to check whether this customer opted out; it is checked again before sending\. Podium had a server error \(HTTP 503\)\./),
    ]);
    expect(db.rows.size).toBe(1);
  });

  it.each([
    ["channel_type", { channel_type: undefined }],
    ["to", { to: undefined }],
    ["body", { body: undefined }],
  ])("refuses a draft without %s, before any request, and saves nothing", async (_field, missing) => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>();
    const error = await sender(fetchMock, store, draftsFor(db)).sendMessage({ ...PHONE_SEND, ...missing }).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toBe("A draft needs body and a recipient: conversation_uid (the channel, address and location come from that Podium conversation), or channel_type and to (location_uid only when the account has more than one active location). Nothing was saved or sent.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("saves and sends nothing on a connection without a draft store", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    for (const input of [PHONE_SEND, { confirm: true, draft_id: newDraftId() }]) {
      const error = await sender(fetchMock, store, undefined).sendMessage(input).catch((caught) => caught);
      expect(safePodiumErrorMessage(error)).toMatch(/needs the server's draft store.*Nothing was saved or sent\./);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing when the draft cannot be saved", async () => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    db.failOn = "INSERT";
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(contactRead);
    const error = await sender(fetchMock, store, draftsFor(db)).sendMessage(PHONE_SEND).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toBe("No draft was saved and nothing was sent: the draft store is unavailable.");
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
  });

  it("refuses confirm=true without a draft_id, before any request or audit row", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    const { calls, audit } = recordingAudit();
    const error = await sender(fetchMock, store, draftsFor(), audit).sendMessage({ ...PHONE_SEND, confirm: true }).catch((caught) => caught);
    expect(error).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(error)).toMatch(/confirm=true needs the draft_id .* No message was sent\./);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("answers a draft_id in the JobNimbus form (d + 8 hex) as not a stored message draft: nothing read or sent", async () => {
    const db = new MemoryDraftDb();
    const { result, fetchMock, calls } = await confirmed("d12345678", draftsFor(db), PHONE_SEND);
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toBe("This draft_id is not the id of a stored message draft. No message was sent. Ask for a new draft.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(db.queries).toEqual([]);
  });

  it("confirms with only confirm and draft_id, and sends exactly the stored fields once, audited with a content hash", async () => {
    const db = new MemoryDraftDb();
    const input = { location_uid: LOCATION, channel_type: "email" as const, to: "Ana@Example.com", body: "Your estimate is attached.", subject: "Your roof", contact_name: "Ana", sender_name: "Sam", open_in_inbox: true };
    const { draftId, drafts } = await drafted(input, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts);
    expect(result).toEqual({ status: "sent_to_podium", to: { type: "email", identifier: "ana@example.com" }, recipient_source: "podium_contact", message_uid: "msg-1", note: expect.any(String) });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
    const send = call(fetchMock, 1);
    expect(send.url.pathname).toBe("/v4/messages");
    expect(send.body).toEqual({
      body: "Your estimate is attached.", channel: { type: "email", identifier: "ana@example.com" }, locationUid: LOCATION,
      contactName: "Ana", senderName: "Sam", subject: "Your roof", setOpenInbox: true,
    });
    // The audit target ends in the content hash, never in the text or the draft_id.
    const contentHash = draftHash([LOCATION, "email", "ana@example.com", "Your estimate is attached.", "Your roof", "Ana", "Sam", true]);
    expect(calls).toEqual([{ action: "podium_send_message", target: `${LOCATION}:***@example.com:${contentHash}` }]);
    expect(calls[0]!.target).not.toContain(draftId);
    expect(db.rows.get(draftId)).toMatchObject({ payload: "", used_at: expect.any(String) });
  });

  it("sends a draft whose confirm repeats the same fields, written another way", async () => {
    const { draftId, drafts } = await drafted();
    const { result } = await confirmed(draftId, drafts, { ...PHONE_SEND, to: "(555) 555-0100", open_in_inbox: false });
    expect(result).toMatchObject({ status: "sent_to_podium" });
  });

  it.each([
    ["an unknown draft_id", async () => ({ draftId: newDraftId(), drafts: draftsFor() }), /^This call sent no message: no draft with this draft_id was found\. Drafts expire after 15 minutes\. If it may have been sent before, check the conversation in Podium; otherwise ask for a new draft\.$/],
    ["another coworker's draft_id (answered as not found)", async () => {
      const db = new MemoryDraftDb();
      const { draftId } = await drafted(PHONE_SEND, draftsFor(db, "other@summit-roofing.example"));
      return { draftId, drafts: draftsFor(db, "ops@summit-roofing.example") };
    }, /^This call sent no message: no draft with this draft_id was found\./],
    ["an expired draft", async () => {
      let ms = Date.parse("2026-12-10T15:00:00.000Z");
      const db = new MemoryDraftDb();
      const drafts = draftsFor(db, "ops@summit-roofing.example", () => new Date(ms));
      const { draftId } = await drafted(PHONE_SEND, drafts);
      ms += 15 * 60_000;
      return { draftId, drafts };
    }, /^No message was sent: this draft expired at 2026-12-10 10:15 EST\. Ask for a new draft\.$/],
    ["a draft already used", async () => {
      const { draftId, drafts } = await drafted();
      expect((await confirmed(draftId, drafts)).result).toMatchObject({ status: "sent_to_podium" });
      return { draftId, drafts };
    }, /^This call sent no message: this draft was already used at \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T; each draft can be sent once\. Check the conversation in Podium before drafting this text again\.$/],
  ])("refuses %s: no Podium request and no audit row", async (_case, prepare, message) => {
    const { draftId, drafts } = await prepare();
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, PHONE_SEND);
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toMatch(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("lets exactly one of two concurrent confirms of one draft send", async () => {
    const { draftId, drafts } = await drafted();
    const [first, second] = await Promise.all([confirmed(draftId, drafts), confirmed(draftId, drafts)]);
    const results = [first.result, second.result];
    expect(results.filter((result) => (result as { status?: string }).status === "sent_to_podium")).toHaveLength(1);
    const refused = results.find((result) => result instanceof PodiumApiError);
    expect(safePodiumErrorMessage(refused)).toMatch(/^This call sent no message: this draft was (used or expired a moment ago|already used at)/);
    const posts = [first, second].flatMap(({ fetchMock }) => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"));
    expect(posts).toHaveLength(1);
    expect([...first.calls, ...second.calls]).toHaveLength(1);
  });

  it.each([
    ["body", { body: "Hello again" }],
    ["recipient", { to: "+15555550199" }],
    ["subject", { subject: "Your roof" }],
    ["contact name", { contact_name: "Ana" }],
    ["sender name", { sender_name: "Sam" }],
    ["open in inbox", { open_in_inbox: true }],
    ["location", { location_uid: "44444444-4444-4444-8444-444444444444" }],
    ["channel and recipient", { channel_type: "email", to: "ana@example.com" }],
  ])("blocks a confirm whose %s differs from the stored draft: a new stored draft, nothing sent", async (_field, change) => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    // Podium knows every recipient here; a changed recipient is checked again (one read, which also gives its opt-out).
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, change, undefined, undefined, contactRead);
    const blocked = result as Record<string, unknown>;
    expect(blocked).toMatchObject({ status: "blocked_changed_since_draft", draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN), expires_at_local: expect.stringMatching(OFFICE_TIME), next_step: expect.stringContaining("No message was sent") });
    expect(blocked.draft_id).not.toBe(draftId);
    // The new draft is the stored one with the given fields over it, and it is stored.
    const expected = { ...(change as Record<string, unknown>) };
    const draft = blocked.draft as Record<string, unknown>;
    if ("to" in expected) expect((draft.channel as { identifier: string }).identifier).toBe(expected.to);
    if ("body" in expected) expect(draft.body).toBe(expected.body);
    expect(db.rows.size).toBe(2);
    // Only the opt-out read of the new draft; no send, no audit row; the first draft is still unused.
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)!.used_at).toBeNull();
  });

  it("refuses a changed field that makes the draft invalid, and saves nothing", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    const { result, fetchMock } = await confirmed(draftId, drafts, { channel_type: "email" });
    expect(safePodiumErrorMessage(result)).toBe("Invalid email address.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(1);
  });

  it("refuses the same text again within the window, also from a new draft: no request and no audit row", async () => {
    const drafts = draftsFor();
    const first = await drafted(PHONE_SEND, drafts);
    const second = await drafted(PHONE_SEND, drafts);
    const other = await drafted({ ...PHONE_SEND, body: "Hello, changed" }, drafts);
    const lookups: unknown[][] = [];
    const lookup: RecentWriteLookup = async (...args) => { lookups.push(args); return { started_at: "2026-12-07T15:00:00.000Z", outcome: "unconfirmed" }; };
    const { result, fetchMock, calls } = await confirmed(second.draftId, drafts, {}, undefined, lookup);
    expect(result).toEqual({
      status: "blocked_already_sent",
      draft: expect.objectContaining({ body: "Hello" }),
      draft_id: second.draftId,
      earlier_send: { started_at: "2026-12-07 10:00 EST", outcome: "unconfirmed" },
      blocked_until: "2026-12-07 10:15 EST",
      next_step: "This exact message was already sent or attempted at 2026-12-07 10:00 EST. Check the conversation in Podium. If another send is needed, wait until 2026-12-07 10:15 EST (drafting it again if this draft has expired by then).",
    });
    expect(REPEAT_SEND_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    await confirmed(first.draftId, drafts, {}, undefined, lookup);
    await confirmed(other.draftId, drafts, {}, undefined, lookup);
    // Two drafts of the same text share the audit target; a changed text has its own.
    expect(lookups.map(([action, , window]) => [action, window])).toEqual(Array(3).fill(["podium_send_message", REPEAT_SEND_WINDOW_MS]));
    expect(lookups[0]![1]).toBe(`${LOCATION}:***0100:${draftHash([LOCATION, "phone", "+15555550100", "Hello", null, null, null, false])}`);
    expect(lookups[1]![1]).toBe(lookups[0]![1]);
    expect(lookups[2]![1]).not.toBe(lookups[0]![1]);
  });

  it("rounds blocked_until up to the next whole minute, so the time it gives is never still blocked", async () => {
    const { draftId, drafts } = await drafted();
    const lookup: RecentWriteLookup = async () => ({ started_at: "2026-12-07T15:00:50.000Z", outcome: "ok" });
    const { result } = await confirmed(draftId, drafts, {}, undefined, lookup);
    expect(result).toMatchObject({ status: "blocked_already_sent", earlier_send: { started_at: "2026-12-07 10:00 EST" }, blocked_until: "2026-12-07 10:16 EST" });
    expect((result as { next_step: string }).next_step).toContain("wait until 2026-12-07 10:16 EST");
  });

  it("checks in order: the draft, the earlier send, the opt-out, marks the draft used, then sends", async () => {
    const db = new MemoryDraftDb();
    const inner = draftsFor(db);
    const { draftId } = await drafted(PHONE_SEND, inner);
    const order: string[] = [];
    const drafts: PendingDraftStore = {
      create: (tool, draft) => { order.push("create"); return inner.create(tool, draft); },
      load: (tool, id) => { order.push("load"); return inner.load(tool, id); },
      consume: (tool, id) => { order.push("consume"); return inner.consume(tool, id); },
      peek: (tool, id) => { order.push("peek"); return inner.peek(tool, id); },
    };
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      order.push(init?.method ?? "GET");
      return init?.method === "POST" ? json({ data: { uid: "msg-2" }, metadata: {} }) : unknownContact();
    });
    const lookup: RecentWriteLookup = async () => { order.push("lookup"); return null; };
    const audit: WriteAuditor = async (_action, _target, write) => { order.push("audit"); return write(); };
    const sent = await sender(fetchMock, store, drafts, audit, lookup).sendMessage({ confirm: true, draft_id: draftId });
    expect(sent).toMatchObject({ status: "sent_to_podium", message_uid: "msg-2" });
    expect(order).toEqual(["load", "lookup", "GET", "consume", "audit", "POST"]);
  });

  it("sends nothing and keeps the draft when the audit log cannot be checked for an earlier send", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    const lookup: RecentWriteLookup = async () => { throw new Error("d1 down"); };
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, {}, undefined, lookup);
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toBe("No message was sent: the audit log could not be checked for an earlier send.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)!.used_at).toBeNull();
  });

  it("refuses to send to a contact who opted out after the draft, and keeps the draft unused", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ data: { uid: "c1", channels: [{ type: "phone", identifier: "+15555550100", transactionalOptedOutAt: "2026-10-01T00:00:00Z" }] }, metadata: {} }));
    const { calls, audit } = recordingAudit();
    const result = await sender(fetchMock, store, drafts, audit).sendMessage({ confirm: true, draft_id: draftId });
    expect(result).toMatchObject({ status: "not_sent_opted_out", opted_out_at: "2026-10-01T00:00:00Z" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)!.used_at).toBeNull();
  });

  it("marks a timed-out send as unconfirmed, never retries it, and the draft stays used", async () => {
    const { draftId, drafts } = await drafted();
    const { result, fetchMock } = await confirmed(draftId, drafts, {}, async () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); });
    expect(result).toBeInstanceOf(PodiumApiError);
    expect((result as PodiumApiError).writeOutcomeUnknown).toBe(true);
    expect(safePodiumErrorMessage(result)).toMatch(/do not automatically repeat/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const again = await confirmed(draftId, drafts);
    expect(safePodiumErrorMessage(again.result)).toMatch(/already used at/);
    expect(again.fetchMock).not.toHaveBeenCalled();
  });

  it("does not send when the audit log blocks the write, and does not free the draft", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted({ location_uid: LOCATION, channel_type: "email", to: "Ana@Example.com", body: "Hi" }, draftsFor(db));
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(unknownContact());
    const audit: WriteAuditor = async () => { throw new PodiumApiError("The write was not sent because the audit log is unavailable."); };
    await expect(sender(fetchMock, store, drafts, audit).sendMessage({ confirm: true, draft_id: draftId })).rejects.toThrow(/audit log/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: expect.any(String), payload: "" });
  });

  it.each([
    ["SELECT", "This call sent no message: the stored draft could not be read. Check the conversation in Podium before requesting a new draft."],
    ["UPDATE", "No message was sent: the draft could not be marked as used."],
  ] as const)("sends nothing when the draft store fails on %s", async (verb, message) => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    db.failOn = verb;
    const { result, fetchMock, calls } = await confirmed(draftId, drafts);
    expect(safePodiumErrorMessage(result)).toBe(message);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("refuses a stored payload that is not a message draft", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const recipient = { source: "podium_contact", name: null, conversation_uid: null, jobnimbus_contact_id: null };
    for (const payload of [
      { location_uid: LOCATION, body: "no channel", recipient },
      { location_uid: LOCATION, channel: { type: "phone", identifier: "+15555550100" }, body: "Hi", contact_name: null, sender_name: null, subject: null, open_in_inbox: false, recipient: { ...recipient, source: "somewhere" } },
    ]) {
      const saved = await drafts.create("podium_send_message", payload);
      const { result, fetchMock } = await confirmed(saved.id, drafts);
      expect(safePodiumErrorMessage(result)).toBe("This call sent no message: the stored draft could not be read. Check the conversation in Podium before requesting a new draft.");
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  // ---------- the server resolves the recipient ----------

  const OTHER_LOCATION = "44444444-4444-4444-8444-444444444444";
  /** Podium's answer to GET /conversations/{uid}. */
  const conversationRead = (channel: { type: string; identifier: string | null }, extra: Record<string, unknown> = {}) =>
    json({ data: { uid: CONVERSATION, contactName: "Ana B", channel, locationUid: LOCATION, closed: false, ...extra }, metadata: {} });
  /** A JobNimbus contact reader (the one read the check needs); `getContact` records each jnid asked. */
  const jobnimbusReader = (answer: () => Promise<unknown>) => {
    const asked: string[] = [];
    return { asked, reader: { getContact: async (jnid: string) => { asked.push(jnid); return answer(); } } };
  };
  const JN_CONTACT = { jnid: "jn0contact01", is_active: true, display_name: "Ana B", first_name: "Ana", last_name: "B", mobile_phone: "(555) 555-0100", home_phone: "", work_phone: null, email: "Ana@Example.com" };
  const UNKNOWN_TO = "No Podium contact has this phone number, so no draft was saved and nothing was sent. The recipient can come from conversation_uid (the customer's Podium conversation), from jobnimbus_contact_id (the JobNimbus contact that has this phone number; ops_customer_360 finds it by phone or email), or from new_recipient: true, for a recipient the user says is new (the draft then carries a warning).";

  /** One draft call: returns the result (or the error), the Podium fetch mock and the draft table. */
  async function draftWith(input: SendMessageInput, podiumAnswers: Array<(url: string | URL | Request) => Promise<Response>>, options?: { jobnimbus?: { getContact(jnid: string): Promise<unknown> } }) {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>();
    for (const answer of podiumAnswers) fetchMock.mockImplementationOnce(answer);
    const result = await sender(fetchMock, store, draftsFor(db)).sendMessage(input, options).catch((caught) => caught);
    return { result, fetchMock, db };
  }

  it("resolves a draft from a Podium conversation: channel, address and location come from it, then the opt-out is read", async () => {
    const { result, fetchMock, db } = await draftWith(
      { conversation_uid: CONVERSATION.toUpperCase(), body: "Hello" },
      [async () => conversationRead({ type: "phone", identifier: "+15555550100" }), async () => unknownContact()],
    );
    expect(result).toMatchObject({
      status: "draft_not_sent",
      recipient_source: "podium_conversation",
      draft: {
        location_uid: LOCATION, channel: { type: "phone", identifier: "+15555550100" }, body: "Hello",
        recipient: { source: "podium_conversation", name: "Ana B", conversation_uid: CONVERSATION, jobnimbus_contact_id: null },
      },
    });
    expect((result as Record<string, unknown>).warnings).toBeUndefined();
    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${new URL(String(url)).pathname}`)).toEqual([`GET /v4/conversations/${CONVERSATION}`, "GET /v4/contacts/%2B15555550100"]);
    expect(db.rows.size).toBe(1);
  });

  it.each([
    ["sms", { type: "sms", identifier: "(555) 555-0100" }, { type: "phone", identifier: "+15555550100" }],
    ["text", { type: "text", identifier: "+15555550100" }, { type: "phone", identifier: "+15555550100" }],
    ["email", { type: "email", identifier: "Ana@Example.com" }, { type: "email", identifier: "ana@example.com" }],
  ])("sends a %s conversation on its channel", async (_type, channel, expected) => {
    const { result } = await draftWith({ conversation_uid: CONVERSATION, body: "Hello", location_uid: OTHER_LOCATION }, [async () => conversationRead(channel), async () => unknownContact()]);
    // A location_uid given with the conversation is the sender; the recipient still comes from the conversation.
    expect(result).toMatchObject({ status: "draft_not_sent", draft: { channel: expected, location_uid: OTHER_LOCATION } });
  });

  it.each([
    ["is not found (404)", [async () => json({ code: "resource_not_found" }, 404)], "No Podium conversation with this conversation_uid was found. Nothing was saved or sent."],
    ["cannot be read (503)", [async () => json({ code: "internal_server_error" }, 503), async () => json({ code: "internal_server_error" }, 503)], /^The Podium conversation could not be read, so the recipient could not be checked\. Nothing was saved or sent\. Podium had a server error \(HTTP 503\)/],
    ["is another conversation", [async () => conversationRead({ type: "phone", identifier: "+15555550100" }, { uid: "99999999-9999-4999-8999-999999999999" })], "Podium returned a different conversation than the one asked for, so the recipient could not be checked. Nothing was saved or sent."],
    ["is on a channel this tool does not send on", [async () => conversationRead({ type: "facebook", identifier: "fb-123" })], "This Podium conversation is not a phone (text) or email conversation, so this tool cannot send on it. Nothing was saved or sent."],
    ["has no usable phone", [async () => conversationRead({ type: "phone", identifier: null })], "This Podium conversation has no usable phone number. Nothing was saved or sent."],
    ["names no location", [async () => conversationRead({ type: "phone", identifier: "+15555550100" }, { locationUid: null })], "This Podium conversation names no location; give location_uid. Nothing was saved or sent."],
  ])("refuses a conversation that %s, and saves nothing", async (_case, answers, message) => {
    const { result, fetchMock, db } = await draftWith({ conversation_uid: CONVERSATION, body: "Hello" }, answers as Array<() => Promise<Response>>);
    expect(result).toBeInstanceOf(PodiumApiError);
    if (typeof message === "string") expect(safePodiumErrorMessage(result)).toBe(message);
    else expect(safePodiumErrorMessage(result)).toMatch(message);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(db.rows.size).toBe(0);
  });

  it("refuses a conversation whose phone is only valid after the identifier is cut, and stores no draft", async () => {
    const padded = `${" ".repeat(241)}55555550100000099`;
    expect(padded.length).toBeGreaterThan(256);
    const { result, db } = await draftWith(
      { conversation_uid: CONVERSATION, body: "Hello" },
      [async () => conversationRead({ type: "phone", identifier: padded }), async () => json({ code: "resource_not_found" }, 404)],
    );
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toBe("This Podium conversation has no usable phone number. Nothing was saved or sent.");
    expect(db.rows.size).toBe(0);
  });

  it("refuses a conversation whose channel is not a record, and stores no draft", async () => {
    const { result, db } = await draftWith(
      { conversation_uid: CONVERSATION, body: "Hello" },
      [async () => json({ data: { uid: CONVERSATION, contactName: "Ana B", channel: "phone", locationUid: LOCATION, closed: false }, metadata: {} })],
    );
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(db.rows.size).toBe(0);
  });

  // ---------- the one Podium location needs no lookup by the model ----------

  const listOf = (locations: unknown[], metadata: Record<string, unknown> = {}) => async () => json({ data: locations, metadata });
  const OFFICE = { uid: LOCATION, name: "Summit office", archived: false };
  const TO = { channel_type: "phone" as const, to: "(555) 555-0100", body: "Hello" };
  const paths = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit).method} ${new URL(String(url)).pathname}`);

  it.each([
    ["a Podium contact", {}, [contactRead], undefined],
    ["a JobNimbus contact", { jobnimbus_contact_id: JN_CONTACT.jnid }, [async () => unknownContact()], JN_CONTACT],
    ["a new recipient", { new_recipient: true }, [async () => unknownContact()], undefined],
  ])("uses the account's one location when to names %s without location_uid, in both draft tools, and stores it", async (_source, extra, answers, contact) => {
    for (const tool of ["sendMessage", "previewMessage"] as const) {
      const { store } = await connected();
      const drafts = draftsFor();
      const fetchMock = vi.fn<typeof fetch>();
      // An archived location does not count.
      for (const answer of [listOf([OFFICE, { uid: OTHER_LOCATION, name: "Old office", archived: true }]), ...answers]) fetchMock.mockImplementationOnce(answer);
      const result = await sender(fetchMock, store, drafts)[tool]({ ...TO, ...extra }, { jobnimbus: jobnimbusReader(async () => contact).reader }) as unknown as Record<string, unknown>;
      expect(result.status).toBe("draft_not_sent");
      expect(paths(fetchMock)).toEqual(["GET /v4/locations", "GET /v4/contacts/%2B15555550100"]);
      expect(await drafts.load("podium_send_message", String(result.draft_id))).toMatchObject({ state: "ready", draft: { location_uid: LOCATION } });
    }
  });

  it.each([
    ["two locations", [listOf([OFFICE, { uid: OTHER_LOCATION, name: "Second office" }])], new RegExp(`^The account has more than one active Podium location, so to also needs location_uid: Summit office \\(${LOCATION}\\), Second office \\(${OTHER_LOCATION}\\)\\. Nothing was saved or sent\\.$`)],
    ["one location and a next page", [listOf([OFFICE], { nextCursor: "more" })], new RegExp(`Summit office \\(${LOCATION}\\), and more`)],
    ["only archived locations", [listOf([{ ...OFFICE, archived: true }])], /^Podium lists no active location.*Nothing was saved or sent\.$/],
    ["no location", [listOf([])], /^Podium lists no active location/],
    ["a failed read (HTTP 500)", [async () => json({}, 500), async () => json({}, 500)], /^The Podium locations could not be read.*Nothing was saved or sent\. Podium had a server error/],
    ["an answer without a list", [async () => json({ data: { uid: LOCATION }, metadata: {} })], /^The Podium locations could not be read/],
    ["an answer that is not JSON", [async () => new Response("<html>")], /^The Podium locations could not be read/],
    ["a location without a usable uid", [listOf([{ name: "Summit office" }])], /^The Podium locations could not be read/],
  ])("refuses a to without location_uid on %s, and saves nothing", async (_case, answers, message) => {
    const { result, fetchMock, db } = await draftWith(TO, answers as Array<() => Promise<Response>>);
    expect(result).toBeInstanceOf(PodiumApiError);
    expect(safePodiumErrorMessage(result)).toMatch(message);
    expect(new Set(paths(fetchMock))).toEqual(new Set(["GET /v4/locations"]));
    expect(db.rows.size).toBe(0);
  });

  it("reads no locations with a location_uid, with a conversation, on a confirm, or for an input that is wrong anyway", async () => {
    const given = await draftWith({ ...TO, location_uid: OTHER_LOCATION }, [contactRead]);
    expect(given.result).toMatchObject({ status: "draft_not_sent", draft: { location_uid: OTHER_LOCATION } });
    expect(paths(given.fetchMock)).toEqual(["GET /v4/contacts/%2B15555550100"]);
    const conversation = await draftWith({ conversation_uid: CONVERSATION, body: "Hello" }, [async () => conversationRead({ type: "phone", identifier: "+15555550100" }), async () => unknownContact()]);
    expect(paths(conversation.fetchMock)).not.toContain("GET /v4/locations");

    const { draftId, drafts } = await drafted();
    const sent = await confirmed(draftId, drafts);
    expect(sent.result).toMatchObject({ status: "sent_to_podium" });
    expect(paths(sent.fetchMock)).toEqual(["GET /v4/contacts/%2B15555550100", "POST /v4/messages"]);
    // A confirm that changes the recipient keeps the stored location.
    const other = await drafted();
    const changed = await confirmed(other.draftId, other.drafts, { to: "+15555550199" }, undefined, undefined, contactRead);
    expect(changed.result).toMatchObject({ status: "blocked_changed_since_draft", draft: { location_uid: LOCATION } });
    expect(paths(changed.fetchMock)).toEqual(["GET /v4/contacts/%2B15555550199"]);

    for (const bad of [{ to: "12" }, { channel_type: "email" as const, to: "not an address" }, { jobnimbus_contact_id: "a/b" }, { jobnimbus_contact_id: "jn1", new_recipient: true }, { to: undefined }, { channel_type: undefined }]) {
      const refused = await draftWith({ ...TO, ...bad }, []);
      expect(refused.result, JSON.stringify(bad)).toBeInstanceOf(PodiumApiError);
      expect(refused.fetchMock, JSON.stringify(bad)).not.toHaveBeenCalled();
    }
  });

  it("asks for location_uid, with no request, on a connection without the read_locations scope", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    const podium = new PodiumClient({
      tokens: new PodiumTokenManager(store, SETTINGS, fetchMock), store, fetchImplementation: fetchMock, timeoutMs: 1_000, maxResponseBytes: 65_536,
      drafts: draftsFor(), scopes: ["write_messages", "read_contacts"],
    });
    const error = await podium.sendMessage(TO).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toMatch(/or location_uid, channel_type and to\. Nothing was saved or sent\.$/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a channel_type that does not match the conversation", async () => {
    const { result, db } = await draftWith({ conversation_uid: CONVERSATION, channel_type: "email", body: "Hello" }, [async () => conversationRead({ type: "phone", identifier: "+15555550100" })]);
    expect(safePodiumErrorMessage(result)).toBe("channel_type email does not match this conversation, which is a phone (text) conversation. Nothing was saved or sent.");
    expect(db.rows.size).toBe(0);
  });

  it.each([
    ["conversation_uid and to", { conversation_uid: CONVERSATION, to: "+15555550100" }],
    ["conversation_uid and jobnimbus_contact_id", { conversation_uid: CONVERSATION, jobnimbus_contact_id: "jn0contact01" }],
    ["conversation_uid and new_recipient", { conversation_uid: CONVERSATION, new_recipient: true }],
    ["jobnimbus_contact_id and new_recipient", { ...PHONE_SEND, jobnimbus_contact_id: "jn0contact01", new_recipient: true }],
  ])("refuses %s together, before any request", async (_case, input) => {
    const reader = jobnimbusReader(async () => JN_CONTACT);
    const { result, fetchMock, db } = await draftWith({ body: "Hello", ...input }, [], { jobnimbus: reader.reader });
    expect(safePodiumErrorMessage(result)).toBe("Give one recipient source: conversation_uid; or to, alone (a Podium contact), with jobnimbus_contact_id (a JobNimbus contact) or with new_recipient: true. Nothing was saved or sent.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reader.asked).toEqual([]);
    expect(db.rows.size).toBe(0);
  });

  it("refuses a to that no Podium contact has, naming the three ways forward, and stores nothing", async () => {
    const { result, fetchMock, db } = await draftWith(PHONE_SEND, [async () => unknownContact()]);
    expect(safePodiumErrorMessage(result)).toBe(UNKNOWN_TO);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db.rows.size).toBe(0);
    const email = await draftWith({ ...PHONE_SEND, channel_type: "email", to: "someone@example.com" }, [async () => unknownContact()]);
    expect(safePodiumErrorMessage(email.result)).toMatch(/^No Podium contact has this email address, so no draft was saved and nothing was sent\..*the JobNimbus contact that has this email address;/);
  });

  it("refuses a to when the contact Podium returns does not have that phone (checked locally)", async () => {
    const { result, db } = await draftWith(PHONE_SEND, [async () => knownContact("+15555550199")]);
    expect(safePodiumErrorMessage(result)).toBe(UNKNOWN_TO);
    expect(db.rows.size).toBe(0);
  });

  it("refuses the draft when the Podium contact cannot be read: an error is never 'not found'", async () => {
    const { result, db } = await draftWith(PHONE_SEND, [async () => json({ code: "internal_server_error" }, 503), async () => json({ code: "internal_server_error" }, 503)]);
    expect(safePodiumErrorMessage(result)).toMatch(/^The Podium contact could not be read, so the recipient could not be checked\. Nothing was saved or sent\. Podium had a server error \(HTTP 503\)/);
    expect(result).not.toMatchObject({ message: expect.stringContaining("new_recipient") });
    expect(db.rows.size).toBe(0);
  });

  it("treats a 200 without a contact record as a failed read, not as an unknown recipient", async () => {
    for (const body of [{ data: null, metadata: {} }, { data: { uid: "c1", name: "Ana B" }, metadata: {} }]) {
      const { result, db } = await draftWith(PHONE_SEND, [async () => json(body)]);
      expect(safePodiumErrorMessage(result)).toBe("The Podium contact could not be read, so the recipient could not be checked. Nothing was saved or sent. Podium returned no contact record.");
      expect(db.rows.size).toBe(0);
    }
  });

  it("finds the opt-out at confirm on a phone Podium stores in another format", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, {}, undefined, undefined, async () => knownContact("(555) 555-0100", { transactionalOptedOutAt: "2026-10-01T00:00:00Z" }));
    expect(result).toMatchObject({ status: "not_sent_opted_out", opted_out_at: "2026-10-01T00:00:00Z" });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)!.used_at).toBeNull();
  });

  it("takes the opt-out of a Podium contact from the recipient check itself (one read)", async () => {
    const { result, fetchMock, db } = await draftWith(PHONE_SEND, [async () => knownContact("+15555550100", { transactionalOptedOutAt: "2026-10-01T00:00:00Z" })]);
    expect(result).toMatchObject({ status: "not_sent_opted_out", opted_out_at: "2026-10-01T00:00:00Z" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db.rows.size).toBe(0);
  });

  it.each([
    ["a phone (any stored format)", { ...PHONE_SEND, to: "555.555.0100" }, { type: "phone", identifier: "+15555550100" }],
    ["an email (any case)", { ...PHONE_SEND, channel_type: "email" as const, to: "ana@EXAMPLE.com" }, { type: "email", identifier: "ana@example.com" }],
  ])("resolves %s of the JobNimbus contact named by jobnimbus_contact_id", async (_case, input, channel) => {
    const reader = jobnimbusReader(async () => JN_CONTACT);
    const { result, fetchMock, db } = await draftWith({ ...input, jobnimbus_contact_id: "jn0contact01" }, [async () => unknownContact()], { jobnimbus: reader.reader });
    expect(result).toMatchObject({
      status: "draft_not_sent",
      recipient_source: "jobnimbus_contact",
      draft: { channel, recipient: { source: "jobnimbus_contact", name: "Ana B", conversation_uid: null, jobnimbus_contact_id: "jn0contact01" } },
    });
    expect(reader.asked).toEqual(["jn0contact01"]);
    // Then the opt-out read in Podium (a 404 there is not opted out: the contact may never have texted).
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(db.rows.size).toBe(1);
  });

  it.each([
    ["has no phone", { ...JN_CONTACT, mobile_phone: "", home_phone: null, work_phone: "n/a" }, PHONE_SEND, "This JobNimbus contact has no phone number on record (mobile, home or work), so no text can be drafted to it. Nothing was saved or sent."],
    ["has no email", { ...JN_CONTACT, email: " " }, { ...PHONE_SEND, channel_type: "email" as const, to: "ana@example.com" }, "This JobNimbus contact has no email address on record, so no email can be drafted to it. Nothing was saved or sent."],
    ["has another phone", JN_CONTACT, { ...PHONE_SEND, to: "+15555550199" }, "to is not one of this JobNimbus contact's phone numbers (mobile, home or work). Nothing was saved or sent."],
    // A foreign number with the same 10 digits (+55 here) is not the contact's US number.
    ["has the same 10 digits only in another country", JN_CONTACT, { ...PHONE_SEND, to: "+5555550100" }, "to is not one of this JobNimbus contact's phone numbers (mobile, home or work). Nothing was saved or sent."],
    ["has another email", JN_CONTACT, { ...PHONE_SEND, channel_type: "email" as const, to: "else@example.com" }, "to is not this JobNimbus contact's email address. Nothing was saved or sent."],
    ["is inactive", { ...JN_CONTACT, is_active: false }, PHONE_SEND, "No active JobNimbus contact with this jobnimbus_contact_id was found. Nothing was saved or sent."],
    ["is another record", { ...JN_CONTACT, jnid: "jn0other0001" }, PHONE_SEND, "JobNimbus returned an invalid contact record, so the recipient could not be checked. Nothing was saved or sent."],
  ])("refuses a JobNimbus contact that %s, before any Podium read, and stores nothing", async (_case, contact, input, message) => {
    const reader = jobnimbusReader(async () => contact);
    const { result, fetchMock, db } = await draftWith({ ...input, jobnimbus_contact_id: "jn0contact01" }, [], { jobnimbus: reader.reader });
    expect(safePodiumErrorMessage(result)).toBe(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it.each([
    ["not found (404)", new JobNimbusApiError("JobNimbus record not found.", 404), "No active JobNimbus contact with this jobnimbus_contact_id was found. Nothing was saved or sent."],
    ["unreadable (500)", new JobNimbusApiError("JobNimbus had a server error.", 500), /^The JobNimbus contact could not be read, so the recipient could not be checked\. Nothing was saved or sent\./],
    ["unreadable (not an API error)", new Error("socket hang up"), /^The JobNimbus contact could not be read, so the recipient could not be checked\. Nothing was saved or sent\./],
  ])("refuses the draft when the JobNimbus contact is %s", async (_case, error, message) => {
    const reader = jobnimbusReader(async () => { throw error; });
    const { result, fetchMock, db } = await draftWith({ ...PHONE_SEND, jobnimbus_contact_id: "jn0contact01" }, [], { jobnimbus: reader.reader });
    expect(result).toBeInstanceOf(PodiumApiError);
    if (typeof message === "string") expect(safePodiumErrorMessage(result)).toBe(message);
    else expect(safePodiumErrorMessage(result)).toMatch(message);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("refuses jobnimbus_contact_id on a connection without JobNimbus", async () => {
    const { result, db } = await draftWith({ ...PHONE_SEND, jobnimbus_contact_id: "jn0contact01" }, []);
    expect(safePodiumErrorMessage(result)).toBe("JobNimbus is not connected on this server, so jobnimbus_contact_id cannot be checked. Nothing was saved or sent.");
    expect(db.rows.size).toBe(0);
  });

  it("drafts to a new recipient with a warning, still reads the opt-out, and audits the send with the flag (not the text)", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const { store } = await connected();
    const draftFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(unknownContact());
    const draft = await sender(draftFetch, store, drafts).sendMessage({ ...PHONE_SEND, new_recipient: true }) as Record<string, unknown>;
    expect(draft).toMatchObject({
      status: "draft_not_sent",
      recipient_source: "new_recipient",
      draft: { recipient: { source: "new_recipient", name: null, conversation_uid: null, jobnimbus_contact_id: null } },
      warnings: ["New recipient (new_recipient: true): this phone or email was not checked against any Podium or JobNimbus record."],
    });
    expect(draftFetch).toHaveBeenCalledOnce();
    // An opted-out new recipient is still refused.
    const optedOut = await draftWith({ ...PHONE_SEND, new_recipient: true }, [async () => knownContact("+15555550100", { transactionalOptedOutAt: "2026-10-01T00:00:00Z" })]);
    expect(optedOut.result).toMatchObject({ status: "not_sent_opted_out" });
    // The confirm passes the flag to the audit; a draft from a record passes none.
    const flags: Array<string | undefined> = [];
    const audit: WriteAuditor = async (_action, _target, write, flag) => { flags.push(flag); return write(); };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(unknownContact()).mockResolvedValueOnce(json({ data: { uid: "msg-1" }, metadata: {} }));
    const sent = await sender(fetchMock, store, drafts, audit).sendMessage({ confirm: true, draft_id: String(draft.draft_id) });
    expect(sent).toMatchObject({ status: "sent_to_podium", recipient_source: "new_recipient" });
    const other = await drafted({ ...PHONE_SEND, body: "Another text" }, drafts);
    const fetchOther = vi.fn<typeof fetch>().mockResolvedValueOnce(unknownContact()).mockResolvedValueOnce(json({ data: { uid: "msg-2" }, metadata: {} }));
    await sender(fetchOther, store, drafts, audit).sendMessage({ confirm: true, draft_id: other.draftId });
    expect(flags).toEqual(["new_recipient", undefined]);
  });

  it("confirms to the stored recipient: another to on the confirm is checked like a draft, and an unknown one is refused with nothing stored or sent", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(PHONE_SEND, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, { to: "+15555550199" });
    expect(safePodiumErrorMessage(result)).toBe(UNKNOWN_TO);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.size).toBe(1);
    expect(db.rows.get(draftId)!.used_at).toBeNull();
    // A known other recipient makes a new draft (blocked_changed_since_draft); the first still sends only to its own recipient.
    const changed = await confirmed(draftId, drafts, { to: "+15555550199" }, undefined, undefined, contactRead);
    expect(changed.result).toMatchObject({ status: "blocked_changed_since_draft", draft: { channel: { identifier: "+15555550199" }, recipient: { source: "podium_contact" } } });
    const sent = await confirmed(draftId, drafts);
    expect(sent.result).toMatchObject({ status: "sent_to_podium", to: { identifier: "+15555550100" } });
    expect(call(sent.fetchMock, 1).body).toMatchObject({ channel: { type: "phone", identifier: "+15555550100" } });
  });

  it.each([
    ["the same to written another way", { to: "555-555-0100" }],
    ["the same channel_type", { channel_type: "phone" }],
    ["new_recipient: false on a draft from a record", { new_recipient: false }],
  ])("sends a confirm that repeats %s without checking the recipient again", async (_case, extra) => {
    const { draftId, drafts } = await drafted();
    const { result, fetchMock } = await confirmed(draftId, drafts, extra);
    expect(result).toMatchObject({ status: "sent_to_podium" });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
  });

  it("checks a jobnimbus_contact_id given only on the confirm against the stored to", async () => {
    const { draftId, drafts } = await drafted();
    const reader = jobnimbusReader(async () => ({ ...JN_CONTACT, mobile_phone: "555 555 0199" }));
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    const result = await sender(fetchMock, store, drafts).sendMessage({ confirm: true, draft_id: draftId, jobnimbus_contact_id: "jn0contact01" }, { jobnimbus: reader.reader }).catch((caught) => caught);
    expect(safePodiumErrorMessage(result)).toBe("to is not one of this JobNimbus contact's phone numbers (mobile, home or work). Nothing was saved or sent.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a stored draft without a recipient: nothing read or sent", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const saved = await drafts.create("podium_send_message", { location_uid: LOCATION, channel: { type: "phone", identifier: "+15555550100" }, contact_name: null, sender_name: null, subject: null, body: "Hello", open_in_inbox: false });
    const { result, fetchMock, calls } = await confirmed(saved.id, drafts);
    expect(safePodiumErrorMessage(result)).toBe("No message was sent: this stored draft has no checked recipient and cannot be sent. A new draft is needed.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("refuses an unsuccessful D1 contact consume even with a misleading change count", async () => {
    const { store } = await connected();
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ code: "resource_not_found" }, 404));
    const podium = podiumWith(fetchMock, store, undefined, undefined, undefined, undefined, draftsFor(db));
    const draft = await podium.createContact({ name: "Ana", location_uids: [LOCATION], phone: "5555550100" });
    if (!("draft_id" in draft)) throw new Error("Missing draft.");
    db.updateResult = { success: false, meta: { changes: 1 } };
    await expect(podium.createContact({ confirm: true, draft_id: draft.draft_id })).rejects.toThrow(/could not be marked/);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
  });

  it("does not mistake an OAuth 404 for an absent contact during revalidation", async () => {
    const { store } = await connected();
    const missing = () => json({ code: "resource_not_found" }, 404);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(json({}, 202));
    const { calls, audit } = recordingAudit();
    const drafts = draftsFor();
    const podium = podiumWith(fetchMock, store, audit, undefined, undefined, undefined, drafts);
    const draft = await podium.createContact({ name: "Ana", location_uids: [LOCATION], phone: "5555550100" });
    if (!("draft_id" in draft)) throw new Error("Missing draft.");
    await expect(podium.createContact({ confirm: true, draft_id: draft.draft_id })).rejects.toThrow(/token request/);
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v4/contacts/%2B15555550100", "/v4/contacts/%2B15555550100", "/oauth/token",
    ]);
    expect(calls).toEqual([]);
    expect(await drafts.peek("podium_create_contact", draft.draft_id)).toMatchObject({ state: "ready" });
  });

  it("accepts an empty HTTP 202 body on contact creation", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_, init) => init?.method === "GET"
      ? json({ code: "resource_not_found" }, 404) : new Response(null, { status: 202 }));
    const podium = podiumWith(fetchMock, store, undefined, undefined, undefined, undefined, draftsFor());
    const draft = await podium.createContact({ name: "Ana", location_uids: [LOCATION], phone: "5555550100" });
    if (!("draft_id" in draft)) throw new Error("Missing draft.");
    const result = await podium.createContact({ confirm: true, draft_id: draft.draft_id });
    expect(result).toMatchObject({ status: "accepted", verified: false });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "POST"]);
  });

  it("creates notes, contacts and appointments with Podium's field names", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_, init) => init?.method === "GET"
      ? json({ code: "resource_not_found" }, 404) : json({ data: {}, metadata: {} }, 202));
    const { calls, audit } = recordingAudit();
    const podium = podiumWith(fetchMock, store, audit, undefined, undefined, undefined, draftsFor());
    await podium.createConversationNote({ conversation_uid: CONVERSATION, body: "Called back" });
    expect(call(fetchMock, 0).body).toEqual({ body: "Called back", senderName: "ops@summit-roofing.example" });
    const draft = await podium.createContact({ name: "Ana", location_uids: [LOCATION], phone: "5555550100" });
    if (!("draft_id" in draft)) throw new Error("Missing draft.");
    await podium.createContact({ confirm: true, draft_id: draft.draft_id });
    expect(call(fetchMock, 3).body).toMatchObject({ name: "Ana", locations: [LOCATION], phoneNumber: "+15555550100" });
    await podium.createAppointment({ location_uid: LOCATION, contact_name: "Ana", contact_phone: "555 555 0100", datetime: "2026-11-10T14:00:00-05:00", duration_min: 60 });
    expect(call(fetchMock, 4).body).toMatchObject({ contactPhoneNumber: "+15555550100", datetime: "2026-11-10T19:00:00.000Z", locationUid: LOCATION, durationMin: 60 });
    expect(calls.map((entry) => entry.action)).toEqual(["podium_create_conversation_note", "podium_create_contact", "podium_create_appointment"]);
  });

  it("reads a call with its voicemail transcript but never the recording URL", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ data: { uid: "call-1", status: "missed_call", direction: "inbound", hasVoicemail: true, customerPhoneNumber: "+15555550100" }, metadata: {} }))
      .mockResolvedValueOnce(json({ data: { uid: "vm-1", durationSeconds: 20, recordingUrl: "https://signed.example/audio", transcript: "Please call me back" }, metadata: {} }));
    const result = await podiumWith(fetchMock, store).getCall("call-1");
    expect(call(fetchMock, 1).url.pathname).toBe("/v4/calls/call-1/voicemail");
    expect(result.voicemail).toMatchObject({ transcript: "Please call me back" });
    expect(JSON.stringify(result)).not.toContain("signed.example");
  });

  it("normalizes phones and identifiers", () => {
    expect(normalizePhone("(555) 555-0100")).toBe("+15555550100");
    expect(normalizePhone("1-555-555-0100")).toBe("+15555550100");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(() => normalizePhone("12")).toThrow();
    expect(normalizeContactIdentifier(" Ana@Example.com ")).toBe("ana@example.com");
    expect(normalizeContactIdentifier(CONVERSATION.toUpperCase())).toBe(CONVERSATION);
  });
});

describe("podium_update_contact on stored drafts", () => {
  const OTHER_LOCATION = "44444444-4444-4444-8444-444444444444";
  /** A Podium contact record (invented data); `overrides` replace top-level fields. */
  const contactRecord = (overrides: Record<string, unknown> = {}) => ({
    uid: "c1",
    name: "Ana B",
    channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email", identifier: "Ana@Old.example" }],
    address: { addressLine1: "1 Test St", city: "Testville", state: "OH", postalCode: "00100" },
    locations: [{ uid: LOCATION }],
    ...overrides,
  });
  const contactAnswer = (overrides: Record<string, unknown> = {}) => json({ data: contactRecord(overrides), metadata: {} });
  const accepted = () => json({ data: {}, metadata: {} }, 202);
  const recordingAudit = () => {
    const calls: Array<{ action: string; target: string | null; flag?: string }> = [];
    const audit: WriteAuditor = async (action, target, write, flag) => { calls.push({ action, target, flag }); return write(); };
    return { calls, audit };
  };
  const draftsFor = (db = new MemoryDraftDb(), email = "ops@summit-roofing.example", now?: () => Date) => d1DraftStore(db, KEY, email, now);
  const clientWith = async (fetchMock: typeof fetch, drafts: PendingDraftStore | undefined, audit?: WriteAuditor) => {
    const { store } = await connected();
    return podiumWith(fetchMock, store, audit, undefined, undefined, undefined, drafts);
  };
  const methods = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method);
  const CHANGE = { identifier: "(555) 555-0100", email: "ANA@New.example" };

  /** Saves a draft of `input`; Podium answers the contact read with `answer`. */
  async function drafted(input: Parameters<PodiumClient["updateContact"]>[0] = CHANGE, drafts: PendingDraftStore = draftsFor(), answer: Response = contactAnswer()) {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(answer);
    const result = await (await clientWith(fetchMock, drafts)).updateContact(input) as Record<string, unknown> & { draft_id: string };
    return { draftId: result.draft_id, drafts, result, fetchMock };
  }

  /** A confirm in which Podium answers the re-read with `reread` and the PATCH with `patch`. */
  async function confirmed(draftId: string, drafts: PendingDraftStore, extra: Record<string, unknown> = {}, reread: Response = contactAnswer(), patch: () => Promise<Response> = async () => accepted()) {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(reread).mockImplementationOnce(patch);
    const { calls, audit } = recordingAudit();
    const result = await (await clientWith(fetchMock, drafts, audit)).updateContact({ ...extra, confirm: true, draft_id: draftId }).catch((caught) => caught);
    return { result, fetchMock, calls };
  }

  it("saves a draft with each field's current and new value, reads the contact once and changes nothing", async () => {
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(contactAnswer());
    const { calls, audit } = recordingAudit();
    const podium = await clientWith(fetchMock, draftsFor(db), audit);
    const result = await podium.updateContact({
      identifier: "(555) 555-0100", name: "Ana Brown", phone: "555.555.0199", email: "ANA@New.example",
      address: { line1: "2 New Rd", postal_code: "00101" }, location_uids: [OTHER_LOCATION, LOCATION],
    }) as Record<string, unknown>;
    expect(result).toEqual({
      status: "draft_not_sent",
      contact: { uid: "c1", name: "Ana B", identifier: "+15555550100" },
      changes: [
        { field: "name", before: "Ana B", after: "Ana Brown" },
        { field: "phone", before: ["+15555550100"], after: "+15555550199" },
        { field: "email", before: ["ana@old.example"], after: "ana@new.example" },
        { field: "address", before: { line1: "1 Test St", line2: null, city: "Testville", state: "OH", postal_code: "00100", country: null }, after: { line1: "2 New Rd", postal_code: "00101" } },
        { field: "location_uids", before: [LOCATION], after: [OTHER_LOCATION, LOCATION] },
      ],
      draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN),
      expires_at_local: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T$/),
      notes: [
        "before lists every phone number the contact has now; Podium's API reference does not say whether the new one replaces them or is added to them. Read the contact back with podium_get_contact after the change.",
        "before lists every email address the contact has now; Podium's API reference does not say whether the new one replaces them or is added to them. Read the contact back with podium_get_contact after the change.",
      ],
      next_step: `Nothing was changed in Podium. Applying it needs the user's approval of these changes, then confirm=true with this draft_id; the draft can be used once, until ${result.expires_at_local}.`,
    });
    expect(methods(fetchMock)).toEqual(["GET"]);
    expect(call(fetchMock, 0).url.pathname).toBe("/v4/contacts/%2B15555550100");
    expect(calls).toHaveLength(0);
    expect([...db.rows.values()]).toEqual([expect.objectContaining({ id: result.draft_id, email: "ops@summit-roofing.example", tool: "podium_update_contact", used_at: null })]);
    // The stored payload is encrypted: neither the old nor the new values are readable in the row.
    const row = JSON.stringify([...db.rows.values()]);
    for (const value of ["new.example", "old.example", "Ana Brown", "0199", "New Rd"]) expect(row).not.toContain(value);
  });

  it("refuses a draft without identifier or without any field, or with an invalid value, before any request", async () => {
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>();
    const podium = await clientWith(fetchMock, draftsFor(db));
    const needs = "A draft needs identifier (the contact's phone, email or conversation uid) and at least one of name, phone, email, address or location_uids. Nothing was saved or changed.";
    for (const input of [{ email: "ana@new.example" }, { identifier: "+15555550100" }, { identifier: "+15555550100", address: {} }]) {
      expect(safePodiumErrorMessage(await podium.updateContact(input).catch((caught) => caught))).toBe(needs);
    }
    expect(safePodiumErrorMessage(await podium.updateContact({ identifier: "+15555550100", email: "not-an-email" }).catch((caught) => caught))).toBe("Invalid email address. Nothing was saved or changed.");
    expect(safePodiumErrorMessage(await podium.updateContact({ identifier: "+15555550100", phone: "12" }).catch((caught) => caught))).toMatch(/^Invalid phone number/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("needs the draft store: without it nothing is read, saved or changed", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const podium = await clientWith(fetchMock, undefined);
    for (const input of [CHANGE, { confirm: true, draft_id: newDraftId() }]) {
      expect(safePodiumErrorMessage(await podium.updateContact(input).catch((caught) => caught))).toBe("podium_update_contact needs the server's draft store, which this connection does not have. Nothing was saved or changed.");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a contact Podium does not have (404)", () => json({ code: "resource_not_found" }, 404), "No Podium contact was found by this identifier (phone, email or conversation uid). Nothing was saved or changed."],
    ["a Podium error (403)", () => json({ code: "forbidden" }, 403), /^The Podium contact could not be read\. Nothing was saved or changed\. Podium denied this operation \(403\)\./],
    ["a 200 without a contact record", () => json({ data: null, metadata: {} }), "The Podium contact could not be read. Nothing was saved or changed. Podium returned no contact record."],
  ])("refuses a draft on %s and stores nothing", async (_case, answer, message) => {
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => answer());
    const error = await (await clientWith(fetchMock, draftsFor(db))).updateContact(CHANGE).catch((caught) => caught);
    if (typeof message === "string") expect(safePodiumErrorMessage(error)).toBe(message);
    else expect(safePodiumErrorMessage(error)).toMatch(message);
    expect(methods(fetchMock).every((method) => method === "GET")).toBe(true);
    expect(db.rows.size).toBe(0);
  });

  it("refuses a draft when the draft store fails, and changes nothing", async () => {
    const db = new MemoryDraftDb();
    db.failOn = "INSERT";
    const { result } = await drafted(CHANGE, draftsFor(db)).catch((caught) => ({ result: caught }));
    expect(safePodiumErrorMessage(result)).toBe("No draft was saved and nothing was changed: the draft store is unavailable.");
  });

  it("applies with only confirm and draft_id: one re-read, then one audited PATCH of exactly the stored fields", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted({ identifier: "(555) 555-0100", email: "ANA@New.example", address: { city: "Newtown" } }, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts);
    expect(result).toEqual({
      status: "accepted",
      contact: { uid: "c1", name: "Ana B", identifier: "+15555550100" },
      changes: [
        { field: "email", before: ["ana@old.example"], after: "ana@new.example" },
        { field: "address", before: { line1: "1 Test St", line2: null, city: "Testville", state: "OH", postal_code: "00100", country: null }, after: { city: "Newtown" } },
      ],
      note: "Podium accepted the update and applies it asynchronously (202). Read it back with podium_get_contact.",
    });
    expect(methods(fetchMock)).toEqual(["GET", "PATCH"]);
    expect(call(fetchMock, 1).url.pathname).toBe("/v4/contacts/%2B15555550100");
    expect(call(fetchMock, 1).body).toEqual({ email: "ana@new.example", address: { city: "Newtown" } });
    // The audit row gets the action and the masked identifier only, never the values.
    expect(calls).toEqual([{ action: "podium_update_contact", target: "***0100", flag: undefined }]);
    expect(db.rows.get(draftId)).toMatchObject({ payload: "", used_at: expect.any(String) });
  });

  it("applies a confirm that repeats the stored fields in another format, without a new draft", async () => {
    const { draftId, drafts } = await drafted({ identifier: "+15555550100", phone: "+15555550199", name: "Ana Brown" }, draftsFor(), contactAnswer());
    const { result, fetchMock } = await confirmed(draftId, drafts, { identifier: "555-555-0100", phone: "(555) 555-0199", name: "Ana Brown" });
    expect(result).toMatchObject({ status: "accepted" });
    expect(call(fetchMock, 1).body).toEqual({ name: "Ana Brown", phoneNumber: "+15555550199" });
  });

  it.each([
    ["another email", { email: "ana@other.example" }, { email: "ana@other.example" }],
    ["a field the draft did not have", { name: "Ana Brown" }, { email: "ana@new.example", name: "Ana Brown" }],
  ])("returns a new draft and changes nothing when the confirm gives %s", async (_case, extra, after) => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(CHANGE, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, extra);
    expect(result).toMatchObject({ status: "blocked_changed_since_draft", draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN) });
    expect((result as { draft_id: string }).draft_id).not.toBe(draftId);
    expect(Object.fromEntries((result as { changes: Array<{ field: string; after: unknown }> }).changes.map((entry) => [entry.field, entry.after]))).toEqual(after);
    expect(String((result as { next_step: string }).next_step)).toMatch(/^Nothing was changed: the fields given differ from the draft named by draft_id\. This is a new draft with its own draft_id; applying it needs the user's approval/);
    expect(methods(fetchMock)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    // The original draft stays unused, and the new draft is stored.
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    expect(db.rows.size).toBe(2);
  });

  it("returns a new draft for a different identifier given on the confirm (that contact is read)", async () => {
    const { draftId, drafts } = await drafted();
    const { result, fetchMock } = await confirmed(draftId, drafts, { identifier: "ana@old.example" });
    expect(result).toMatchObject({ status: "blocked_changed_since_draft", contact: { identifier: "ana@old.example" } });
    expect(call(fetchMock, 0).url.pathname).toBe("/v4/contacts/ana%40old.example");
    expect(methods(fetchMock)).toEqual(["GET"]);
  });

  it.each([
    ["the email", { channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email", identifier: "someone@else.example" }] }, ["email"], { field: "email", before: ["someone@else.example"], after: "ana@new.example" }],
    ["the contact itself (the identifier now finds another contact)", { uid: "c2" }, ["contact"], { field: "email", before: ["ana@old.example"], after: "ana@new.example" }],
  ])("blocks a confirm when %s changed in Podium since the draft: a new draft with the current values, no PATCH", async (_case, overrides, changed, change) => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(CHANGE, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, {}, contactAnswer(overrides));
    expect(result).toMatchObject({ status: "blocked_changed_since_draft", changed_in_podium: changed, changes: [change], draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN) });
    expect((result as { next_step: string }).next_step).toMatch(new RegExp(`^Nothing was changed: the contact changed in Podium after the draft was made \\(${changed.join(", ")}\\)\\. This new draft shows the current values;`));
    expect(methods(fetchMock)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    // The new draft applies when Podium is unchanged from it.
    const again = await confirmed((result as { draft_id: string }).draft_id, drafts, {}, contactAnswer(overrides));
    expect(again.result).toMatchObject({ status: "accepted" });
    expect(methods(again.fetchMock)).toEqual(["GET", "PATCH"]);
  });

  it("does not block on a field the draft does not change, or on a phone stored in another format", async () => {
    const { draftId, drafts } = await drafted({ identifier: "+15555550100", phone: "+15555550199" });
    const reread = contactAnswer({ name: "Someone renamed it", channels: [{ type: "phone", identifier: "(555) 555-0100" }, { type: "email", identifier: "x@y.example" }] });
    const { result } = await confirmed(draftId, drafts, {}, reread);
    expect(result).toMatchObject({ status: "accepted" });
  });

  it("lists only phone and email channels in before, by channel type, and ignores other channels at confirm", async () => {
    const channels = [
      { type: "phone", identifier: "+15555550100" }, { type: "sms", identifier: "(555) 555-0101" }, { type: "facebook", identifier: "1234567890123456" },
      { type: "google", identifier: "5555550102" }, { type: "email", identifier: "Ana@Old.example" }, { type: "", identifier: "+15555550103" }, { type: null, identifier: "untyped@old.example" },
    ];
    const { draftId, drafts, result } = await drafted({ identifier: "+15555550100", phone: "+15555550199", email: "ana@new.example" }, draftsFor(), contactAnswer({ channels }));
    expect(result.changes).toEqual([
      { field: "phone", before: ["+15555550100", "+15555550101", "+15555550103"], after: "+15555550199" },
      { field: "email", before: ["ana@old.example", "untyped@old.example"], after: "ana@new.example" },
    ]);
    // A channel of another kind added in Podium meanwhile is not a phone or email change.
    const { result: applied } = await confirmed(draftId, drafts, {}, contactAnswer({ channels: [...channels, { type: "instagram", identifier: "5555550104" }] }));
    expect(applied).toMatchObject({ status: "accepted" });
  });

  it("refuses the confirm when the contact cannot be read again, and keeps the draft usable", async () => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(CHANGE, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, {}, json({ code: "forbidden" }, 403));
    expect(safePodiumErrorMessage(result)).toMatch(/^Nothing was changed: the Podium contact could not be read again to check that it did not change since the draft\. The draft was not used\. Podium denied this operation \(403\)\./);
    expect(methods(fetchMock)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    expect((await confirmed(draftId, drafts)).result).toMatchObject({ status: "accepted" });
  });

  it("refuses an unknown draft_id, another coworker's, a send draft's, an expired and a used one: nothing read or changed", async () => {
    const db = new MemoryDraftDb();
    let clock = Date.parse("2026-12-11T15:00:00Z");
    const mine = draftsFor(db, "ops@summit-roofing.example", () => new Date(clock));
    const { draftId } = await drafted(CHANGE, mine);
    const sendDraft = await mine.create("podium_send_message", { any: "draft" });
    const notFound = "This call made no change: no draft with this draft_id was found. Drafts expire after 15 minutes. Check Podium before requesting a new draft.";
    for (const [id, drafts] of [[newDraftId(), mine], [draftId, draftsFor(db, "other@summit-roofing.example", () => new Date(clock))], [sendDraft.id, mine]] as const) {
      const { result, fetchMock, calls } = await confirmed(id, drafts);
      expect(safePodiumErrorMessage(result)).toBe(notFound);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    }
    // Used: the first confirm applies, the second is refused.
    expect((await confirmed(draftId, mine)).result).toMatchObject({ status: "accepted" });
    const used = await confirmed(draftId, mine);
    expect(safePodiumErrorMessage(used.result)).toMatch(/^This call made no change: this draft was already used at \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T; each draft can be used once\. Read the contact with podium_get_contact before drafting the change again\.$/);
    expect(used.fetchMock).not.toHaveBeenCalled();
    // Expired: 15 minutes after it was made.
    const { draftId: late } = await drafted(CHANGE, mine);
    clock += 15 * 60 * 1000;
    const expired = await confirmed(late, mine);
    expect(safePodiumErrorMessage(expired.result)).toMatch(/^Nothing was changed: this draft expired at \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T\. A new draft is needed\.$/);
    expect(expired.fetchMock).not.toHaveBeenCalled();
  });

  it("refuses confirm=true without draft_id or with another id form, before any read", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const podium = await clientWith(fetchMock, draftsFor());
    expect(safePodiumErrorMessage(await podium.updateContact({ ...CHANGE, confirm: true }).catch((caught) => caught))).toBe("confirm=true needs the draft_id that a draft call (without confirm) returns. Nothing was changed.");
    expect(safePodiumErrorMessage(await podium.updateContact({ confirm: true, draft_id: "d0123abcd" }).catch((caught) => caught))).toBe("Unknown draft_id form. Nothing was changed.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a stored draft it cannot read, and a store that fails, with nothing changed", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const odd = await drafts.create("podium_update_contact", { identifier: "+15555550100", contact_uid: "c1", changes: { email: "a@b.example" }, before: {} });
    const unreadable = await confirmed(odd.id, drafts);
    expect(safePodiumErrorMessage(unreadable.result)).toBe("This call made no change: the stored draft could not be read. Check Podium before requesting a new draft.");
    expect(unreadable.fetchMock).not.toHaveBeenCalled();
    const { draftId } = await drafted(CHANGE, drafts);
    for (const [verb, message] of [["SELECT", "This call made no change: the stored draft could not be read. Check Podium before requesting a new draft."], ["UPDATE", "Nothing was changed: the draft could not be marked as used."]] as const) {
      db.failOn = verb;
      const { result, fetchMock } = await confirmed(draftId, drafts);
      expect(safePodiumErrorMessage(result)).toBe(message);
      expect(methods(fetchMock)).not.toContain("PATCH");
    }
  });

  it("sends one PATCH when two confirms of the same draft run at once", async () => {
    const { draftId, drafts } = await drafted();
    const [first, second] = await Promise.all([confirmed(draftId, drafts), confirmed(draftId, drafts)]);
    const patches = [first, second].flatMap(({ fetchMock }) => methods(fetchMock).filter((method) => method === "PATCH"));
    expect(patches).toHaveLength(1);
    const refused = [first, second].find(({ result }) => result instanceof Error);
    expect(safePodiumErrorMessage(refused?.result)).toMatch(/^(This call made no change: this draft was used or expired a moment ago; each draft can be used once\. Read the contact with podium_get_contact before drafting the change again\.|This call made no change: this draft was already used at \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T; each draft can be used once\. Read the contact with podium_get_contact before drafting the change again\.)$/);
  });

  it("does not free the draft after an unconfirmed PATCH: the same draft_id is refused", async () => {
    const { draftId, drafts } = await drafted();
    const { result, fetchMock } = await confirmed(draftId, drafts, {}, contactAnswer(), async () => json({ code: "internal_server_error" }, 503));
    expect(result).toMatchObject({ writeOutcomeUnknown: true });
    expect(safePodiumErrorMessage(result)).toMatch(/unconfirmed/);
    expect(methods(fetchMock)).toEqual(["GET", "PATCH"]);
    expect(safePodiumErrorMessage((await confirmed(draftId, drafts)).result)).toMatch(/already used at/);
  });

  const INCOMPLETE = /incomplete or over the limits this server can compare/;
  const DIFFERENT = /Podium returned a different contact/;
  const MISSING_WORDING = /did not find|not found|does not exist/i;
  const phoneAt = (n: number) => `+1555555${String(100 + n).padStart(4, "0")}`;
  const manyChannels = (count: number) => Array.from({ length: count }, (_, index) => ({ type: "phone", identifier: index === 0 ? "+15555550100" : phoneAt(index) }));
  const manyLocations = (count: number) => Array.from({ length: count }, (_, index) => ({ uid: `loc-${index + 1}` }));
  const incompleteCases: Array<[string, Record<string, unknown> | (() => Response), RegExp]> = [
    ["a missing uid", { uid: undefined }, INCOMPLETE],
    ["a missing name", { name: undefined }, INCOMPLETE],
    ["missing locations", { locations: undefined }, INCOMPLETE],
    ["21 channels", { channels: manyChannels(21) }, INCOMPLETE],
    ["51 locations", { locations: manyLocations(51) }, INCOMPLETE],
    ["an over-long identifier", { channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email", identifier: `${"a".repeat(250)}@old.example` }] }, INCOMPLETE],
    ["a 257-character identifier that is 256 after trimming", { channels: [{ type: "phone", identifier: "+15555550100" }, { type: "facebook", identifier: `${"x".repeat(256)} ` }] }, INCOMPLETE],
    ["a channel without an identifier", { channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email" }] }, INCOMPLETE],
    ["HTTP 206", () => json({ data: contactRecord(), metadata: {} }, 206), /could not be read.*Podium returned HTTP 206/],
    ["a different contact", { channels: [{ type: "phone", identifier: "+15555550199" }] }, DIFFERENT],
  ];
  const answerOf = (overrides: Record<string, unknown> | (() => Response)) => typeof overrides === "function" ? overrides() : contactAnswer(overrides);

  it.each(incompleteCases)("refuses a draft when Podium returns %s, stores nothing, and never PATCHes", async (_case, overrides, message) => {
    const db = new MemoryDraftDb();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => answerOf(overrides));
    const error = await (await clientWith(fetchMock, draftsFor(db))).updateContact(CHANGE).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toMatch(message);
    expect(safePodiumErrorMessage(error)).not.toMatch(MISSING_WORDING);
    expect(safePodiumErrorMessage(error)).not.toMatch(/Ana B|\+15555550199|old\.example/);
    expect(methods(fetchMock).every((method) => method === "GET")).toBe(true);
    expect(db.rows.size).toBe(0);
  });

  it.each(incompleteCases)("refuses a confirm when Podium returns %s, leaves the draft unused, and applies it once the read is complete", async (_case, overrides, message) => {
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted(CHANGE, draftsFor(db));
    const { result, fetchMock, calls } = await confirmed(draftId, drafts, {}, answerOf(overrides));
    expect(safePodiumErrorMessage(result)).toMatch(/The draft was not used/);
    expect(safePodiumErrorMessage(result)).toMatch(message);
    expect(safePodiumErrorMessage(result)).not.toMatch(MISSING_WORDING);
    expect(methods(fetchMock)).toEqual(["GET"]);
    expect(calls).toHaveLength(0);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    const applied = await confirmed(draftId, drafts);
    expect(applied.result).toMatchObject({ status: "accepted" });
    expect(methods(applied.fetchMock)).toEqual(["GET", "PATCH"]);
    expect(applied.calls).toHaveLength(1);
  });

  it.each([
    ["a missing address", { address: undefined }],
    ["an address with an over-long line", { address: { addressLine1: "x".repeat(513), city: "Testville" } }],
  ] as const)("refuses a draft and a confirm that edit the address when Podium returns %s", async (_case, overrides) => {
    const change = { identifier: "+15555550100", address: { city: "Newtown" } };
    const db = new MemoryDraftDb();
    const draftError = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValueOnce(contactAnswer(overrides)), draftsFor(db))).updateContact(change).catch((caught) => caught);
    expect(safePodiumErrorMessage(draftError)).toMatch(INCOMPLETE);
    expect(db.rows.size).toBe(0);

    const { draftId, drafts } = await drafted(change, draftsFor(db));
    const refused = await confirmed(draftId, drafts, {}, contactAnswer(overrides));
    expect(safePodiumErrorMessage(refused.result)).toMatch(/The draft was not used/);
    expect(safePodiumErrorMessage(refused.result)).toMatch(INCOMPLETE);
    expect(methods(refused.fetchMock)).toEqual(["GET"]);
    expect(refused.calls).toHaveLength(0);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    expect((await confirmed(draftId, drafts)).result).toMatchObject({ status: "accepted" });
  });

  it("blocks a confirm when a 21st phone was added after the draft, and PATCHes once when 20 channels and 50 locations are unchanged", async () => {
    const twenty = { channels: manyChannels(20), locations: manyLocations(50) };
    const db = new MemoryDraftDb();
    const { draftId, drafts } = await drafted({ identifier: "+15555550100", name: "Ana C" }, draftsFor(db), contactAnswer(twenty));
    const blocked = await confirmed(draftId, drafts, {}, contactAnswer({ channels: manyChannels(21), locations: manyLocations(50) }));
    expect(safePodiumErrorMessage(blocked.result)).toMatch(INCOMPLETE);
    expect(methods(blocked.fetchMock)).toEqual(["GET"]);
    expect(blocked.calls).toHaveLength(0);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
    const applied = await confirmed(draftId, drafts, {}, contactAnswer(twenty));
    expect(applied.result).toMatchObject({ status: "accepted" });
    expect(methods(applied.fetchMock)).toEqual(["GET", "PATCH"]);
  });

  it.each([
    ["missing", { address: undefined }],
    ["odd", { address: { street: "Fictional Lane" } }],
  ] as const)("does not block a name change when an unedited address is %s", async (_case, overrides) => {
    const { draftId, drafts } = await drafted({ identifier: "+15555550100", name: "Ana C" }, draftsFor(), contactAnswer(overrides));
    const { result, fetchMock } = await confirmed(draftId, drafts, {}, contactAnswer(overrides));
    expect(result).toMatchObject({ status: "accepted" });
    expect(methods(fetchMock)).toEqual(["GET", "PATCH"]);
  });
});

describe("ambiguous Podium 404s are failed reads, not missing records", () => {
  const MISSING_WORDING = /did not find|does not exist/i;
  const missing = () => json({ code: "resource_not_found" }, 404);
  const ambiguous: Array<[string, () => Response]> = [
    ["route_not_found", () => json({ code: "route_not_found" }, 404)],
    ["a non-JSON body", () => new Response("not json", { status: 404 })],
    ["resource_not_found with record data", () => json({ code: "resource_not_found", data: { uid: "c1", channels: [{ type: "phone", identifier: "+15555550100" }] } }, 404)],
  ];
  const draftsFor = (db = new MemoryDraftDb()) => d1DraftStore(db, KEY, "ops@summit-roofing.example");
  const clientWith = async (fetchMock: typeof fetch, drafts?: PendingDraftStore, expired = false) => {
    const now = Date.now();
    const { store } = await connected(expired ? { expires_at: now - 1 } : {}, now);
    return podiumWith(fetchMock, store, undefined, () => now, undefined, undefined, drafts);
  };
  const token404 = () => vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).includes("/oauth/token") ? json({ code: "resource_not_found" }, 404) : json({ data: {}, metadata: {} }));
  const contactRecord = () => ({
    uid: "c1", name: "Ana B", channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email", identifier: "ana@old.example" }],
    locations: [{ uid: LOCATION }],
  });
  const contactAnswer = () => json({ data: contactRecord(), metadata: {} });
  const CHANGE = { identifier: "+15555550100", email: "ana@new.example" };

  it.each([
    ["a missing record", async () => {
      const { store } = await connected();
      return podiumWith(vi.fn<typeof fetch>().mockResolvedValue(missing()), store).getContact("+15555550100").catch((caught) => caught);
    }, "Podium did not find that record (404). Check the exact uid, phone (+15555555555) or email. Podium error code=resource_not_found."],
    ["route_not_found", async () => {
      const { store } = await connected();
      return podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ code: "route_not_found" }, 404)), store).getContact("+15555550100").catch((caught) => caught);
    }, /Podium answered HTTP 404.*does not show whether the record exists.*route_not_found/],
    ["a non-JSON 404 body", async () => {
      const { store } = await connected();
      return podiumWith(vi.fn<typeof fetch>().mockResolvedValue(new Response("not json", { status: 404 })), store).getContact("+15555550100").catch((caught) => caught);
    }, /Podium answered HTTP 404.*does not show whether the record exists/],
    ["a token renewal 404", async () => {
      const now = Date.now();
      const { store } = await connected({ expires_at: now - 1 }, now);
      return podiumWith(token404(), store, undefined, () => now).getContact("+15555550100").catch((caught) => caught);
    }, /Podium answered HTTP 404.*does not show whether the record exists/],
  ] as const)("words %s in safePodiumErrorMessage", async (_case, run, message) => {
    const text = safePodiumErrorMessage(await run());
    if (typeof message === "string") expect(text).toBe(message);
    else {
      expect(text).toMatch(message);
      expect(text).not.toMatch(MISSING_WORDING);
    }
  });

  it.each(ambiguous)("does not treat %s as a missing contact on an update draft or confirm", async (_case, answer) => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const draftError = await (await clientWith(vi.fn<typeof fetch>().mockImplementation(async () => answer()), drafts)).updateContact(CHANGE).catch((caught) => caught);
    expect(safePodiumErrorMessage(draftError)).toMatch(/could not be read/);
    expect(safePodiumErrorMessage(draftError)).not.toMatch(MISSING_WORDING);
    expect(db.rows.size).toBe(0);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(contactAnswer());
    const { draft_id: draftId } = await (await clientWith(fetchMock, drafts)).updateContact(CHANGE) as { draft_id: string };
    const confirmError = await (await clientWith(vi.fn<typeof fetch>().mockImplementation(async () => answer()), drafts)).updateContact({ confirm: true, draft_id: draftId }).catch((caught) => caught);
    expect(safePodiumErrorMessage(confirmError)).toMatch(/The draft was not used/);
    expect(safePodiumErrorMessage(confirmError)).not.toMatch(MISSING_WORDING);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
  });

  it("keeps a real resource_not_found as a missing contact on an update draft and confirm", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const draftError = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValue(missing()), drafts)).updateContact(CHANGE).catch((caught) => caught);
    expect(safePodiumErrorMessage(draftError)).toBe("No Podium contact was found by this identifier (phone, email or conversation uid). Nothing was saved or changed.");
    const { draft_id: draftId } = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValueOnce(contactAnswer()), drafts)).updateContact(CHANGE) as { draft_id: string };
    const confirmError = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValue(missing()), drafts)).updateContact({ confirm: true, draft_id: draftId }).catch((caught) => caught);
    expect(safePodiumErrorMessage(confirmError)).toBe("No Podium contact was found by this identifier (phone, email or conversation uid). Nothing was saved or changed.");
  });

  it("does not treat a token renewal 404 as a missing contact on an update draft or confirm", async () => {
    const db = new MemoryDraftDb();
    const drafts = draftsFor(db);
    const draftError = await (await clientWith(token404(), drafts, true)).updateContact(CHANGE).catch((caught) => caught);
    expect(safePodiumErrorMessage(draftError)).toMatch(/could not be read/);
    expect(safePodiumErrorMessage(draftError)).not.toMatch(MISSING_WORDING);
    expect(db.rows.size).toBe(0);

    const { draft_id: draftId } = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValueOnce(contactAnswer()), drafts)).updateContact(CHANGE) as { draft_id: string };
    const confirmError = await (await clientWith(token404(), drafts, true)).updateContact({ confirm: true, draft_id: draftId }).catch((caught) => caught);
    expect(safePodiumErrorMessage(confirmError)).toMatch(/The draft was not used/);
    expect(safePodiumErrorMessage(confirmError)).not.toMatch(MISSING_WORDING);
    expect(db.rows.get(draftId)).toMatchObject({ used_at: null });
  });

  it.each(ambiguous)("does not treat %s as an unknown recipient or a missing conversation", async (_case, answer) => {
    const drafts = draftsFor();
    const contactError = await (await clientWith(vi.fn<typeof fetch>().mockImplementation(async () => answer()), drafts))
      .sendMessage({ location_uid: LOCATION, channel_type: "phone", to: "+15555550100", body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(contactError)).toMatch(/could not be read, so the recipient could not be checked/);
    expect(safePodiumErrorMessage(contactError)).not.toMatch(/No Podium contact has this phone/);

    const conversationError = await (await clientWith(vi.fn<typeof fetch>().mockImplementation(async () => answer()), drafts))
      .sendMessage({ conversation_uid: CONVERSATION, body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(conversationError)).toMatch(/could not be read, so the recipient could not be checked/);
    expect(safePodiumErrorMessage(conversationError)).not.toMatch(/No Podium conversation with this conversation_uid was found/);
  });

  it("keeps a real resource_not_found as an unknown recipient and a missing conversation", async () => {
    const drafts = draftsFor();
    const contactError = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValue(missing()), drafts))
      .sendMessage({ location_uid: LOCATION, channel_type: "phone", to: "+15555550100", body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(contactError)).toMatch(/^No Podium contact has this phone number/);
    const conversationError = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValue(missing()), drafts))
      .sendMessage({ conversation_uid: CONVERSATION, body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(conversationError)).toBe("No Podium conversation with this conversation_uid was found. Nothing was saved or sent.");
  });

  it("treats a contact read that is not HTTP 200 as a failed recipient check, not an unknown recipient", async () => {
    const drafts = draftsFor();
    const error = await (await clientWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", channels: [{ type: "phone", identifier: "+15555550100" }] }, metadata: {} }, 206)), drafts))
      .sendMessage({ location_uid: LOCATION, channel_type: "phone", to: "+15555550100", body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(error)).toMatch(/could not be read, so the recipient could not be checked/);
    expect(safePodiumErrorMessage(error)).not.toMatch(/No Podium contact has this phone/);
  });

  it("does not treat a token renewal 404 as an unknown recipient or a missing conversation", async () => {
    const drafts = draftsFor();
    const contactError = await (await clientWith(token404(), drafts, true))
      .sendMessage({ location_uid: LOCATION, channel_type: "phone", to: "+15555550100", body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(contactError)).toMatch(/could not be read, so the recipient could not be checked/);
    expect(safePodiumErrorMessage(contactError)).not.toMatch(/No Podium contact has this phone/);
    const conversationError = await (await clientWith(token404(), drafts, true))
      .sendMessage({ conversation_uid: CONVERSATION, body: "Hello" }).catch((caught) => caught);
    expect(safePodiumErrorMessage(conversationError)).toMatch(/could not be read, so the recipient could not be checked/);
    expect(safePodiumErrorMessage(conversationError)).not.toMatch(/No Podium conversation with this conversation_uid was found/);
  });

  const callWithVoicemail = () => json({ data: { uid: "call-1", status: "missed_call", direction: "inbound", hasVoicemail: true, customerPhoneNumber: "+15555550100" }, metadata: {} });

  it.each(ambiguous)("reports a voicemail %s as an error, not as no voicemail", async (_case, answer) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(callWithVoicemail()).mockImplementation(async () => answer());
    const result = await (await clientWith(fetchMock)).getCall("call-1");
    expect(result.voicemail).toEqual({ status: "error", error: "Voicemail could not be read." });
  });

  it("keeps a real voicemail resource_not_found as no voicemail", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(callWithVoicemail()).mockResolvedValueOnce(missing());
    const result = await (await clientWith(fetchMock)).getCall("call-1");
    expect(result.voicemail).toBeNull();
  });

  it("reports a token renewal 404 on the voicemail read as an error", async () => {
    const now = Date.now();
    const { store } = await connected({ expires_at: now - 1 }, now);
    const podium = podiumWith(vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ access_token: "access-2", expires_in: 3600 }))
      .mockResolvedValueOnce(callWithVoicemail())
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(json({ code: "resource_not_found" }, 404)), store, undefined, () => now);
    const result = await podium.getCall("call-1");
    expect(result.voicemail).toEqual({ status: "error", error: "Voicemail could not be read." });
  });

  it("throws when a contact GET 200 has no record with a non-blank uid", async () => {
    const { store } = await connected();
    for (const data of [null, {}, { uid: "  ", name: "Ana" }, { name: "Ana", channels: [] }]) {
      await expect(podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data, metadata: {} })), store).getContact("+15555550100"))
        .rejects.toThrow("Podium returned no contact record.");
    }
  });
});

/** Example names for what this server does not offer: reviews, invoices, feedback, appointments and campaigns are read in the Podium app. */
const NOT_OFFERED_PODIUM = ["podium_reviews", "podium_invoices", "podium_feedback", "podium_appointments", "podium_campaigns"];
const NOT_OFFERED_PATTERN = /^podium_(.*_)?(review|invoice|feedback|campaign)/;
/** Podium scopes this server never requests. */
const NOT_REQUESTED_SCOPES = ["read_payments", "read_feedback", "read_reviews", "read_appointments", "read_campaigns", "write_reviews"];

describe("Podium MCP tools", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });

  const config = (profile: AppConfig["permissionProfile"], allowedTools: readonly string[]): AppConfig => ({
    jobNimbusApiKey: "k", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 16_384, maxPageSize: 100,
    permissionProfile: profile, allowedTools, allowlistOverride: false,
  });
  const OPS = [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS];

  async function connect(appConfig: AppConfig, podium?: PodiumClient) {
    const server = createServer(appConfig, vi.fn<typeof fetch>(), undefined, podium);
    const client = new Client({ name: "podium-test", version: "1" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("registers the Podium tools for ops only when Podium is configured", async () => {
    const { store } = await connected();
    const podium = podiumWith(vi.fn<typeof fetch>(), store);
    const ops = await connect(config("ops", OPS), podium);
    const names = (await ops.listTools()).tools.map((tool) => tool.name);
    for (const name of [...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS]) expect(names).toContain(name);
    expect(names).toHaveLength(OPS.length);
    const tools = (await ops.listTools()).tools;
    for (const name of PODIUM_READ_TOOLS) expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
    // The message preview only saves a draft on this server.
    for (const name of PODIUM_WRITE_TOOLS) expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, name).toBe(["podium_preview_message", "podium_message_draft_status"].includes(name));
    expect(ops.getInstructions()).toContain("podium_send_message");

    const readonly = await connect(config("readonly", [...READONLY_TOOLS]), podium);
    expect((await readonly.listTools()).tools.some((tool) => tool.name.startsWith("podium_"))).toBe(false);

    const unconfigured = await connect(config("ops", OPS));
    expect((await unconfigured.listTools()).tools.some((tool) => tool.name.startsWith("podium_"))).toBe(false);
  });

  it("hides tools whose OAuth scope the connection does not request", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    const podium = new PodiumClient({
      tokens: new PodiumTokenManager(store, SETTINGS, fetchMock), store, fetchImplementation: fetchMock, timeoutMs: 1_000, maxResponseBytes: 65_536,
      scopes: ["read_phones", ...NOT_REQUESTED_SCOPES],
    });
    const client = await connect(config("ops", OPS), podium);
    const names = (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.startsWith("podium_")).sort();
    // Scopes this server never requests grant no tool, even when PODIUM_SCOPES lists them.
    expect(names).toEqual(["podium_get_call", "podium_list_calls"]);
    const info = await client.callTool({ name: "ops_connection_info", arguments: {} });
    const allowed = JSON.parse((info.content as Array<{ text: string }>)[0]!.text).permissions.allowed_tools as string[];
    expect(allowed.filter((name) => name.startsWith("podium_")).sort()).toEqual(names);
  });

  it("has no Podium review, invoice, feedback, appointment or campaign tool: not listed, a call is an unknown tool, and nothing reaches Podium or the audit log", async () => {
    const { store } = await connected();
    const fetchMock = vi.fn<typeof fetch>();
    const audited: string[] = [];
    const audit: WriteAuditor = async (action, _target, write) => { audited.push(action); return write(); };
    // No scopes list: every Podium scope counts as granted, the unrequested ones included.
    const client = await connect(config("ops", OPS), podiumWith(fetchMock, store, audit));
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect([...names, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS].filter((name) => NOT_OFFERED_PATTERN.test(name))).toEqual([]);
    for (const name of NOT_OFFERED_PODIUM) {
      expect(names).not.toContain(name);
      expect([...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS] as readonly string[]).not.toContain(name);
      for (const args of [{}, { uid: LOCATION }]) {
        await expect(client.callTool({ name, arguments: args })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(name) });
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(audited).toEqual([]);
  });

  it("shows Podium connection state in ops_connection_info without secrets", async () => {
    const { store } = await connected();
    const client = await connect(config("ops", OPS), podiumWith(vi.fn<typeof fetch>(), store));
    const result = await client.callTool({ name: "ops_connection_info", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(text).podium).toMatchObject({ configured: true, connected: true, connected_by: "admin@summit-roofing.example" });
    expect(text).not.toContain("access-1");
    expect(text).not.toContain("refresh-1");
  });

  it("keeps a storage sentinel out of ops_connection_info and usage, and keeps reconnect guidance", async () => {
    const { handleMcpRequest } = await import("../src/remote/mcp-handler.js");
    const SENTINEL = "fictional-storage-sentinel-7f3a";
    const usage: unknown[][] = [];
    const auditDb = {
      prepare: (query: string) => ({
        bind: (...values: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (query.includes("tool_usage")) usage.push(values);
            return { success: true, meta: { changes: 1 } };
          },
        }),
      }),
    };
    const roles = JSON.stringify({ "ops@summit-roofing.example": "ops" });
    const podiumEnv = (kv: MemoryKv, tokenKey = KEY) => ({
      JOBNIMBUS_API_KEY: "k", USER_ROLES: roles, AUDIT_DB: auditDb, OAUTH_KV: kv,
      PUBLIC_URL: "https://mcp.example", PODIUM_CLIENT_ID: "podium-client", PODIUM_CLIENT_SECRET: SECRET, PODIUM_TOKEN_KEY: tokenKey,
    });
    const callInfo = async (env: ReturnType<typeof podiumEnv>) => {
      const response = await handleMcpRequest(new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ops_connection_info", arguments: {} } }),
      }), env as never, "ops@summit-roofing.example", vi.fn());
      return (await response.json()) as { result: { content: Array<{ text: string }> } };
    };

    const throwing = new MemoryKv();
    throwing.get = async () => { throw new Error(SENTINEL); };
    usage.length = 0;
    const failed = await callInfo(podiumEnv(throwing));
    const failedText = JSON.stringify(failed);
    expect(failedText).not.toContain(SENTINEL);
    expect(JSON.stringify(usage)).not.toContain(SENTINEL);
    const failedPodium = JSON.parse(failed.result.content[0]!.text).podium as { connected: boolean; error?: string };
    expect(failedPodium.connected).toBe(false);
    expect(failedPodium.error).toMatch(/unknown/i);
    expect(failedPodium.error).not.toBe(SENTINEL);
    expect(failedPodium.error!.length).toBeLessThan(200);

    usage.length = 0;
    const disconnected = await callInfo(podiumEnv(new MemoryKv()));
    expect(JSON.parse(disconnected.result.content[0]!.text).podium).toMatchObject({ configured: true, connected: false });
    expect(JSON.parse(disconnected.result.content[0]!.text).podium.error).toBeUndefined();

    const sealed = new MemoryKv();
    await new PodiumTokenStore(sealed, KEY).save({
      access_token: "access-1", refresh_token: "refresh-1", expires_at: Date.now() + 3600_000,
      connected_by: "admin@summit-roofing.example", connected_at: "2026-11-04T00:00:00.000Z",
    });
    usage.length = 0;
    const reconnect = await callInfo(podiumEnv(sealed, "a-different-key-a-different-key-12345"));
    const reconnectText = JSON.stringify(reconnect);
    expect(reconnectText).toContain("/podium/connect");
    expect(reconnectText).toMatch(/must reconnect/);
    expect(JSON.parse(reconnect.result.content[0]!.text).podium).toMatchObject({ connected: false });
    expect(reconnectText).not.toContain(SENTINEL);
  });

  it("validates tool input and returns errors as isError", async () => {
    const { store } = await connected();
    const client = await connect(config("ops", OPS), podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ code: "unauthorized" }, 403)), store));
    const bad = await client.callTool({ name: "podium_get_conversation", arguments: { uid: "not-a-uuid" } });
    expect(bad.isError).toBe(true);
    const denied = await client.callTool({ name: "podium_list_calls", arguments: {} });
    expect(denied.isError).toBe(true);
    expect((denied.content as Array<{ text: string }>)[0]!.text).toMatch(/403/);
  });

  it("podium_get_contact never returns the uncut attributes of a 21-attribute contact", async () => {
    const { store } = await connected();
    const attributes = [...Array.from({ length: 20 }, (_, i) => ({ label: `Tag ${i}`, value: `v${i}` })), { label: "Hidden JNID", value: "abc123def456" }];
    const podium = podiumWith(vi.fn<typeof fetch>().mockResolvedValue(json({ data: { uid: "c1", name: "Ana", attributes }, metadata: {} })), store);
    const mcp = await connect(config("ops", OPS), podium);
    const result = await mcp.callTool({ name: "podium_get_contact", arguments: { identifier: "+15555550100" } });
    expect(result.isError).toBeFalsy();
    const body = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { contact: { attributes: unknown[] } };
    expect(Object.keys(body)).toEqual(["contact"]);
    expect(body.contact.attributes).toHaveLength(20);
    expect(JSON.stringify(body)).not.toContain("Hidden JNID");
    expect(JSON.stringify(body)).not.toContain("linkAttributes");
  });

  it("does not store tokens under a key that the OAuth library uses", () => {
    expect(PODIUM_CONNECTION_KEY.startsWith("podium:")).toBe(true);
  });
});
