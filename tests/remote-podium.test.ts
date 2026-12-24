import { afterEach, describe, expect, it, vi } from "vitest";
import { recentWriteLookup, type AuditStore } from "../src/remote/audit.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import { DEFAULT_PODIUM_SCOPES, handlePodiumRoute, type PodiumEnv } from "../src/remote/podium-routes.js";
import { PODIUM_CONNECTION_KEY, PodiumTokenStore, type KvLike } from "../src/podium/tokens.js";
import { STORED_DRAFT_ID_PATTERN } from "../src/podium/draft-store.js";
import { PODIUM_TOOL_SCOPES } from "../src/podium/tools.js";
import { draftHash } from "../src/draft-id.js";
import { PodiumClient } from "../src/podium/client.js";
import { SEND_CARD_HTML } from "../src/ui/send-card-view.js";
import { MemoryDraftDb } from "./support/memory-drafts.js";
import { insertedRow } from "./support/audit-insert.js";

const ISSUER = "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/podiumtest";
const TOKEN_KEY = "remote-test-podium-token-key-0123456789";
const ROLES = JSON.stringify({ "reader@summit-roofing.example": "readonly", "ops@summit-roofing.example": "ops", "admin@summit-roofing.example": "ops" });

/** Example names for what this server does not offer: reviews, invoices, feedback, appointments and campaigns are read in the Podium app. */
const NOT_OFFERED_PODIUM = ["podium_reviews", "podium_invoices", "podium_feedback", "podium_appointments", "podium_campaigns"];
const NOT_OFFERED_PATTERN = /^podium_(.*_)?(review|invoice|feedback|campaign)/;
/** Podium scopes this server never requests. */
const NOT_REQUESTED_SCOPES = ["read_payments", "read_feedback", "read_reviews", "read_appointments", "read_campaigns", "write_reviews"];

class MemoryKv implements KvLike {
  map = new Map<string, string>();
  async get(key: string) { return this.map.get(key) ?? null; }
  async put(key: string, value: string) { this.map.set(key, value); }
  async delete(key: string) { this.map.delete(key); }
}

class MemoryAudit implements AuditStore {
  rows = new Map<string, Record<string, unknown>>();
  /** tool_usage rows (the usage log), kept apart from the write audit rows. */
  usage: unknown[][] = [];
  /** Makes the recent-send lookup (SELECT) fail, as an unavailable D1 would. */
  failLookup = false;
  /** Makes every audit INSERT fail. */
  failInsert = false;
  /** The pending_drafts table (stored Podium drafts) in the same database. */
  drafts = new MemoryDraftDb();
  prepare(query: string) {
    if (query.includes("pending_drafts")) return this.drafts.prepare(query);
    if (query.includes("tool_usage")) {
      return { bind: (...values: unknown[]) => ({ first: async () => null, run: async () => { this.usage.push(values); return {}; } }) };
    }
    return {
      bind: (...values: unknown[]) => ({
        /** The recent-write lookup of src/remote/audit.ts: action, both targets and start bound in that order. */
        first: async () => {
          if (this.failLookup) throw new Error("d1 down");
          if (query === "SELECT email, action, outcome, started_at, finished_at FROM audit_log WHERE id = ?") return this.rows.get(String(values[0])) ?? null;
          expect(query).toMatch(/^SELECT started_at, outcome FROM audit_log WHERE action = \? AND target_id IN \(\?, \?\) AND started_at >= \? AND outcome IN \('pending', 'ok', 'unconfirmed'\) ORDER BY started_at DESC LIMIT 1$/);
          const [action, target, alternate, since] = values as string[];
          const found = [...this.rows.values()]
            .filter((row) => row.action === action && (row.target_id === target || row.target_id === alternate) && String(row.started_at) >= since! && ["pending", "ok", "unconfirmed"].includes(String(row.outcome)))
            .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
          return found[0] ? { started_at: found[0].started_at, outcome: found[0].outcome } : null;
        },
        run: async () => {
          if (query.startsWith("INSERT")) {
            if (this.failInsert) throw new Error("d1 down");
            // `id` is the primary key.
            if (this.rows.has(String(values[0]))) throw new Error("UNIQUE constraint failed: audit_log.id");
            if (query.includes("WHERE NOT EXISTS")) {
              const [id, at, email, action, target_id, detail, trace_id, window, alternate] = values;
              expect(window).toBe("-900 seconds");
              const started_at = String(at ?? new Date().toISOString());
              const since = new Date(Date.parse(started_at) - 900_000).toISOString();
              const blocked = [...this.rows.values()].some((row) => row.action === action && (row.target_id === target_id || row.target_id === alternate)
                && String(row.started_at) >= since && ["pending", "ok", "unconfirmed"].includes(String(row.outcome)));
              if (!blocked) this.rows.set(String(id), { started_at, email, action, target_id, outcome: "pending", detail, trace_id });
              return { success: true, meta: { changes: blocked ? 0 : 1 } };
            }
            const { table, row } = insertedRow(query, values);
            expect(table).toBe("audit_log");
            this.rows.set(String(row.id), { target_id: null, detail: null, ...row });
            return { success: true, meta: { changes: 1 } };
          } else {
            const [finished_at, outcome, detail, id] = values;
            Object.assign(this.rows.get(String(id)) ?? {}, { finished_at, outcome, detail });
          }
          return {};
        },
      }),
    };
  }
}

function podiumEnv(overrides: Partial<PodiumEnv> = {}): PodiumEnv & { OAUTH_KV: MemoryKv; AUDIT_DB: MemoryAudit } {
  return {
    OAUTH_KV: new MemoryKv(),
    AUDIT_DB: new MemoryAudit(),
    PUBLIC_URL: "https://mcp.example",
    ACCESS_ISSUER: ISSUER,
    ACCESS_CLIENT_ID: "access-client",
    ACCESS_CLIENT_SECRET: "access-secret",
    USER_ROLES: ROLES,
    PODIUM_CLIENT_ID: "podium-client",
    PODIUM_CLIENT_SECRET: "podium-secret-never-shown",
    PODIUM_TOKEN_KEY: TOKEN_KEY,
    PODIUM_ADMINS: "Admin@summit-roofing.example",
    ...overrides,
  } as PodiumEnv & { OAUTH_KV: MemoryKv; AUDIT_DB: MemoryAudit };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function accessIdentity(email: string, nonce: string) {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const now = Math.floor(Date.now() / 1000);
  // A fresh kid each time: the OIDC module caches signing keys by kid.
  const kid = crypto.randomUUID();
  const data = `${b64({ alg: "RS256", kid })}.${b64({ iss: ISSUER, aud: "access-client", exp: now + 600, iat: now, nonce, email, sub: "u1" })}`;
  const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(data))).toString("base64url");
  const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid } as JsonWebKey;
  return { idToken: `${data}.${signature}`, jwk };
}

const jwks: { current: JsonWebKey[] } = { current: [] };

function stubAccess() {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url.endsWith("/jwks")) return json({ keys: jwks.current });
    throw new Error(`unexpected global fetch ${url}`);
  }));
}

const cookieValue = (response: Response, name: string) =>
  (response.headers.get("Set-Cookie") ?? "").split(/,(?=\s*__Host)/).map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.split(";")[0]?.split("=")[1] ?? "";

async function runConnect(env: PodiumEnv, email: string, podiumFetch: typeof fetch) {
  stubAccess();
  const start = await handlePodiumRoute(new Request("https://mcp.example/podium/connect"), env, podiumFetch);
  expect(start!.status).toBe(302);
  const accessUrl = new URL(start!.headers.get("Location")!);
  const state = accessUrl.searchParams.get("state")!;
  expect(state.startsWith("podium.")).toBe(true);
  expect(accessUrl.searchParams.get("redirect_uri")).toBe("https://mcp.example/callback");
  const loginCookie = cookieValue(start!, "__Host-podium_login");
  expect(loginCookie).toBe(state);
  const nonce = accessUrl.searchParams.get("nonce")!;
  const { idToken, jwk } = await accessIdentity(email, nonce);
  jwks.current = [jwk];
  const accessFetch = vi.fn<typeof fetch>(async (input, init) => {
    if (String(input) === `${ISSUER}/token`) return json({ id_token: idToken });
    return podiumFetch(input, init);
  });
  const back = await handlePodiumRoute(
    new Request(`https://mcp.example/callback?code=access-code&state=${encodeURIComponent(state)}`, { headers: { Cookie: `__Host-podium_login=${loginCookie}` } }),
    env,
    accessFetch,
  );
  return { back: back!, accessFetch };
}

describe("Podium company connection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("connects end to end for a Podium admin and stores encrypted tokens", async () => {
    const env = podiumEnv();
    const podiumFetch = vi.fn<typeof fetch>(async () => json({ access_token: "podium-access", refresh_token: "podium-refresh" }));
    const { back } = await runConnect(env, "admin@summit-roofing.example", podiumFetch);
    expect(back.status).toBe(302);
    const podiumUrl = new URL(back.headers.get("Location")!);
    expect(podiumUrl.origin + podiumUrl.pathname).toBe("https://api.podium.com/oauth/authorize");
    expect(podiumUrl.searchParams.get("client_id")).toBe("podium-client");
    expect(podiumUrl.searchParams.get("redirect_uri")).toBe("https://mcp.example/podium/callback");
    expect(podiumUrl.searchParams.get("scope")).toBe(DEFAULT_PODIUM_SCOPES);
    const podiumState = podiumUrl.searchParams.get("state")!;
    const consentCookie = cookieValue(back, "__Host-podium_state");
    expect(consentCookie).toBe(podiumState);

    const done = await handlePodiumRoute(
      new Request(`https://mcp.example/podium/callback?code=podium-code&state=${podiumState}`, { headers: { Cookie: `__Host-podium_state=${consentCookie}` } }),
      env,
      podiumFetch,
    );
    expect(done!.status).toBe(200);
    expect(await done!.text()).toContain("Podium connected");
    const [tokenUrl, tokenInit] = podiumFetch.mock.calls.at(-1)! as [string, RequestInit];
    expect(tokenUrl).toBe("https://api.podium.com/oauth/token");
    expect(JSON.parse(String(tokenInit.body))).toEqual({
      client_id: "podium-client", client_secret: "podium-secret-never-shown", grant_type: "authorization_code", code: "podium-code", redirect_uri: "https://mcp.example/podium/callback",
    });
    const raw = env.OAUTH_KV.map.get(PODIUM_CONNECTION_KEY)!;
    expect(raw).not.toContain("podium-refresh");
    expect(await new PodiumTokenStore(env.OAUTH_KV, TOKEN_KEY).load()).toMatchObject({ refresh_token: "podium-refresh", connected_by: "admin@summit-roofing.example" });
    // The connect page is not a tool call, so its row has no trace id.
    expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ email: "admin@summit-roofing.example", action: "podium_connect", outcome: "ok", trace_id: null })]);

    // The state is single-use.
    const replay = await handlePodiumRoute(
      new Request(`https://mcp.example/podium/callback?code=podium-code&state=${podiumState}`, { headers: { Cookie: `__Host-podium_state=${consentCookie}` } }),
      env,
      podiumFetch,
    );
    expect(replay!.status).toBe(400);
  });

  it("refuses coworkers who are not Podium admins", async () => {
    const env = podiumEnv();
    const { back } = await runConnect(env, "ops@summit-roofing.example", vi.fn<typeof fetch>());
    expect(back.status).toBe(403);
    expect(await back.text()).toContain("not allowed to connect Podium");
  });

  it("rejects a callback without the browser cookie", async () => {
    const env = podiumEnv();
    await env.OAUTH_KV.put("podium:state:abc", JSON.stringify({ email: "admin@summit-roofing.example" }));
    const response = await handlePodiumRoute(new Request("https://mcp.example/podium/callback?code=x&state=abc"), env, vi.fn<typeof fetch>());
    expect(response!.status).toBe(400);
    expect(env.OAUTH_KV.map.has(PODIUM_CONNECTION_KEY)).toBe(false);
  });

  it("explains when Podium is not configured and leaves other routes alone", async () => {
    const env = podiumEnv({ PODIUM_CLIENT_SECRET: undefined });
    expect((await handlePodiumRoute(new Request("https://mcp.example/podium/connect"), env))!.status).toBe(503);
    expect(await handlePodiumRoute(new Request("https://mcp.example/callback?state=normal&code=x"), env)).toBeNull();
    expect(await handlePodiumRoute(new Request("https://mcp.example/"), env)).toBeNull();
  });

  it("does not request the scopes that no tool uses", () => {
    const requested = DEFAULT_PODIUM_SCOPES.split(" ");
    for (const scope of NOT_REQUESTED_SCOPES) expect(requested).not.toContain(scope);
    expect(requested).toEqual([
      "read_locations", "read_organizations", "read_users", "read_contacts", "read_messages", "read_phones", "write_messages", "write_contacts",
    ]);
    // Every tool scope is requested, except write_appointments (off by default).
    expect([...new Set(Object.values(PODIUM_TOOL_SCOPES))].filter((scope) => !requested.includes(scope))).toEqual(["write_appointments"]);
  });

  it("requests custom scopes when PODIUM_SCOPES is set", async () => {
    const env = podiumEnv({ PODIUM_SCOPES: `${DEFAULT_PODIUM_SCOPES} write_appointments` });
    const { back } = await runConnect(env, "admin@summit-roofing.example", vi.fn<typeof fetch>());
    expect(new URL(back.headers.get("Location")!).searchParams.get("scope")).toContain("write_appointments");
  });
});

describe("Podium tools over the remote MCP handler", () => {
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  async function handlerEnv(overrides: Partial<McpHandlerEnv> = {}) {
    const base = podiumEnv();
    await new PodiumTokenStore(base.OAUTH_KV, TOKEN_KEY).save({
      access_token: "podium-access", refresh_token: "podium-refresh", expires_at: Date.now() + 3600_000, connected_by: "admin@summit-roofing.example", connected_at: "2026-11-04T00:00:00Z",
    });
    return { ...base, JOBNIMBUS_API_KEY: "jn-key", ...overrides } as McpHandlerEnv & { AUDIT_DB: MemoryAudit };
  }

  const names = async (response: Response) => ((await response.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);

  it("adds Podium tools for ops (without create_appointment by default) and none for readonly", async () => {
    const env = await handlerEnv();
    const ops = await names(await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn()));
    expect(ops.filter((name) => name.startsWith("podium_"))).toHaveLength(17);
    expect(ops).not.toContain("podium_create_appointment");
    expect(ops).toContain("ops_customer_360");
    expect(ops).toHaveLength(34 + 18);
    const readonly = await names(await handleMcpRequest(rpc("tools/list"), env, "reader@summit-roofing.example", vi.fn()));
    expect(readonly.some((name) => name.startsWith("podium_"))).toBe(false);

    const withAppointments = await handlerEnv({ PODIUM_SCOPES: `${DEFAULT_PODIUM_SCOPES} write_appointments` });
    expect(await names(await handleMcpRequest(rpc("tools/list"), withAppointments, "ops@summit-roofing.example", vi.fn()))).toContain("podium_create_appointment");

    const unconfigured = await handlerEnv({ PODIUM_CLIENT_ID: undefined });
    expect(await names(await handleMcpRequest(rpc("tools/list"), unconfigured, "ops@summit-roofing.example", vi.fn()))).toHaveLength(34);
  });

  const SEND = { location_uid: "11111111-1111-4111-8111-111111111111", channel_type: "phone", to: "+15555550100", body: "private text" };
  /** Podium's answer to the recipient check of SEND: a contact with that phone, not opted out. */
  const podiumContact = (identifier = SEND.to) => json({ data: { uid: "pc1", name: "Ana B", channels: [{ type: "phone", identifier }] }, metadata: {} });
  const callText = async (response: Response) => ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;

  it("gives lead_signals in podium_get_conversation on ops (52 tools); readonly has 16 tools and none of Podium", async () => {
    const env = await handlerEnv();
    const conversation = "55555555-5555-4555-8555-555555555555";
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      const body = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.pathname === `/v4/conversations/${conversation}`) return body({ data: { uid: conversation, channel: { type: "sms", identifier: "+15555550100" }, createdAt: "2026-11-03T15:30:00Z" }, metadata: {} });
      if (url.pathname === `/v4/conversations/${conversation}/messages`) return body({ data: [], metadata: {} });
      if (url.pathname === `/v4/contacts/${conversation}`) return body({ data: { uid: "pc1", attributes: [{ label: "JNID", value: "jn0contact01" }] }, metadata: {} });
      if (url.pathname === "/api1/contacts/jn0contact01") return body({ jnid: "jn0contact01", is_active: true, source: 2, source_name: "Website" });
      throw new Error(`unexpected ${url.pathname}`);
    });
    const result = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_get_conversation", arguments: { uid: conversation } }), env, "ops@summit-roofing.example", fetchMock));
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0]!.text) as { lead_signals: Record<string, unknown> };
    expect(parsed.lead_signals).toMatchObject({ status: "ok", channel: "sms", jobnimbus_contact: { status: "linked", jnid: "jn0contact01", lead_source: { name: "Website", from: "contact" } } });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    expect(await names(await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn()))).toHaveLength(34 + 18);
    const readonly = await names(await handleMcpRequest(rpc("tools/list"), env, "reader@summit-roofing.example", vi.fn()));
    expect(readonly).toHaveLength(16);
    expect(readonly).not.toContain("podium_get_conversation");
  });

  it("advertises draft_id on podium_send_message (stored pd_ ids, and the JobNimbus form for a clear answer)", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { pattern?: string }>; required?: string[] } }[] } }).result.tools;
    const send = listed.find((entry) => entry.name === "podium_send_message")!;
    expect(send.inputSchema.properties.draft_id).toMatchObject({ pattern: "^(?:pd_[A-Za-z0-9_-]{22}|d[0-9a-f]{8})$" });
    // With confirm=true only draft_id is needed: the content fields are required by the draft call, not the schema.
    expect(send.inputSchema.required ?? []).toEqual([]);
  });

  it.each(["read_contacts", "write_contacts", "read_contacts write_contacts"])("gates contact upserts on both scopes (%s)", async (scopes) => {
    const env = await handlerEnv({ PODIUM_SCOPES: scopes });
    const tools = await names(await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn()));
    expect(tools.includes("podium_create_contact")).toBe(scopes.includes(" "));
  });

  it("advertises podium_update_contact with confirm and a pd_ draft_id, and nothing required", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { pattern?: string; type?: string }>; required?: string[] } }[] } }).result.tools;
    const update = listed.find((entry) => entry.name === "podium_update_contact")!;
    expect(update.inputSchema.properties.draft_id).toMatchObject({ pattern: "^pd_[A-Za-z0-9_-]{22}$" });
    expect(update.inputSchema.properties.confirm).toMatchObject({ type: "boolean" });
    // With confirm=true only draft_id is needed: identifier is required by the draft call, not the schema.
    expect(update.inputSchema.required ?? []).toEqual([]);
  });

  /** Podium's answer to a contact read for podium_update_contact (invented data). */
  const updateContact = (email = "ana@old.example") => json({ data: { uid: "pc1", name: "Ana B", channels: [{ type: "phone", identifier: "+15555550100" }, { type: "email", identifier: email }], locations: [{ uid: "11111111-1111-4111-8111-111111111111" }] }, metadata: {} });
  const UPDATE = { identifier: "+15555550100", email: "ana.private@new.example" };

  it("stores a podium_update_contact draft for the signed-in coworker, applies it with only confirm and draft_id, and audits no value", async () => {
    const env = await handlerEnv();
    const draftFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact());
    const draft = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: UPDATE }), env, "OPS@summit-roofing.example", draftFetch));
    expect(draft.isError).toBeFalsy();
    const drafted = JSON.parse(draft.content[0]!.text) as { status: string; draft_id: string; changes: unknown };
    expect(drafted).toMatchObject({ status: "draft_not_sent", changes: [{ field: "email", before: ["ana@old.example"], after: "ana.private@new.example" }] });
    expect(draftFetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect([...env.AUDIT_DB.rows.values()]).toHaveLength(0);
    expect([...env.AUDIT_DB.drafts.rows.values()]).toEqual([expect.objectContaining({ id: drafted.draft_id, email: "ops@summit-roofing.example", tool: "podium_update_contact", used_at: null })]);
    expect(JSON.stringify([...env.AUDIT_DB.drafts.rows.values()])).not.toContain("private");

    // Another coworker cannot use it.
    const otherFetch = vi.fn<typeof fetch>();
    const other = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: { confirm: true, draft_id: drafted.draft_id } }), env, "admin@summit-roofing.example", otherFetch));
    expect(other.isError).toBe(true);
    expect(other.content[0]!.text).toMatch(/^This call made no change: no draft with this draft_id was found/);
    expect(otherFetch).not.toHaveBeenCalled();

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact()).mockResolvedValueOnce(json({ data: {}, metadata: {} }, 202));
    const applied = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: { confirm: true, draft_id: drafted.draft_id } }), env, "ops@summit-roofing.example", fetchMock));
    expect(applied.isError).toBeFalsy();
    expect(JSON.parse(applied.content[0]!.text)).toMatchObject({ status: "accepted" });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PATCH"]);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body))).toEqual({ email: "ana.private@new.example" });
    const rows = [...env.AUDIT_DB.rows.values()];
    expect(rows).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "podium_update_contact", target_id: "***0100", outcome: "ok" })]);
    for (const value of ["private", "old.example", "Ana"]) expect(JSON.stringify(rows)).not.toContain(value);
    expect(env.AUDIT_DB.drafts.rows.get(drafted.draft_id)).toMatchObject({ payload: "", used_at: expect.any(String) });
  });

  it("blocks a podium_update_contact confirm when the contact changed in Podium since the draft: no PATCH, no audit row", async () => {
    const env = await handlerEnv();
    const draft = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: UPDATE }), env, "ops@summit-roofing.example", vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact())));
    const { draft_id: draftId } = JSON.parse(draft.content[0]!.text) as { draft_id: string };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact("changed@meanwhile.example"));
    const blocked = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: { confirm: true, draft_id: draftId } }), env, "ops@summit-roofing.example", fetchMock));
    expect(JSON.parse(blocked.content[0]!.text)).toMatchObject({ status: "blocked_changed_since_draft", changed_in_podium: ["email"], changes: [{ field: "email", before: ["changed@meanwhile.example"] }] });
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect([...env.AUDIT_DB.rows.values()]).toHaveLength(0);
  });

  it("has no Podium review, invoice, feedback, appointment or campaign tool: not listed, a call is an unknown tool with no request, audit row or draft", async () => {
    // Unrequested scopes set in PODIUM_SCOPES add no such tool.
    const env = await handlerEnv();
    const extraScopes = await handlerEnv({ PODIUM_SCOPES: `${DEFAULT_PODIUM_SCOPES} ${NOT_REQUESTED_SCOPES.join(" ")}` });
    for (const handler of [env, extraScopes]) {
      const listedNames = await names(await handleMcpRequest(rpc("tools/list"), handler, "ops@summit-roofing.example", vi.fn()));
      expect(listedNames).toHaveLength(34 + 18);
      for (const name of NOT_OFFERED_PODIUM) expect(listedNames).not.toContain(name);
      expect(listedNames.filter((name) => NOT_OFFERED_PATTERN.test(name))).toEqual([]);
      const fetchMock = vi.fn<typeof fetch>();
      const id = "33333333-3333-4333-8333-333333333333";
      for (const name of NOT_OFFERED_PODIUM) {
        for (const args of [{}, { uid: id }]) {
          const response = await handleMcpRequest(rpc("tools/call", { name, arguments: args }), handler, "ops@summit-roofing.example", fetchMock);
          const body = (await response.json()) as { result?: unknown; error?: { code: number; message: string } };
          expect(body.result).toBeUndefined();
          expect(body.error).toMatchObject({ code: -32602, message: expect.stringContaining(name) });
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expect([...handler.AUDIT_DB.rows.values()]).toHaveLength(0);
      expect([...handler.AUDIT_DB.drafts.rows.values()]).toHaveLength(0);
    }
  });

  it("answers invoice and appointment questions with the JobNimbus tools", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const { hostname, pathname } = new URL(String(input));
      expect(hostname).toBe("app.jobnimbus.com");
      return json(pathname.endsWith("/invoices/inv1") ? { jnid: "inv1", is_active: true, total: 10, items: [] } : { count: 0, results: [] });
    });
    const calls: [string, Record<string, unknown>][] = [
      ["jobnimbus_invoices_report", { from_date: "2026-11-01", to_date: "2026-11-30", date_basis: "created" }],
      ["jobnimbus_list_finance_records", { kind: "invoices" }],
      ["jobnimbus_get_finance_record", { kind: "invoices", jnid: "inv1" }],
      ["jobnimbus_schedule", { from_date: "2026-11-02", to_date: "2026-11-08" }],
    ];
    for (const [name, args] of calls) {
      const result = await callText(await handleMcpRequest(rpc("tools/call", { name, arguments: args }), env, "ops@summit-roofing.example", fetchMock));
      expect(result.isError, `${name}: ${result.content[0]!.text}`).toBeFalsy();
    }
    expect(fetchMock).toHaveBeenCalled();
    for (const [, init] of fetchMock.mock.calls) expect(init?.method).toBe("GET");
  });

  it("refuses a confirmed send without draft_id: no request, no audit row", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>();
    const result = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_send_message", arguments: { ...SEND, confirm: true } }), env, "ops@summit-roofing.example", fetchMock));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/needs the draft_id.*No message was sent/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect([...env.AUDIT_DB.rows.values()]).toHaveLength(0);
  });

  it("stores the draft for the signed-in coworker, sends it with only confirm and draft_id, and audits no message text", async () => {
    const env = await handlerEnv();
    const draftFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact());
    const draftResult = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_send_message", arguments: SEND }), env, "OPS@summit-roofing.example", draftFetch));
    const draftId = (JSON.parse(draftResult.content[0]!.text) as { draft_id: string }).draft_id;
    expect(draftId).toMatch(STORED_DRAFT_ID_PATTERN);
    expect([...env.AUDIT_DB.rows.values()]).toHaveLength(0);
    // One stored draft, bound to the verified (lower-case) email, its text encrypted.
    expect([...env.AUDIT_DB.drafts.rows.values()]).toEqual([expect.objectContaining({ id: draftId, email: "ops@summit-roofing.example", tool: "podium_send_message", used_at: null })]);
    expect(JSON.stringify([...env.AUDIT_DB.drafts.rows.values()])).not.toContain("private text");
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "resource_not_found" }, 404))
      .mockResolvedValueOnce(json({ data: { uid: "msg-1" }, metadata: {} }));
    const response = await handleMcpRequest(
      rpc("tools/call", { name: "podium_send_message", arguments: { confirm: true, draft_id: draftId } }),
      env,
      "OPS@summit-roofing.example",
      fetchMock,
    );
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("sent_to_podium");
    const [, sendInit] = fetchMock.mock.calls[1]!;
    expect(JSON.parse(String(sendInit?.body))).toEqual({ body: "private text", channel: { type: "phone", identifier: "+15555550100" }, locationUid: SEND.location_uid, setOpenInbox: false });
    const rows = [...env.AUDIT_DB.rows.values()];
    expect(rows).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "podium_send_message", outcome: "ok" })]);
    expect(JSON.stringify(rows)).not.toContain("private text");
    expect(JSON.stringify(rows)).not.toContain("5555550100");
    // After use the stored payload is cleared.
    expect(env.AUDIT_DB.drafts.rows.get(draftId)).toMatchObject({ payload: "", used_at: expect.any(String) });
    // Podium tools go through the same usage log wrapper as JobNimbus tools.
    expect(env.AUDIT_DB.usage.map((row) => row[1])).toEqual(["podium_send_message", "podium_send_message"]);
    expect(JSON.stringify(env.AUDIT_DB.usage)).not.toContain("private text");
    // The send's audit row carries the trace id of the confirm call's usage row, not the draft call's; neither answer shows it.
    const [draftTrace, confirmTrace] = env.AUDIT_DB.usage.map((row) => row[6]);
    expect(confirmTrace).toMatch(/^[0-9a-f-]{36}$/);
    expect(draftTrace).toMatch(/^[0-9a-f-]{36}$/);
    expect(draftTrace).not.toBe(confirmTrace);
    expect(rows[0]!.trace_id).toBe(confirmTrace);
    expect(JSON.stringify([draftResult, body])).not.toContain(String(confirmTrace));
    expect(JSON.stringify([draftResult, body])).not.toContain(String(draftTrace));
  });

  it("sends a confirmed message once when Podium answers 503, and audits it as unconfirmed", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ code: "resource_not_found" }, 404))
      .mockImplementation(async () => json({ code: "internal_server_error" }, 503));
    const result = await callText(await handleMcpRequest(
      rpc("tools/call", { name: "podium_send_message", arguments: { ...SEND, confirm: true, draft_id: draftId } }),
      env,
      "ops@summit-roofing.example",
      fetchMock,
    ));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/unconfirmed/);
    const methods = fetchMock.mock.calls.map(([, init]) => init?.method);
    expect(methods).toEqual(["GET", "POST"]);
    expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ action: "podium_send_message", outcome: "unconfirmed" })]);
  });

  /** Drafts SEND (or a variant) through the handler (Podium answers the recipient check with a contact that has SEND.to) and returns its draft_id. */
  const draftIdThrough = async (env: McpHandlerEnv, args: Record<string, unknown> = SEND, email = "ops@summit-roofing.example") => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact());
    return (JSON.parse((await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_send_message", arguments: args }), env, email, fetchMock))).content[0]!.text) as { draft_id: string }).draft_id;
  };
  /** Confirms a draft through the handler; Podium answers the opt-out read with 404 and the send with `send`. */
  const confirmThrough = async (env: McpHandlerEnv, draftId: string, args: Record<string, unknown> = SEND, send: Response = json({ data: { uid: "msg-1" }, metadata: {} }), email = "ops@summit-roofing.example") => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404)).mockResolvedValueOnce(send);
    const result = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_send_message", arguments: { ...args, confirm: true, draft_id: draftId } }), env, email, fetchMock));
    return { result, fetchMock };
  };
  /**
   * The audit target of a SEND-like message: location, masked recipient and
   * the content hash (`draftHash` of the fields in this order). Written out
   * here so a change to the key, which would reopen the repeat window, fails a
   * test.
   */
  const targetOf = async (args: { location_uid: string; to: string; body: string }) =>
    `${args.location_uid}:***${args.to.slice(-4)}:${draftHash([args.location_uid, "phone", args.to, args.body, null, null, null, false])}`;
  const seedSend = async (env: { AUDIT_DB: MemoryAudit }, outcome: string, minutesAgo: number) =>
    env.AUDIT_DB.rows.set(`seed-${outcome}-${minutesAgo}`, {
      started_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), email: "other@summit-roofing.example", action: "podium_send_message",
      target_id: await targetOf(SEND), outcome,
    });

  it("audits the send with a content hash in the target, never the text, and refuses the same text again within 15 minutes, also from a new draft", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    const first = await confirmThrough(env, draftId);
    expect(first.result.content[0]!.text).toContain("sent_to_podium");
    expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ target_id: await targetOf(SEND), outcome: "ok" })]);
    expect(JSON.stringify([...env.AUDIT_DB.rows.values()])).not.toContain("private text");

    const newDraftId = await draftIdThrough(env);
    expect(newDraftId).not.toBe(draftId);
    const again = await confirmThrough(env, newDraftId);
    expect(again.result.isError).toBeFalsy();
    const blocked = JSON.parse(again.result.content[0]!.text) as Record<string, unknown>;
    expect(blocked).toMatchObject({ status: "blocked_already_sent", draft_id: newDraftId, earlier_send: { outcome: "ok" } });
    expect(String(blocked.next_step)).toMatch(/^This exact message was already sent or attempted at \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T\. Check the conversation in Podium\. If another send is needed, wait until \d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T \(drafting it again if this draft has expired by then\)\.$/);
    expect(again.fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.rows.size).toBe(1);
  });

  it("refuses the used draft, and the same text from a new draft, after a send that ended unconfirmed", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    const first = await confirmThrough(env, draftId, SEND, json({ code: "internal_server_error" }, 503));
    expect(first.result.isError).toBe(true);
    expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ outcome: "unconfirmed" })]);
    const same = await confirmThrough(env, draftId);
    expect(same.result.isError).toBe(true);
    expect(same.result.content[0]!.text).toMatch(/^This call sent no message: this draft was already used at /);
    expect(same.fetchMock).not.toHaveBeenCalled();
    const again = await confirmThrough(env, await draftIdThrough(env));
    expect(again.result.content[0]!.text).toContain("blocked_already_sent");
    expect(again.result.content[0]!.text).toContain("\"outcome\":\"unconfirmed\"");
    expect(again.fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.rows.size).toBe(1);
  });

  it.each(["ok", "unconfirmed", "pending"])("refuses the same text while an earlier %s row is within the window", async (outcome) => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    await seedSend(env, outcome, 14);
    const again = await confirmThrough(env, draftId);
    expect(JSON.parse(again.result.content[0]!.text)).toMatchObject({ status: "blocked_already_sent", earlier_send: { outcome } });
    expect(again.fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.rows.size).toBe(1);
  });

  it("sends the same text from a new draft after a failed earlier send (Podium rejected it, nothing was sent)", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    const rejected = await confirmThrough(env, draftId, SEND, json({ code: "bad_request" }, 400));
    expect(rejected.result.isError).toBe(true);
    expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ outcome: "failed" })]);
    // A failed send does not free the draft: the same draft_id is refused, a new draft sends.
    expect((await confirmThrough(env, draftId)).result.content[0]!.text).toMatch(/already used at/);
    const again = await confirmThrough(env, await draftIdThrough(env));
    expect(again.result.content[0]!.text).toContain("sent_to_podium");
    expect(again.fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST"]);
    expect([...env.AUDIT_DB.rows.values()].map((row) => row.outcome)).toEqual(["failed", "ok"]);
  });

  it("refuses the same text after an earlier send with the same audit target, and every send writes a target of that form", async () => {
    const env = await handlerEnv();
    // An earlier send: its target ends in the content hash of the same fields.
    const contentHash = draftHash([SEND.location_uid, "phone", SEND.to, SEND.body, null, null, null, false]);
    env.AUDIT_DB.rows.set("earlier-send", {
      started_at: new Date(Date.now() - 5 * 60_000).toISOString(), email: "ops@summit-roofing.example", action: "podium_send_message",
      target_id: `${SEND.location_uid}:***0100:${contentHash}`, outcome: "unconfirmed",
    });
    const again = await confirmThrough(env, await draftIdThrough(env));
    expect(JSON.parse(again.result.content[0]!.text)).toMatchObject({ status: "blocked_already_sent", earlier_send: { outcome: "unconfirmed" } });
    expect(again.fetchMock).not.toHaveBeenCalled();
    // A send writes that same target, so the next one finds it.
    const fresh = await handlerEnv();
    await confirmThrough(fresh, await draftIdThrough(fresh));
    expect([...fresh.AUDIT_DB.rows.values()].map((row) => row.target_id)).toEqual([`${SEND.location_uid}:***0100:${contentHash}`]);
  });

  it("sends the same text again once the earlier send is older than the window", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    await seedSend(env, "ok", 16);
    const again = await confirmThrough(env, draftId);
    expect(again.result.content[0]!.text).toContain("sent_to_podium");
    expect(env.AUDIT_DB.rows.size).toBe(2);
  });

  it("answers another coworker's draft_id as not found, and a JobNimbus-form draft_id as not a message draft: nothing read, sent or audited", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env, SEND, "ops@summit-roofing.example");
    const other = await confirmThrough(env, draftId, {}, undefined, "admin@summit-roofing.example");
    expect(other.result.isError).toBe(true);
    expect(other.result.content[0]!.text).toMatch(/^This call sent no message: no draft with this draft_id was found\./);
    expect(other.result.content[0]!.text).not.toMatch(/someone else|another coworker|belongs/);
    expect(other.fetchMock).not.toHaveBeenCalled();
    const otherForm = await confirmThrough(env, "d12345678", SEND);
    expect(otherForm.result.isError).toBe(true);
    expect(otherForm.result.content[0]!.text).toMatch(/^This draft_id is not the id of a stored message draft\. No message was sent\. Ask for a new draft\./);
    expect(otherForm.fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.rows.size).toBe(0);
    // The owner can still send it.
    expect((await confirmThrough(env, draftId, {})).result.content[0]!.text).toContain("sent_to_podium");
  });

  it("sends a changed text: a new draft has a new draft_id", async () => {
    const env = await handlerEnv();
    await confirmThrough(env, await draftIdThrough(env));
    const changed = { ...SEND, body: "private text, changed" };
    const changedId = await draftIdThrough(env, changed);
    const sent = await confirmThrough(env, changedId, changed);
    expect(sent.result.content[0]!.text).toContain("sent_to_podium");
    expect(env.AUDIT_DB.rows.size).toBe(2);
  });

  it("sends nothing when the audit log cannot be checked for an earlier send", async () => {
    const env = await handlerEnv();
    const draftId = await draftIdThrough(env);
    env.AUDIT_DB.failLookup = true;
    const { result, fetchMock } = await confirmThrough(env, draftId);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No message was sent: the audit log could not be checked for an earlier send.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.rows.size).toBe(0);
  });

  // ---------- the server resolves the recipient ----------

  const toolCall = (args: Record<string, unknown>) => rpc("tools/call", { name: "podium_send_message", arguments: args });
  const resultOf = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text) as Record<string, unknown>;

  it("refuses a to that no Podium contact has through the handler: no draft stored, nothing sent or audited", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404));
    const result = await callText(await handleMcpRequest(toolCall(SEND), env, "ops@summit-roofing.example", fetchMock));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^No Podium contact has this phone number, so no draft was saved and nothing was sent\. .*conversation_uid.*jobnimbus_contact_id.*new_recipient: true/);
    expect(env.AUDIT_DB.drafts.rows.size).toBe(0);
    expect(env.AUDIT_DB.rows.size).toBe(0);
  });

  it("resolves jobnimbus_contact_id with the connection's JobNimbus client (one contact read), then reads the opt-out in Podium", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api1/contacts/jn0contact01") {
        return json({ jnid: "jn0contact01", is_active: true, display_name: "Ana B", mobile_phone: "555-555-0100", email: "" });
      }
      return json({ code: "resource_not_found" }, 404);
    });
    const result = await callText(await handleMcpRequest(toolCall({ ...SEND, jobnimbus_contact_id: "jn0contact01" }), env, "ops@summit-roofing.example", fetchMock));
    expect(result.isError).toBeFalsy();
    expect(resultOf(result)).toMatchObject({ status: "draft_not_sent", recipient_source: "jobnimbus_contact", draft: { recipient: { name: "Ana B", jobnimbus_contact_id: "jn0contact01" } } });
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/api1/contacts/jn0contact01", "/v4/contacts/%2B15555550100"]);
    expect(env.AUDIT_DB.drafts.rows.size).toBe(1);
  });

  it("refuses the draft when JobNimbus cannot be read through the handler", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: "server error" }, 500));
    const result = await callText(await handleMcpRequest(toolCall({ ...SEND, jobnimbus_contact_id: "jn0contact01" }), env, "ops@summit-roofing.example", fetchMock));
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^The JobNimbus contact could not be read, so the recipient could not be checked\. Nothing was saved or sent\./);
    expect(fetchMock.mock.calls.every(([input]) => new URL(String(input)).pathname.startsWith("/api1/"))).toBe(true);
    expect(env.AUDIT_DB.drafts.rows.size).toBe(0);
  });

  it("advertises the recipient inputs on podium_send_message", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: { name: string; inputSchema: { properties: Record<string, { type?: string; format?: string; pattern?: string }> } }[] } }).result.tools;
    const properties = listed.find((entry) => entry.name === "podium_send_message")!.inputSchema.properties;
    expect(properties.conversation_uid).toMatchObject({ type: "string" });
    expect(properties.jobnimbus_contact_id).toMatchObject({ type: "string", pattern: "^[A-Za-z0-9_-]+$" });
    expect(properties.new_recipient).toMatchObject({ type: "boolean" });
  });

  it("records new_recipient in the audit row of the send (the flag, never the text or phone), kept with an error", async () => {
    const env = await handlerEnv();
    const args = { ...SEND, new_recipient: true };
    const draftFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404));
    const draft = resultOf(await callText(await handleMcpRequest(toolCall(args), env, "ops@summit-roofing.example", draftFetch)));
    expect(draft).toMatchObject({ status: "draft_not_sent", recipient_source: "new_recipient", warnings: [expect.stringMatching(/^New recipient/)] });
    const sent = await confirmThrough(env, String(draft.draft_id), args);
    expect(sent.result.content[0]!.text).toContain("sent_to_podium");
    const rows = [...env.AUDIT_DB.rows.values()];
    expect(rows).toEqual([expect.objectContaining({ action: "podium_send_message", outcome: "ok", detail: "new_recipient" })]);
    expect(JSON.stringify(rows)).not.toMatch(/private text|5555550100/);

    const other = { ...args, body: "private text, second" };
    const second = resultOf(await callText(await handleMcpRequest(toolCall(other), env, "ops@summit-roofing.example", vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404)))));
    await confirmThrough(env, String(second.draft_id), other, json({ code: "bad_request" }, 400));
    expect([...env.AUDIT_DB.rows.values()][1]).toMatchObject({ outcome: "failed", detail: expect.stringMatching(/^new_recipient; /) });
    // A send to a recipient from a record has no flag.
    const fresh = await handlerEnv();
    await confirmThrough(fresh, await draftIdThrough(fresh));
    expect([...fresh.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ outcome: "ok", detail: null })]);
  });

  // ---------- the confirm card ----------

  const PREVIEW_TOOL = "podium_preview_message";
  const APPROVED_TOOL = "podium_send_approved_message";
  const STATUS_TOOL = "podium_message_draft_status";
  const CANCEL_TOOL = "podium_cancel_message_draft";
  const CARD_TOOLS = [APPROVED_TOOL, CANCEL_TOOL, STATUS_TOOL];
  const UI = "io.modelcontextprotocol/ui";
  const CARDS = { extensions: { [UI]: { mimeTypes: ["text/html;profile=mcp-app"] } } };

  /** A 2026-07-28 request, whose envelope declares `capabilities`. */
  const modernRpc = (method: string, params: Record<string, unknown>, capabilities: Record<string, unknown> = CARDS, url = "https://mcp.example/mcp") => {
    const named = params.name ?? params.uri;
    return new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method,
        ...(typeof named === "string" ? { "Mcp-Name": named } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method,
        params: { ...params, _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": capabilities,
          // The same name with and without cards: only the capabilities tell them apart.
          "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2.1.346" },
        } },
      }),
    });
  };
  type CardResult = { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, any> };
  /** A tools/call from an app that shows cards (or with other `capabilities`; null: a 2025-era request). */
  const cardCall = async (env: McpHandlerEnv, name: string, args: Record<string, unknown>, fetchMock: typeof fetch = vi.fn<typeof fetch>(), { capabilities = CARDS as Record<string, unknown> | null, email = "ops@summit-roofing.example" } = {}) => {
    const params = { name, arguments: args };
    const response = await handleMcpRequest(capabilities ? modernRpc("tools/call", params, capabilities) : rpc("tools/call", params), env, email, fetchMock);
    const body = (await response.json()) as { result?: CardResult; error?: { code: number } };
    return body.result ?? ({ isError: true, content: [{ text: JSON.stringify(body.error) }], structuredContent: {} } as CardResult);
  };
  const previewed = async (env: McpHandlerEnv, args: Record<string, unknown> = SEND, options = {}) =>
    cardCall(env, PREVIEW_TOOL, args, vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact()), options);
  /** Podium's answers to a send: the opt-out read (404: none recorded), then the message. */
  const sendFetch = (send: Response = json({ data: { uid: "msg-1" }, metadata: {} })) =>
    vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404)).mockResolvedValueOnce(send);

  it("lists the preview for the model with its card, and the send for the card only", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: Record<string, any>[] } }).result.tools;
    const preview = listed.find((tool) => tool.name === PREVIEW_TOOL)!;
    const approved = listed.find((tool) => tool.name === APPROVED_TOOL)!;
    expect(preview._meta.ui).toEqual({ resourceUri: "ui://roofing-ops/podium-send-card.html", visibility: ["model"] });
    expect(approved._meta.ui).toEqual({ visibility: ["app"] });
    expect(Object.keys(approved.inputSchema.properties)).toEqual(["draft_id"]);
    // The preview takes a draft's fields and neither confirm nor draft_id.
    const send = listed.find((tool) => tool.name === "podium_send_message")!;
    expect(Object.keys(preview.inputSchema.properties)).toEqual(Object.keys(send.inputSchema.properties).filter((name) => name !== "confirm" && name !== "draft_id"));
    expect(preview.inputSchema.additionalProperties).toBe(false);
    for (const email of ["reader@summit-roofing.example"]) {
      const readonly = await names(await handleMcpRequest(rpc("tools/list"), env, email, vi.fn()));
      expect(readonly).not.toContain(PREVIEW_TOOL);
      expect(readonly).not.toContain(APPROVED_TOOL);
    }
  });

  it("never names the card's own tools in anything the model reads", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: Record<string, any>[] } }).result.tools;
    const texts: unknown[] = listed.filter((tool) => !CARD_TOOLS.includes(tool.name));
    texts.push(await (await handleMcpRequest(rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }), env, "ops@summit-roofing.example", vi.fn())).json());
    const info = await callText(await handleMcpRequest(rpc("tools/call", { name: "ops_connection_info", arguments: {} }), env, "ops@summit-roofing.example", vi.fn()));
    expect((JSON.parse(info.content[0]!.text) as { permissions: { allowed_tools: string[] } }).permissions.allowed_tools).toContain(PREVIEW_TOOL);
    texts.push(info, await previewed(env), await previewed(env, SEND, { capabilities: {} }), await cardCall(env, "podium_send_message", SEND));
    for (const text of texts) for (const name of CARD_TOOLS) expect(JSON.stringify(text)).not.toContain(name);
  });

  it("previews: checks the recipient, stores one draft, sends nothing, and gives the card the data and the model one line", async () => {
    const env = await handlerEnv();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact());
    const result = await cardCall(env, PREVIEW_TOOL, SEND, fetchMock);
    expect(result.isError).toBeFalsy();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET"]);
    expect(result.structuredContent).toEqual({
      status: "draft_not_sent", draft_id: expect.stringMatching(STORED_DRAFT_ID_PATTERN), channel: "phone",
      recipient: { name: "Ana B", address: SEND.to, source: "podium_contact" },
      location_uid: SEND.location_uid, text: SEND.body, subject: null, sender_name: null, contact_name: null, open_in_inbox: false,
      opt_out: "none_recorded", expires_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/), expires_at_local: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} E[SD]T$/), warnings: [], next_step: expect.any(String),
    });
    // No record text; the draft_id is there so that the card's later note can be matched to this message.
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.text).toMatch(/^Draft ready \(draft_id pd_[\w-]{22}\); waiting for the user to press Send in the card \(until .*\)\. Nothing was sent: sending is left to the card's Send button\. The app may tell you what the user pressed; if it does not, read the Podium conversation before saying whether it was sent\.$/);
    expect([...env.AUDIT_DB.drafts.rows.values()]).toEqual([expect.objectContaining({ id: result.structuredContent.draft_id, email: "ops@summit-roofing.example", tool: "podium_send_message", used_at: null })]);
    expect(env.AUDIT_DB.rows.size).toBe(0);
    expect(env.AUDIT_DB.usage.map((row) => row[1])).toEqual([PREVIEW_TOOL]);
  });

  it("previews to an opted-out customer without a draft, and says when the opt-out could not be read", async () => {
    const env = await handlerEnv();
    const optedOut = json({ data: { uid: "pc1", name: "Ana B", channels: [{ type: "phone", identifier: SEND.to, transactionalOptedOutAt: "2026-11-01T00:00:00Z" }] }, metadata: {} });
    const refused = await cardCall(env, PREVIEW_TOOL, SEND, vi.fn<typeof fetch>().mockResolvedValueOnce(optedOut));
    expect(refused.structuredContent).toMatchObject({ status: "not_sent_opted_out", draft_id: null, opt_out: "opted_out", expires_at_local: null });
    expect(refused.content[0]!.text).toMatch(/^This customer opted out/);
    expect(env.AUDIT_DB.drafts.rows.size).toBe(0);
    const unread = await cardCall(env, PREVIEW_TOOL, { ...SEND, new_recipient: true }, vi.fn<typeof fetch>(async () => json({ code: "unauthorized" }, 403)));
    expect(unread.structuredContent).toMatchObject({ status: "draft_not_sent", opt_out: "not_checked", warnings: [expect.stringMatching(/^New recipient/), expect.stringMatching(/could not be read/)] });
  });

  it("refuses confirm, draft_id or a missing text on the preview, and saves nothing on an unknown recipient", async () => {
    const env = await handlerEnv();
    for (const args of [{ ...SEND, confirm: true }, { ...SEND, draft_id: `pd_${"a".repeat(22)}` }, { ...SEND, body: undefined }]) {
      const fetchMock = vi.fn<typeof fetch>();
      expect((await cardCall(env, PREVIEW_TOOL, args, fetchMock)).isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    }
    const unknown = await cardCall(env, PREVIEW_TOOL, SEND, vi.fn<typeof fetch>().mockResolvedValueOnce(json({ code: "resource_not_found" }, 404)));
    expect(unknown.content[0]!.text).toMatch(/^No Podium contact has this phone number/);
    expect(env.AUDIT_DB.drafts.rows.size).toBe(0);
  });

  it("sends the stored draft from the card with the same request and audit row as a confirmed podium_send_message, once", async () => {
    const run = async (viaCard: boolean) => {
      const env = await handlerEnv();
      const draftId = (await previewed(env, SEND, viaCard ? {} : { capabilities: {} })).structuredContent.draft_id as string;
      const fetchMock = sendFetch();
      const result = viaCard
        ? await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock)
        : await cardCall(env, "podium_send_message", { confirm: true, draft_id: draftId }, fetchMock, { capabilities: {} });
      const rows = [...env.AUDIT_DB.rows.values()].map(({ action, target_id, email, outcome, detail }) => ({ action, target_id, email, outcome, detail }));
      return { env, draftId, result, rows, requests: fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body]) };
    };
    const card = await run(true);
    const text = await run(false);
    expect(card.result.isError).toBeFalsy();
    expect(card.result.structuredContent).toMatchObject({ status: "sent_to_podium", message_uid: "msg-1" });
    expect(card.requests).toEqual(text.requests);
    expect(card.rows).toEqual(text.rows);
    expect(card.rows).toEqual([{ action: "podium_send_message", target_id: await targetOf(SEND), email: "ops@summit-roofing.example", outcome: "ok", detail: null }]);
    expect(card.env.AUDIT_DB.drafts.rows.get(card.draftId)).toMatchObject({ payload: "", used_at: expect.any(String) });

    const again = vi.fn<typeof fetch>();
    const second = await cardCall(card.env, APPROVED_TOOL, { draft_id: card.draftId }, again);
    expect(second).toMatchObject({ isError: true, structuredContent: { status: "not_sent", note: expect.stringMatching(/already used/) } });
    expect(again).not.toHaveBeenCalled();
  });

  it("refuses from the card another coworker's, an expired, a missing or a malformed draft: nothing read, sent or audited", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const refused = async (args: Record<string, unknown>, email?: string) => {
      const fetchMock = vi.fn<typeof fetch>();
      const result = await cardCall(env, APPROVED_TOOL, args, fetchMock, { email });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      return result;
    };
    expect((await refused({ draft_id: draftId }, "admin@summit-roofing.example")).structuredContent).toEqual({ status: "not_sent", note: expect.stringMatching(/no draft with this draft_id was found/) });
    expect((await refused({ draft_id: `pd_${"a".repeat(22)}` })).structuredContent.note).toMatch(/no draft with this draft_id was found/);
    await refused({});
    await refused({ draft_id: "d12345678" });
    await refused({ draft_id: draftId, body: "another text" });
    env.AUDIT_DB.drafts.rows.get(draftId)!.expires_at = new Date(Date.now() - 1_000).toISOString();
    expect((await refused({ draft_id: draftId })).structuredContent).toEqual({ status: "not_sent", note: expect.stringMatching(/this draft expired at/) });
    expect(env.AUDIT_DB.rows.size).toBe(0);
  });

  it("tells the card apart a rejected send (not sent), an unknown outcome (unconfirmed) and a repeat, and never retries", async () => {
    const unknown = ["unconfirmed", "unconfirmed"] as const;
    for (const [answer, status, outcome] of [
      [json({ code: "bad_request" }, 400), "not_sent", "failed"],
      [json({ code: "internal_server_error" }, 503), ...unknown],
      [json({}, 408), ...unknown],
      [json({ code: "rate_limit" }, 429), ...unknown],
      [new Response("x".repeat(6_000_000), { status: 502 }), ...unknown],
    ] as const) {
      const env = await handlerEnv();
      const draftId = (await previewed(env)).structuredContent.draft_id as string;
      const fetchMock = sendFetch(answer);
      const result = await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock);
      expect(result).toMatchObject({ isError: true, structuredContent: { status } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect([...env.AUDIT_DB.rows.values()]).toEqual([expect.objectContaining({ outcome })]);
    }
    const env = await handlerEnv();
    await seedSend(env, "ok", 5);
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const fetchMock = vi.fn<typeof fetch>();
    const blocked = await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock);
    expect(blocked.structuredContent).toMatchObject({ status: "blocked_already_sent", next_step: expect.stringMatching(/already sent or attempted/) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says nothing was sent when the token store fails before the send, and the draft stays usable", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const get = vi.spyOn(env.OAUTH_KV!, "get").mockRejectedValue(new Error("KV unavailable"));
    const fetchMock = vi.fn<typeof fetch>();
    const result = await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock);
    expect(result).toMatchObject({ isError: true, structuredContent: { status: "not_sent", note: expect.stringMatching(/^No message was sent: .*opt-out/) } });
    expect(fetchMock).not.toHaveBeenCalled();
    get.mockRestore();
    expect((await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch())).structuredContent.status).toBe("sent_to_podium");
  });

  it("tells the card that an error it does not know leaves the outcome open", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const send = vi.spyOn(PodiumClient.prototype, "sendMessage").mockRejectedValueOnce(new Error("unexpected"));
    const result = await cardCall(env, APPROVED_TOOL, { draft_id: draftId });
    send.mockRestore();
    expect(result).toMatchObject({ isError: true, structuredContent: { status: "unconfirmed" } });
  });

  it("shows on the card every field that the send then uses, and takes a JobNimbus contact as the recipient", async () => {
    const env = await handlerEnv();
    const email = { location_uid: SEND.location_uid, channel_type: "email", to: "ana@example.com", body: "Dear Ana", subject: "Your roof", sender_name: "Robin", contact_name: "Ana Maria", open_in_inbox: true };
    const contact = json({ data: { uid: "pc1", name: "Ana B", channels: [{ type: "email", identifier: email.to }] }, metadata: {} });
    const shown = (await cardCall(env, PREVIEW_TOOL, email, vi.fn<typeof fetch>().mockResolvedValueOnce(contact))).structuredContent;
    expect(shown).toMatchObject({ channel: "email", recipient: { address: email.to }, text: email.body, subject: "Your roof", sender_name: "Robin", contact_name: "Ana Maria", open_in_inbox: true });
    const fetchMock = sendFetch();
    await cardCall(env, APPROVED_TOOL, { draft_id: shown.draft_id }, fetchMock);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toEqual({
      body: shown.text, channel: { type: shown.channel, identifier: shown.recipient.address }, locationUid: shown.location_uid,
      contactName: shown.contact_name, senderName: shown.sender_name, subject: shown.subject, setOpenInbox: shown.open_in_inbox,
    });

    const hosts: string[] = [];
    const both = vi.fn<typeof fetch>(async (url) => {
      hosts.push(new URL(String(url)).hostname);
      return String(url).includes("jobnimbus") ? json({ jnid: "jn1", type: "contact", is_active: true, display_name: "Ana JN", mobile_phone: "5555550100" }) : json({ code: "resource_not_found" }, 404);
    });
    const linked = await cardCall(env, PREVIEW_TOOL, { ...SEND, jobnimbus_contact_id: "jn1" }, both);
    expect(linked.structuredContent).toMatchObject({ status: "draft_not_sent", recipient: { name: "Ana JN", source: "jobnimbus_contact" } });
    expect(hosts).toContain("app.jobnimbus.com");
  });

  it("points to Podium, not only to a new draft, when a draft is no longer found: it may have been sent", async () => {
    const env = await handlerEnv();
    const result = await cardCall(env, APPROVED_TOOL, { draft_id: `pd_${"a".repeat(22)}` });
    expect(result.structuredContent.note).toMatch(/If it may have been sent before, check the conversation in Podium/);
  });

  it("sends once when the card's button reaches the server twice at the same time", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => init?.method === "POST" ? json({ data: { uid: "msg-1" }, metadata: {} }) : json({ code: "resource_not_found" }, 404));
    const results = await Promise.all([1, 2].map(() => cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock)));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(results.map((result) => result.structuredContent.status).sort()).toEqual(["not_sent", "sent_to_podium"]);
  });

  // ---------- what the server remembers of a card ----------

  const stateOf = async (env: McpHandlerEnv, draftId: string, email?: string) => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await cardCall(env, STATUS_TOOL, { draft_id: draftId }, fetchMock, { email });
    expect(fetchMock).not.toHaveBeenCalled();
    return result;
  };
  const cancelDraft = async (env: McpHandlerEnv, draftId: string, email?: string) => {
    const fetchMock = vi.fn<typeof fetch>();
    const result = await cardCall(env, CANCEL_TOOL, { draft_id: draftId }, fetchMock, { email });
    expect(fetchMock).not.toHaveBeenCalled();
    return result;
  };
  const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

  it("lists the card's status and cancel tools for the card only, with only draft_id", async () => {
    const env = await handlerEnv();
    const listed = ((await (await handleMcpRequest(rpc("tools/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { tools: Record<string, any>[] } }).result.tools;
    for (const [name, readOnlyHint] of [[STATUS_TOOL, true], [CANCEL_TOOL, false]] as const) {
      const tool = listed.find((entry) => entry.name === name)!;
      expect(tool._meta.ui).toEqual({ visibility: ["app"] });
      expect(tool.inputSchema).toMatchObject({ required: ["draft_id"], additionalProperties: false });
      expect(Object.keys(tool.inputSchema.properties)).toEqual(["draft_id"]);
      expect(tool.annotations).toEqual({ readOnlyHint, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(await names(await handleMcpRequest(rpc("tools/list"), env, "reader@summit-roofing.example", vi.fn()))).not.toContain(name);
      expect((await cardCall(env, name, { draft_id: "d12345678" })).isError).toBe(true);
    }
  });

  it("names the audit row of a send after its draft, from the card and from text, and keeps random ids for other writes", async () => {
    for (const viaCard of [true, false]) {
      const env = await handlerEnv();
      const draftId = (await previewed(env, SEND, viaCard ? {} : { capabilities: {} })).structuredContent.draft_id as string;
      const sent = viaCard
        ? await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch())
        : await cardCall(env, "podium_send_message", { confirm: true, draft_id: draftId }, sendFetch(), { capabilities: {} });
      expect(sent.isError).toBeFalsy();
      if (viaCard) expect(sent.structuredContent.at).toMatch(ISO);
      expect([...env.AUDIT_DB.rows.keys()]).toEqual([draftId]);
    }
    const env = await handlerEnv();
    await cardCall(env, "podium_create_conversation_note", { conversation_uid: SEND.location_uid, body: "x" }, vi.fn<typeof fetch>(async () => json({ data: {}, metadata: {} })));
    expect([...env.AUDIT_DB.rows.keys()]).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  });

  it.each([
    ["sent", () => json({ data: { uid: "msg-1" }, metadata: {} })],
    ["unknown", () => json({ code: "internal_server_error" }, 503)],
    ["rejected", () => json({ code: "bad_request" }, 400)],
  ])("answers %s after a send, also once the draft row is deleted", async (state, answer) => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    expect((await stateOf(env, draftId)).structuredContent).toEqual({ state: "waiting", at: null });
    await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch(answer()));
    expect((await stateOf(env, draftId)).structuredContent).toEqual({ state, at: expect.stringMatching(ISO) });
    env.AUDIT_DB.drafts.rows.delete(draftId);
    expect((await stateOf(env, draftId)).structuredContent.state).toBe(state);
  });

  it("answers sending for a pending row younger than a minute and unknown for an older one; expired and deleted drafts with no row are expired; a used one is unknown", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const pending = (secondsAgo: number) => env.AUDIT_DB.rows.set(draftId, { started_at: new Date(Date.now() - secondsAgo * 1000).toISOString(), email: "ops@summit-roofing.example", action: "podium_send_message", target_id: "t", outcome: "pending", detail: null });
    pending(50);
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("sending");
    pending(61);
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("unknown");
    env.AUDIT_DB.rows.clear();
    const row = env.AUDIT_DB.drafts.rows.get(draftId)!;
    row.used_at = new Date().toISOString();
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("unknown");
    row.used_at = null;
    row.expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await stateOf(env, draftId)).structuredContent).toEqual({ state: "expired", at: row.expires_at });
    env.AUDIT_DB.drafts.rows.delete(draftId);
    expect((await stateOf(env, draftId)).structuredContent).toEqual({ state: "expired", at: null });
  });

  it("reads the audit row again when the draft was used between the two reads", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const prepare = env.AUDIT_DB.drafts.prepare.bind(env.AUDIT_DB.drafts);
    // The whole send happens after the audit read and before the draft read.
    vi.spyOn(env.AUDIT_DB.drafts, "prepare").mockImplementation((query) => {
      env.AUDIT_DB.drafts.rows.get(draftId)!.used_at = new Date().toISOString();
      env.AUDIT_DB.rows.set(draftId, { started_at: new Date().toISOString(), finished_at: new Date().toISOString(), email: "ops@summit-roofing.example", action: "podium_send_message", target_id: "t", outcome: "ok", detail: null });
      return prepare(query);
    });
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("sent");
  });

  it("does not answer expired when the draft was sent and its row deleted between the two reads", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const prepare = env.AUDIT_DB.drafts.prepare.bind(env.AUDIT_DB.drafts);
    vi.spyOn(env.AUDIT_DB.drafts, "prepare").mockImplementation((query) => {
      env.AUDIT_DB.drafts.rows.delete(draftId);
      env.AUDIT_DB.rows.set(draftId, { started_at: new Date().toISOString(), finished_at: new Date().toISOString(), email: "ops@summit-roofing.example", action: "podium_send_message", target_id: "t", outcome: "ok", detail: null });
      return prepare(query);
    });
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("sent");
  });

  it("answers cancelled when the cancel's audit row cannot be written: the draft is used up, so it cannot be sent", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    env.AUDIT_DB.failInsert = true;
    expect((await cancelDraft(env, draftId)).structuredContent).toMatchObject({
      state: "cancelled", history_recorded: false, next_step: expect.stringMatching(/Check the conversation/),
    });
    env.AUDIT_DB.failInsert = false;
    expect(env.AUDIT_DB.rows.size).toBe(0);
    const send = vi.fn<typeof fetch>();
    expect((await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, send)).structuredContent.status).toBe("not_sent");
    expect(send).not.toHaveBeenCalled();
    // With no row to name the cancel, the server does not guess.
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("unknown");
  });

  it("answers an error, never a state, for another coworker's draft, sent or not, and when a read fails", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const refused = async (email?: string) => {
      const result = await stateOf(env, draftId, email);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0]!.text).toBe("The state of this message draft could not be read. Check the conversation in Podium.");
    };
    await refused("admin@summit-roofing.example");
    expect((await cancelDraft(env, draftId, "admin@summit-roofing.example")).isError).toBe(true);
    expect(env.AUDIT_DB.drafts.rows.get(draftId)!.used_at).toBeNull();
    env.AUDIT_DB.drafts.failOn = "SELECT";
    await refused();
    env.AUDIT_DB.drafts.failOn = undefined;
    env.AUDIT_DB.failLookup = true;
    await refused();
    env.AUDIT_DB.failLookup = false;
    await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch());
    await refused("admin@summit-roofing.example");
    env.AUDIT_DB.drafts.rows.delete(draftId);
    await refused("admin@summit-roofing.example");
    // A row that is not a message draft's is not a state either.
    env.AUDIT_DB.rows.get(draftId)!.action = "podium_create_contact";
    await refused();
  });

  it("cancels: the draft cannot be sent any more, Podium is not contacted, one finished row is written and the same text is not blocked", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    expect((await cancelDraft(env, draftId)).structuredContent).toEqual({ state: "cancelled", at: expect.stringMatching(ISO) });
    expect([...env.AUDIT_DB.rows.entries()]).toEqual([[draftId, expect.objectContaining({ action: CANCEL_TOOL, outcome: "ok", email: "ops@summit-roofing.example", target_id: null, finished_at: expect.stringMatching(ISO) })]]);
    // The cancel row (a draft event) carries the trace id of the card's cancel call.
    const cancelUsage = env.AUDIT_DB.usage.filter((row) => row[1] === CANCEL_TOOL);
    expect(cancelUsage).toHaveLength(1);
    expect(env.AUDIT_DB.rows.get(draftId)!.trace_id).toBe(cancelUsage[0]![6]);
    expect(cancelUsage[0]![6]).toMatch(/^[0-9a-f-]{36}$/);
    expect(env.AUDIT_DB.drafts.rows.get(draftId)).toMatchObject({ payload: "", used_at: expect.stringMatching(ISO) });
    const send = vi.fn<typeof fetch>();
    expect((await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, send)).structuredContent.status).toBe("not_sent");
    expect(send).not.toHaveBeenCalled();
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("cancelled");
    expect((await cancelDraft(env, draftId)).structuredContent.state).toBe("cancelled");
    env.AUDIT_DB.drafts.rows.delete(draftId);
    expect((await stateOf(env, draftId)).structuredContent.state).toBe("cancelled");
    const again = (await previewed(env)).structuredContent.draft_id as string;
    expect((await cardCall(env, APPROVED_TOOL, { draft_id: again }, sendFetch())).structuredContent.status).toBe("sent_to_podium");
  });

  it("cannot cancel a sent draft, and answers that it was sent; an expired one answers expired; a store that fails is an error", async () => {
    const env = await handlerEnv();
    const sent = (await previewed(env)).structuredContent.draft_id as string;
    await cardCall(env, APPROVED_TOOL, { draft_id: sent }, sendFetch());
    expect((await cancelDraft(env, sent)).structuredContent.state).toBe("sent");
    expect(env.AUDIT_DB.rows.get(sent)).toMatchObject({ action: "podium_send_message", outcome: "ok" });
    const old = (await previewed(env, { ...SEND, body: "another" })).structuredContent.draft_id as string;
    env.AUDIT_DB.drafts.rows.get(old)!.expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await cancelDraft(env, old)).structuredContent.state).toBe("expired");
    const kept = (await previewed(env, { ...SEND, body: "a third" })).structuredContent.draft_id as string;
    env.AUDIT_DB.drafts.failOn = "UPDATE";
    expect((await cancelDraft(env, kept)).isError).toBe(true);
    env.AUDIT_DB.drafts.failOn = undefined;
    expect((await stateOf(env, kept)).structuredContent.state).toBe("waiting");
  });

  it("lets only one of a send and a cancel at the same time win", async () => {
    for (const order of [[APPROVED_TOOL, CANCEL_TOOL], [CANCEL_TOOL, APPROVED_TOOL]]) {
      const env = await handlerEnv();
      const draftId = (await previewed(env)).structuredContent.draft_id as string;
      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => init?.method === "POST" ? json({ data: { uid: "msg-1" }, metadata: {} }) : json({ code: "resource_not_found" }, 404));
      const results = await Promise.all(order.map((name) => cardCall(env, name, { draft_id: draftId }, fetchMock)));
      const sent = results[order.indexOf(APPROVED_TOOL)]!.structuredContent.status === "sent_to_podium";
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(sent ? 1 : 0);
      expect(env.AUDIT_DB.rows.size).toBe(1);
      expect((await stateOf(env, draftId)).structuredContent.state).toBe(sent ? "sent" : "cancelled");
      const cancel = results[order.indexOf(CANCEL_TOOL)]!.structuredContent.state;
      if (sent) expect(["sending", "sent", "unknown"]).toContain(cancel);
      else expect(cancel).toBe("cancelled");
    }
  });

  // ---------- an app without cards (voice) reads the text first ----------

  it("tells the model, in both tools, to say the recipient and the text and wait for a later yes; a confirm right after the draft is still accepted", async () => {
    for (const name of ["podium_send_message", PREVIEW_TOOL]) {
      const env = await handlerEnv();
      const draft = resultOf(await cardCall(env, name, SEND, vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact()), { capabilities: {} }));
      const step = String(draft.next_step);
      const order = ["Nothing was sent.", "Tell the user the recipient and this exact text (aloud in voice)", "ask whether to send it", "confirm=true", "only once the user says yes to that text in a later message", "the request that asked for the text is not that yes, even when it says \"send\" or dictates every word"].map((text) => step.indexOf(text));
      expect(order.every((index) => index >= 0), step).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      const sent = await cardCall(env, "podium_send_message", { confirm: true, draft_id: draft.draft_id }, sendFetch(), { capabilities: {} });
      expect(resultOf(sent).status).toBe("sent_to_podium");
    }
  });

  it("turns the text path off where the app shows cards: no draft, no confirm, nothing read, and the draft stays for the card", async () => {
    const env = await handlerEnv();
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    for (const args of [SEND, { confirm: true, draft_id: draftId }, { ...SEND, confirm: true, draft_id: draftId }]) {
      const fetchMock = vi.fn<typeof fetch>();
      const result = await cardCall(env, "podium_send_message", args, fetchMock);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(/^Nothing was saved or sent\. This app shows confirm cards, so a message to a customer goes out from the card that podium_preview_message shows, when the user presses Send; it takes the same fields as a draft here\. If podium_preview_message is not in the tool list, this connector needs a refresh in the app's settings\.$/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
    expect(env.AUDIT_DB.drafts.rows.size).toBe(1);
    expect(env.AUDIT_DB.rows.size).toBe(0);
    expect((await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch())).structuredContent.status).toBe("sent_to_podium");
  });

  it.each([
    ["a 2025-era request (no capabilities)", null],
    ["no extension declared", {}],
    ["the extension without its types", { extensions: { [UI]: {} } }],
    ["the extension without HTML", { extensions: { [UI]: { mimeTypes: ["text/plain"] } } }],
  ])("keeps draft and confirm in text, and the preview gives the whole draft, with %s", async (_label, capabilities) => {
    const env = await handlerEnv();
    const draft = resultOf(await cardCall(env, "podium_send_message", SEND, vi.fn<typeof fetch>().mockResolvedValueOnce(podiumContact()), { capabilities }));
    expect(draft).toMatchObject({ status: "draft_not_sent", next_step: expect.stringContaining("confirm=true with this draft_id") });
    expect(resultOf(await cardCall(env, "podium_send_message", { confirm: true, draft_id: draft.draft_id }, sendFetch(), { capabilities })).status).toBe("sent_to_podium");

    const other = { ...SEND, body: "private text, second" };
    const preview = await previewed(env, other, { capabilities });
    const shown = resultOf(preview);
    expect(shown).toEqual(preview.structuredContent);
    expect(shown).toMatchObject({ status: "draft_not_sent", text: other.body, next_step: expect.stringMatching(/podium_send_message with confirm=true and this draft_id comes only once the user says yes/) });
    expect(resultOf(await cardCall(env, "podium_send_message", { confirm: true, draft_id: shown.draft_id }, sendFetch(), { capabilities })).status).toBe("sent_to_podium");
  });

  // First 32 hex characters of SHA-256 of the exact address, computed apart from the code (`printf %s <url> | shasum -a 256`).
  it.each([["https://mcp.example/mcp", "b1b747a21dbf8cf489c9454f642df5eb"], ["https://mcp.example/mcp/", "b2651b55c942bcdb1b9eedc0ba06b939"]])("serves the card with Claude's domain for %s and no external origins, only with Podium", async (url, hash) => {
    const env = await handlerEnv();
    const uri = "ui://roofing-ops/podium-send-card.html";
    const read = (await (await handleMcpRequest(modernRpc("resources/read", { uri }, CARDS, `${url}?ignored=1`), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { contents: Record<string, any>[] } };
    expect(read.result.contents[0]).toMatchObject({ mimeType: "text/html;profile=mcp-app", text: SEND_CARD_HTML });
    expect(read.result.contents[0]!._meta.ui).toEqual({ domain: `${hash}.claudemcpcontent.com`, csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true });
    const listed = (await (await handleMcpRequest(rpc("resources/list"), env, "ops@summit-roofing.example", vi.fn())).json()) as { result: { resources: { uri: string }[] } };
    expect(listed.result.resources.map((resource) => resource.uri)).toEqual([uri]);
    for (const [settings, email] of [[env, "reader@summit-roofing.example"], [await handlerEnv({ PODIUM_CLIENT_ID: undefined }), "ops@summit-roofing.example"]] as const) {
      const refused = (await (await handleMcpRequest(rpc("resources/read", { uri }), settings, email, vi.fn())).json()) as { error?: { code: number } };
      expect(refused.error?.code).toBe(-32601);
    }
  });

  // ---------- per-person limits on Podium texts and writes ----------

  /** A rate limit binding that refuses every call while `full`; `keys` keeps each key it was asked about. */
  const limitStub = () => {
    const stub = { full: true, keys: [] as string[], async limit({ key }: { key: string }) { stub.keys.push(key); return { success: !stub.full }; } };
    return stub;
  };

  it("refuses a confirmed text over the per-person text limit before any request; its draft stays valid and sends once the limit allows", async () => {
    const text = limitStub();
    const env = await handlerEnv({ TEXT_LIMITER: text });
    // The draft is a read, not a text.
    const draftId = await draftIdThrough(env, SEND, "OPS@summit-roofing.example");
    expect(draftId).toMatch(STORED_DRAFT_ID_PATTERN);
    expect(text.keys).toEqual([]);
    const fetchMock = vi.fn<typeof fetch>();
    const refused = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_send_message", arguments: { confirm: true, draft_id: draftId } }), env, "OPS@summit-roofing.example", fetchMock));
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("at most 5 Podium texts or emails to customers per minute");
    expect(refused.content[0]!.text).toContain("nothing was sent or changed");
    expect(refused.content[0]!.text).toContain("The draft was not used");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text.keys).toEqual(["ops@summit-roofing.example"]);
    expect(env.AUDIT_DB.drafts.rows.get(draftId)).toMatchObject({ used_at: null });
    // One rate_limited row, with the trace id of the refused call's usage row (trace_id is its seventh value).
    const rows = [...env.AUDIT_DB.rows.values()];
    expect(rows).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "rate_limited", outcome: "failed", detail: "text", target_id: null })]);
    expect(rows[0]!.trace_id).toBe(env.AUDIT_DB.usage.at(-1)![6]);
    expect(env.AUDIT_DB.usage.at(-1)![5]).toBe("error");

    text.full = false;
    const { result, fetchMock: sendMock } = await confirmThrough(env, draftId);
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("sent_to_podium");
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("answers the card's Send over the text limit as not sent, sends nothing, and the next press sends the same draft", async () => {
    const text = limitStub();
    const env = await handlerEnv({ TEXT_LIMITER: text });
    const draftId = (await previewed(env)).structuredContent.draft_id as string;
    const fetchMock = vi.fn<typeof fetch>();
    const refused = await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, fetchMock);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({ status: "not_sent", note: expect.stringMatching(/^Per-person limit reached: at most 5 Podium texts/) });
    expect(fetchMock).not.toHaveBeenCalled();
    // The card's status question is a read: the draft is still waiting.
    const state = await cardCall(env, "podium_message_draft_status", { draft_id: draftId });
    expect(state.structuredContent).toMatchObject({ state: "waiting" });
    text.full = false;
    const sent = await cardCall(env, APPROVED_TOOL, { draft_id: draftId }, sendFetch());
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toMatchObject({ status: "sent_to_podium" });
  });

  it("refuses a podium_update_contact confirm over the write limit before any request; the draft stays valid", async () => {
    const write = limitStub();
    const env = await handlerEnv({ WRITE_LIMITER: write });
    const drafted = JSON.parse((await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: UPDATE }), env, "ops@summit-roofing.example", vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact())))).content[0]!.text) as { draft_id: string };
    expect(write.keys).toEqual([]);
    const fetchMock = vi.fn<typeof fetch>();
    const refused = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: { confirm: true, draft_id: drafted.draft_id } }), env, "ops@summit-roofing.example", fetchMock));
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("at most 20 writes to JobNimbus or Podium per minute");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env.AUDIT_DB.drafts.rows.get(drafted.draft_id)).toMatchObject({ used_at: null });
    write.full = false;
    const applyFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(updateContact()).mockResolvedValueOnce(json({ data: {}, metadata: {} }, 202));
    const applied = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_update_contact", arguments: { confirm: true, draft_id: drafted.draft_id } }), env, "ops@summit-roofing.example", applyFetch));
    expect(JSON.parse(applied.content[0]!.text)).toMatchObject({ status: "accepted" });
  });

  it("reads the stored Podium token once per MCP request", async () => {
    const env = await handlerEnv();
    const get = vi.spyOn(env.OAUTH_KV as MemoryKv, "get");
    const conversation = "22222222-2222-4222-8222-222222222222";
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/v4/conversations/${conversation}`) return json({ data: { uid: conversation }, metadata: {} });
      return json({ data: [{ uid: "m1", body: "hi" }], metadata: {} });
    });
    const reads = () => get.mock.calls.filter(([key]) => key === PODIUM_CONNECTION_KEY).length;
    const first = await callText(await handleMcpRequest(rpc("tools/call", { name: "podium_get_conversation", arguments: { uid: conversation } }), env, "ops@summit-roofing.example", fetchMock));
    expect(first.isError).toBeFalsy();
    // The conversation, its messages and its Podium contact (lead_signals; no JNID here, so no JobNimbus read).
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reads()).toBe(1);
    // The next MCP request builds a new client and reads the store again.
    await handleMcpRequest(rpc("tools/call", { name: "podium_get_conversation", arguments: { uid: conversation } }), env, "ops@summit-roofing.example", fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(reads()).toBe(2);
  });
});

describe("recent write lookup (audit log)", () => {
  const storeReturning = (row: unknown, seen: unknown[][] = []): AuditStore => ({
    prepare: () => ({ bind: (...values: unknown[]) => { seen.push(values); return { run: async () => ({}), first: async () => row }; } }),
  });
  const now = () => new Date("2026-12-07T15:00:00.000Z");

  it("binds the action, the target and the start of the window, and returns the row", async () => {
    const seen: unknown[][] = [];
    const lookup = recentWriteLookup(storeReturning({ started_at: "2026-12-07T14:50:00.000Z", outcome: "unconfirmed" }, seen), now);
    expect(await lookup("podium_send_message", "loc:***0100:d12345678", 15 * 60_000)).toEqual({ started_at: "2026-12-07T14:50:00.000Z", outcome: "unconfirmed" });
    await lookup("podium_send_message", "loc:***0100:d12345678", 15 * 60_000, "loc:***0100:d87654321");
    expect(seen).toEqual([
      ["podium_send_message", "loc:***0100:d12345678", "loc:***0100:d12345678", "2026-12-07T14:45:00.000Z"],
      ["podium_send_message", "loc:***0100:d12345678", "loc:***0100:d87654321", "2026-12-07T14:45:00.000Z"],
    ]);
    expect(await recentWriteLookup(storeReturning(null), now)("podium_send_message", "t", 1)).toBeNull();
  });

  it.each([
    { started_at: 5, outcome: "ok" },
    { started_at: "not a date", outcome: "ok" },
    { started_at: "2026-12-07T14:50:00.000Z", outcome: "failed" },
    { started_at: "2026-12-07T14:50:00.000Z" },
  ])("fails closed on an unexpected row %j", async (row) => {
    await expect(recentWriteLookup(storeReturning(row), now)("podium_send_message", "t", 60_000)).rejects.toThrow();
  });
});
