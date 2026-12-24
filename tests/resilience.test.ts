import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { GET_RETRY_PAUSE_MS, JobNimbusClient, type RetryOptions } from "../src/jobnimbus/client.js";
import { safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { JobIndexCache, JOB_INDEX_MAX_ACCOUNTS, JOB_INDEX_TTL_MS, searchJobs, sharedJobIndex, sharedJobIndexCount } from "../src/jobnimbus/search-jobs.js";
import { countUpstreamRequest, REQUEST_WARNING_THRESHOLD, requestCountWarning, upstreamRequestCount, withRequestCounter, withRequestWarning } from "../src/request-count.js";
import { createServer } from "../src/server.js";

// Invented data only.
const config = loadConfig({ JOBNIMBUS_API_KEY: "resilience-test-key", OPS_MCP_PROFILE: "ops" });
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const job = { jnid: "job-1", number: "100", name: "Test Job", is_active: true };
const abortError = () => new DOMException("aborted", "AbortError");

/** A client with a fake clock and an instant, recorded pause. */
function testClient(fetchMock: typeof fetch, overrides: Partial<RetryOptions> = {}, settings = config) {
  const clock = { now: 0 };
  const sleep = vi.fn(async (ms: number) => { clock.now += ms; });
  const client = new JobNimbusClient(settings, fetchMock, { sleep, now: () => clock.now, ...overrides });
  return { client, sleep, clock };
}

type Failure = "network" | "timeout" | 429 | 500 | 502 | 503;
function fail(kind: Failure): Promise<Response> {
  if (kind === "network") return Promise.reject(new Error("private transport details"));
  if (kind === "timeout") return Promise.reject(abortError());
  return Promise.resolve(new Response("private body", { status: kind }));
}
const FAILURES: Failure[] = ["network", "timeout", 429, 500, 502, 503];

describe("writes are never retried", () => {
  it.each(FAILURES)("sends a POST exactly once on %s and marks it unconfirmed", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => fail(kind));
    const { client, sleep } = testClient(fetchMock);
    await expect(client.createNote({ note: "Test note", primaryId: "job-1" })).rejects.toMatchObject({ writeOutcomeUnknown: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![1]?.method).toBe("POST");
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(FAILURES)("sends a PUT exactly once on %s (after its read preflight)", async (kind) => {
    const note = { jnid: "note-1", record_type_name: "Note", is_active: true, is_editable: true, note: "Before" };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply(note))
      .mockImplementation(() => fail(kind));
    const { client, sleep } = testClient(fetchMock);
    await expect(client.updateNote({ jnid: "note-1", note: "After" })).rejects.toMatchObject({ writeOutcomeUnknown: true });
    const methods = fetchMock.mock.calls.map(([, init]) => init?.method);
    expect(methods).toEqual(["GET", "PUT"]);
    expect(sleep).not.toHaveBeenCalled();
  });
});

/** Records audit rows in memory (action, target, outcome, detail). */
class MemoryAudit implements AuditStore {
  rows: Record<string, unknown>[] = [];
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1], detail: values[2] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

const auditedClient = (fetchMock: typeof fetch, audit: AuditStore) =>
  new AuditingJobNimbusClient(config, fetchMock, audit, "ops@summit-roofing.example", () => new Date(0));
const NOTE = { jnid: "note-1", record_type_name: "Note", is_active: true, is_editable: true, note: "Before" };
/** One POST (create note) and one PUT (deactivate task), each answered by `answer`. */
const WRITES = [
  ["POST", (client: JobNimbusClient) => client.createNote({ note: "Test note", primaryId: "job-1" })],
  ["PUT", (client: JobNimbusClient) => client.deactivateTask("task-1")],
] as const;

describe("a write JobNimbus rejects is definite", () => {
  const REJECTIONS = [400, 401, 403, 404, 409, 422];
  it.each(REJECTIONS.flatMap((status) => WRITES.map(([method, write]) => [status, method, write] as const)))("HTTP %i on a %s: sent once, nothing changed, audit failed", async (status, method, write) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reply({ errors: { record_type_name: ["is invalid"] } }, status));
    const audit = new MemoryAudit();
    const error = await write(auditedClient(fetchMock, audit)).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![1]?.method).toBe(method);
    expect(error).toMatchObject({ status, writeOutcomeUnknown: false, writeRejected: true });
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("nothing was changed");
    expect(message).toContain("Correct the request before trying again");
    expect(message).toContain("The error mentions record_type_name");
    expect(message).not.toMatch(/unconfirmed|before any retry/);
    if (status === 401) expect(message).toContain("rejected the credential (401)");
    if (status === 403) expect(message).toContain("denied this operation (403)");
    expect(audit.rows).toEqual([expect.objectContaining({ outcome: "failed", detail: message })]);
  });

  type Unknown = Failure | 408 | 302 | "invalid_json";
  const UNKNOWN: Unknown[] = [...FAILURES, 408, 302, "invalid_json"];
  it.each(UNKNOWN.flatMap((kind) => WRITES.map(([method, write]) => [kind, method, write] as const)))("%s on a %s stays unconfirmed, audit unconfirmed", async (kind, method, write) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      if (kind === 408 || kind === 302) return Promise.resolve(new Response("private body", { status: kind }));
      if (kind === "invalid_json") return Promise.resolve(new Response("not json", { status: 200 }));
      return fail(kind);
    });
    const audit = new MemoryAudit();
    const error = await write(auditedClient(fetchMock, audit)).catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![1]?.method).toBe(method);
    expect(error).toMatchObject({ writeOutcomeUnknown: true, writeRejected: false });
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("Write outcome is unconfirmed");
    expect(message).not.toContain("nothing was changed");
    expect(audit.rows).toEqual([expect.objectContaining({ outcome: "unconfirmed" })]);
  });

  it("a rejected note PUT reports the rejection, not a read-back problem", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(NOTE)).mockResolvedValueOnce(reply({ message: "validation failed" }, 422));
    const audit = new MemoryAudit();
    const error = await auditedClient(fetchMock, audit).updateNote({ jnid: "note-1", note: "After" }).catch((e: unknown) => e);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PUT"]);
    expect(safeJobNimbusErrorMessage(error)).toContain("nothing was changed");
    expect(safeJobNimbusErrorMessage(error)).not.toMatch(/read-back|verified|unconfirmed/);
    expect(audit.rows).toEqual([expect.objectContaining({ action: "update_note", outcome: "failed" })]);
  });

  it.each([400, 404, 409, 422])("a GET answered %i is unchanged: not a write rejection", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reply({}, status));
    const { client } = testClient(fetchMock);
    const error = await client.getJob("job-1").catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ status, writeOutcomeUnknown: false, writeRejected: false });
    expect(safeJobNimbusErrorMessage(error)).toBe(`JobNimbus request failed with HTTP ${status}.`);
  });
});

describe("one retry for reads", () => {
  it.each(FAILURES)("retries a GET once after %s and returns the second answer", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => fail(kind))
      .mockResolvedValueOnce(reply(job));
    const { client, sleep } = testClient(fetchMock);
    await expect(client.getJob("job-1")).resolves.toMatchObject({ jnid: "job-1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(String(fetchMock.mock.calls[0]![0]));
    expect(sleep).toHaveBeenCalledExactlyOnceWith(GET_RETRY_PAUSE_MS);
  });

  it.each(FAILURES)("sends a GET at most twice when %s repeats", async (kind) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => fail(kind));
    const { client } = testClient(fetchMock);
    await expect(client.getJob("job-1")).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the status of the last failure", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 500 }));
    const { client } = testClient(fetchMock);
    await expect(client.getJob("job-1")).rejects.toMatchObject({ status: 500, writeOutcomeUnknown: false });
  });

  it.each([400, 401, 403, 404, 405, 302])("does not retry HTTP %i", async (status) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response("", { status }));
    const { client, sleep } = testClient(fetchMock);
    await expect(client.getJob("job-1")).rejects.toMatchObject({ status });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", () => new Response("not json")],
    ["an oversized body", () => new Response("x".repeat(config.maxResponseBytes + 1))],
  ])("does not retry %s", async (_label, response) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => response());
    const { client } = testClient(fetchMock);
    await expect(client.getJob("job-1")).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not retry when the read's time budget is nearly spent", async () => {
    const holder: { clock?: { now: number } } = {};
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      // The first attempt used almost all of the budget (two timeouts).
      holder.clock!.now += config.requestTimeoutMs * 2 - 500;
      return new Response("", { status: 503 });
    });
    const setup = testClient(fetchMock);
    holder.clock = setup.clock;
    await expect(setup.client.getJob("job-1")).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(setup.sleep).not.toHaveBeenCalled();
  });

  it("gives the retry only the time left in the budget", async () => {
    vi.useFakeTimers();
    try {
      const clock = { now: 0 };
      const signals: AbortSignal[] = [];
      const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
        signals.push(init!.signal!);
        if (signals.length === 1) {
          // The first attempt took 12 s of the 20 s budget, then failed with 503.
          clock.now += 12_000;
          return Promise.resolve(new Response("", { status: 503 }));
        }
        return new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(abortError()), { once: true }));
      });
      const client = new JobNimbusClient(config, fetchMock, { now: () => clock.now, sleep: async () => undefined });
      const pending = client.getJob("job-1").catch((error: unknown) => error);
      // 20 s budget - 12 s used - 0.4 s pause = 7.6 s for the retry (less than the 10 s timeout).
      await vi.advanceTimersByTimeAsync(7_599);
      expect(signals).toHaveLength(2);
      expect(signals[1]!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(signals[1]!.aborted).toBe(true);
      expect(await pending).toMatchObject({ name: "AbortError" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits a real pause by default", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(reply(job));
    const started = Date.now();
    await new JobNimbusClient(config, fetchMock).getJob("job-1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(GET_RETRY_PAUSE_MS - 50);
  });
});

describe("active-job index cache", () => {
  const scanResult = (rows: unknown[]) => ({ rows: rows as Record<string, unknown>[], complete: true, duplicates: false, scanned_limit: 3000, stopped: null });

  it("reuses the index within the TTL and reloads after it", async () => {
    let now = 1_000;
    const cache = new JobIndexCache(() => now);
    const load = vi.fn(async () => scanResult([job]));
    expect(await cache.get(load)).toMatchObject({ cached: false, age_ms: 0 });
    now += JOB_INDEX_TTL_MS - 1;
    expect(await cache.get(load)).toMatchObject({ cached: true, age_ms: JOB_INDEX_TTL_MS - 1 });
    expect(load).toHaveBeenCalledOnce();
    now += 1;
    expect(await cache.get(load)).toMatchObject({ cached: false });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("never caches a failed load", async () => {
    const cache = new JobIndexCache(() => 0);
    const load = vi.fn<() => Promise<ReturnType<typeof scanResult>>>()
      .mockRejectedValueOnce(new Error("read failed"))
      .mockResolvedValueOnce(scanResult([job]));
    await expect(cache.get(load)).rejects.toThrow("read failed");
    expect(await cache.get(load)).toMatchObject({ cached: false, index: { rows: [job] } });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares one load between concurrent searches", async () => {
    const cache = new JobIndexCache(() => 0);
    let release: (value: ReturnType<typeof scanResult>) => void = () => undefined;
    const load = vi.fn(() => new Promise<ReturnType<typeof scanResult>>((resolve) => { release = resolve; }));
    const both = Promise.all([cache.get(load), cache.get(load)]);
    release(scanResult([job]));
    const [first, second] = await both;
    expect(load).toHaveBeenCalledOnce();
    expect(first.index).toBe(second.index);
  });

  it("keeps at most a few accounts, dropping the least recently used", () => {
    const first = sharedJobIndex("account-0");
    for (let i = 1; i < JOB_INDEX_MAX_ACCOUNTS; i++) sharedJobIndex(`account-${i}`);
    expect(sharedJobIndex("account-0")).toBe(first); // used again: now the most recent
    sharedJobIndex("account-new");
    expect(sharedJobIndexCount()).toBe(JOB_INDEX_MAX_ACCOUNTS);
    expect(sharedJobIndex("account-0")).toBe(first);
    expect(sharedJobIndex("account-1")).not.toBe(first); // account-1 was dropped and is new again
    expect(sharedJobIndexCount()).toBe(JOB_INDEX_MAX_ACCOUNTS);
  });

  /** Exact search finds nothing; the active-job scan has one page with the job. */
  function partialFetch() {
    return vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const filter = JSON.parse(new URL(String(url)).searchParams.get("filter")!);
      if (filter.must) return reply({ count: 1, results: [{ ...job, name: "12 Granite Point Rd", address_line1: "12 Granite Point Rd" }] });
      return reply({ count: 0, results: [] });
    });
  }
  const isScan = (call: Parameters<typeof fetch>) => "must" in JSON.parse(new URL(String(call[0])).searchParams.get("filter")!);

  it("a second partial search in the same isolate skips the active-job scan", async () => {
    const fetchMock = partialFetch();
    const { client } = testClient(fetchMock);
    const first = await client.searchJobs({ query: "12 Granite Point", field: "address" });
    expect(first).toMatchObject({ match_mode: "partial_words", returned: 1 });
    expect(first.match_note).not.toContain("reused");
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(1);

    const second = await client.searchJobs({ query: "Granite Point Rd", field: "address" });
    expect(second).toMatchObject({ match_mode: "partial_words", returned: 1, results: [{ jnid: "job-1" }] });
    expect(second.match_note).toContain("reused from less than a minute ago");
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(1); // only the exact-phrase GET was sent again
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("a new client of the same account reuses the index; another account does not", async () => {
    const fetchMock = partialFetch();
    await testClient(fetchMock).client.searchJobs({ query: "12 Granite Point", field: "address" });
    await testClient(fetchMock).client.searchJobs({ query: "12 Granite Point", field: "address" });
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(1);
    const other = loadConfig({ JOBNIMBUS_API_KEY: "another-account-key", OPS_MCP_PROFILE: "ops" });
    await testClient(fetchMock, {}, other).client.searchJobs({ query: "12 Granite Point", field: "address" });
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(2);
  });

  it("scans again once the index has expired, and says how old a reused index is", async () => {
    let now = 0;
    const cache = new JobIndexCache(() => now);
    const fetchMock = partialFetch();
    const read = (resource: string, query: URLSearchParams) => fetchMock(`https://app.jobnimbus.com/api1/${resource}?${query}`).then((r) => r.json());
    const scanRead = (path: string) => fetchMock(`https://app.jobnimbus.com/api1/${path}`).then((r) => r.json());
    const run = () => searchJobs({ query: "12 Granite Point", field: "address" }, 100, read, scanRead, cache);
    await run();
    now = 2 * 60_000 + 5_000;
    expect((await run()).match_note).toContain("reused from 2 minutes ago");
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(1);
    now = JOB_INDEX_TTL_MS;
    expect((await run()).match_note).not.toContain("reused");
    expect(fetchMock.mock.calls.filter(isScan)).toHaveLength(2);
  });

  it("does not cache a failed scan", async () => {
    let scans = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const filter = JSON.parse(new URL(String(url)).searchParams.get("filter")!);
      if (!filter.must) return reply({ count: 0, results: [] });
      scans += 1;
      return scans <= 2 ? new Response("", { status: 500 }) : reply({ count: 1, results: [{ ...job, address_line1: "12 Granite Point Rd" }] });
    });
    const { client } = testClient(fetchMock);
    await expect(client.searchJobs({ query: "12 Granite Point", field: "address" })).rejects.toMatchObject({ status: 500 });
    await expect(client.searchJobs({ query: "12 Granite Point", field: "address" })).resolves.toMatchObject({ returned: 1 });
  });
});

describe("upstream request count per call", () => {
  it("warns only above the threshold", () => {
    withRequestCounter(() => {
      for (let i = 0; i < REQUEST_WARNING_THRESHOLD; i++) countUpstreamRequest();
      expect(requestCountWarning()).toBeUndefined();
      expect(withRequestWarning({ warnings: [] })).toEqual({ warnings: [] });
      countUpstreamRequest();
      expect(requestCountWarning()).toContain(`made ${REQUEST_WARNING_THRESHOLD + 1} upstream requests`);
      expect(withRequestWarning({ warnings: ["existing"] }).warnings).toEqual(["existing", expect.stringContaining("upstream requests")]);
      expect(withRequestWarning({ ok: true })).toMatchObject({ ok: true, warnings: [expect.stringContaining("upstream requests")] });
      expect(withRequestWarning({ warnings: "text" })).toMatchObject({ warnings: "text", request_count_warning: expect.any(String) });
    });
  });

  it("does not count outside a call, and concurrent calls never mix", async () => {
    countUpstreamRequest();
    expect(upstreamRequestCount()).toBe(0);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
    const run = (n: number) => withRequestCounter(async () => {
      for (let i = 0; i < n; i++) { countUpstreamRequest(); await tick(); }
      return upstreamRequestCount();
    });
    expect(await Promise.all([run(3), run(45)])).toEqual([3, 45]);
  });

  it("counts every attempt, retries included", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(reply(job));
    const { client } = testClient(fetchMock);
    expect(await withRequestCounter(async () => { await client.getJob("job-1"); return upstreamRequestCount(); })).toBe(2);
  });

  describe("through the MCP server", () => {
    const closeables: Array<{ close(): Promise<void> }> = [];
    afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });

    async function connect(fetchMock: typeof fetch) {
      const { client } = testClient(fetchMock);
      const server = createServer(config, fetchMock, client);
      const mcp = new Client({ name: "resilience-test", version: "1.0.0" });
      closeables.push(mcp, server);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(b), mcp.connect(a)]);
      return mcp;
    }

    /**
     * Exact search finds nothing; the active-job scan returns 30 full pages.
     * Pages listed in `flaky` fail once (HTTP 503) before answering; pages in
     * `broken` always fail.
     */
    function scanFetch(flaky: (page: number) => boolean, broken: (page: number) => boolean = () => false) {
      const failed = new Set<number>();
      return vi.fn<typeof fetch>().mockImplementation(async (url) => {
        const params = new URL(String(url)).searchParams;
        const filter = JSON.parse(params.get("filter")!);
        if (!filter.must) return reply({ count: 0, results: [] });
        const page = Number(params.get("from")) / 100;
        if (broken(page) || (flaky(page) && !failed.has(page))) { failed.add(page); return new Response("", { status: 503 }); }
        const results = Array.from({ length: 100 }, (_, i) => ({ jnid: `job-${page}-${i}`, name: `Other ${page} ${i}`, is_active: true }));
        return reply({ count: 5000, results });
      });
    }
    const call = (mcp: Client) => mcp.callTool({ name: "jobnimbus_search_jobs", arguments: { query: "Granite Point", field: "name" } });
    const text = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0]!.text;

    it("adds no warning at 31 requests", async () => {
      const fetchMock = scanFetch(() => false);
      const result = await call(await connect(fetchMock));
      expect(fetchMock).toHaveBeenCalledTimes(31);
      expect(text(result)).not.toContain("upstream requests");
    });

    it("adds a warning to the result when a call passes 40 requests", async () => {
      const fetchMock = scanFetch(() => true);
      const result = await call(await connect(fetchMock));
      expect(fetchMock).toHaveBeenCalledTimes(61);
      expect(result.isError).toBeFalsy();
      const body = JSON.parse(text(result));
      expect(body.warnings).toEqual([expect.stringContaining("This call made 61 upstream requests")]);
    });

    it("adds the warning to an error after more than 40 requests", async () => {
      // 20 flaky pages (40 requests + the exact search), then page 20 fails twice.
      const fetchMock = scanFetch((page) => page < 20, (page) => page === 20);
      const result = await call(await connect(fetchMock));
      expect(fetchMock).toHaveBeenCalledTimes(43);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("HTTP 503");
      expect(text(result)).toContain("This call made 43 upstream requests");
    });

    it("counts each call separately", async () => {
      const fetchMock = scanFetch(() => false);
      const mcp = await connect(fetchMock);
      await call(mcp);
      // The second call reuses the cached index: one request, no warning.
      const second = await call(mcp);
      expect(fetchMock).toHaveBeenCalledTimes(32);
      expect(text(second)).not.toContain("upstream requests");
    });
  });
});
