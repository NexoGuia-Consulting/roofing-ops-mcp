import { DEMO_API_KEY } from "../../src/config.js";
import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import type { AuditStore } from "../../src/remote/audit.js";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";
import { operations, provider } from "../support/confirmations.js";

let owner: string;
const other = "admin@summit-roofing.example";
const settings = () => ({ ...env, JOBNIMBUS_TIMEOUT_MS: "1000", JOBNIMBUS_API_KEY: DEMO_API_KEY, USER_ROLES: JSON.stringify({ [owner]: "ops", [other]: "admin" }) });
const audit = async () => (await env.AUDIT_DB.prepare("SELECT email, action, outcome FROM audit_log").all()).results;

beforeEach(async () => {
  // Each test has its own real per-person rate bucket.
  owner = `ops-${crypto.randomUUID()}@summit-roofing.example`;
  await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
  await env.AUDIT_DB.prepare("DELETE FROM jobnimbus_confirmations").run();
});

function requests(fetchMock: typeof fetch, op: typeof operations[number] = operations[0], db: AuditStore = env.AUDIT_DB) {
  return async (extra = {}, email = owner) => {
    const request = new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: op.tool, arguments: { ...op.args, ...extra } } }),
    });
    const response = await handleMcpRequest(request, { ...settings(), AUDIT_DB: db }, email, fetchMock);
    const { result } = await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>();
    const text = result.content[0]!.text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
}

it.each(operations)("separate requests share a D1 reservation for $action", async (op) => {
  const p = provider();
  const call = requests(p.fetchMock, op);
  const draft = await call();
  expect(draft.draft_id, JSON.stringify(draft)).toBeTruthy();
  const confirm = () => call({ confirm: true, draft_id: draft.draft_id });
  p.overlap(op.read);
  const results = await Promise.all([confirm(), confirm()]);
  expect(p.arrivals()).toBe(2);
  expect(p.writes).toEqual([op.write]);
  expect(results.filter((r) => r.status === (op.action.startsWith("create") ? "created" : "updated"))).toHaveLength(1);
  expect(results.filter((r) => r.error?.includes("already used"))).toHaveLength(1);
  await confirm();
  expect(p.writes).toEqual([op.write]);
  expect(await audit()).toEqual([{ email: owner, action: op.action, outcome: "ok" }]);
});

it("binds the reservation to the authenticated owner and the exact change", async () => {
  const p = provider();
  const call = requests(p.fetchMock);
  const draft = await call();
  const confirm = { confirm: true, draft_id: draft.draft_id };
  const row = await env.AUDIT_DB.prepare("SELECT * FROM jobnimbus_confirmations").first();
  expect(row).toEqual({ email: owner, draft_key: expect.stringMatching(/^[a-f0-9]{64}$/), expires_at: expect.any(Number) });
  expect((await call(confirm, other)).error).toMatch(/invalid/);
  const changed = await call({ ...confirm, first_name: "Mira" });
  expect(changed.status).toBe("blocked_changed_since_draft");
  // The fingerprint alone cannot authorize a change, even with a valid nonce from another preview.
  const spliced = changed.draft_id.slice(0, 9) + draft.draft_id.slice(9);
  expect((await call({ ...confirm, first_name: "Mira", draft_id: spliced })).error).toMatch(/invalid/);
  expect(p.writes).toEqual([]);
  expect(await audit()).toEqual([]);
  expect((await call(confirm, owner.toUpperCase())).status).toBe("created");
  expect(p.writes).toEqual([operations[0].write]);
});

it("checks expiry on reservation without waiting for cleanup", async () => {
  const p = provider();
  const call = requests(p.fetchMock);
  const { draft_id } = await call();
  await env.AUDIT_DB.prepare("UPDATE jobnimbus_confirmations SET expires_at = ?").bind(Date.now()).run();
  expect((await call({ confirm: true, draft_id })).error).toMatch(/expired/);
  expect(p.writes).toEqual([]);
  expect(await audit()).toEqual([]);
  const next = await call();
  expect(next.draft_id).not.toBe(draft_id);
  expect(await env.AUDIT_DB.prepare("SELECT count(*) AS n FROM jobnimbus_confirmations").first()).toEqual({ n: 1 });
  expect((await call({ confirm: true, draft_id: next.draft_id })).status).toBe("created");
  expect(p.writes).toEqual([operations[0].write]);
  expect(await audit()).toEqual([{ email: owner, action: "create_contact", outcome: "ok" }]);
});

it("rejects a draft that expires after binding but before D1 executes the reservation", async () => {
  const p = provider();
  const db = env.AUDIT_DB;
  const { draft_id } = await requests(p.fetchMock)();
  let remainingAtBind = 0;
  let remainingAtRun = 0;
  const delayed: AuditStore = {
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!sql.trimStart().startsWith("DELETE FROM jobnimbus_confirmations")) return statement;
      return {
        bind(...values) {
          const bound = statement.bind(...values);
          return {
            first: () => bound.first(),
            async run() {
              // Shorten the still-valid fixture only after binding. Release the real
              // statement only once D1 itself observes the deadline has passed.
              const clock = "CAST(strftime('%s', 'now') || substr(strftime('%f', 'now'), 4, 3) AS INTEGER)";
              const remaining = async () => (await db.prepare(
                `SELECT expires_at - ${clock} AS ms FROM jobnimbus_confirmations`,
              ).first<number>("ms"))!;
              remainingAtBind = await remaining();
              await db.prepare(`UPDATE jobnimbus_confirmations SET expires_at = ${clock} + 100`).run();
              while ((remainingAtRun = await remaining()) >= 0) {
                await new Promise((resolve) => setTimeout(resolve, remainingAtRun + 1));
              }
              return bound.run();
            },
          };
        },
      };
    },
  };
  const result = await requests(p.fetchMock, operations[0], delayed)({ confirm: true, draft_id });
  expect(remainingAtBind).toBeGreaterThan(0);
  expect(remainingAtRun).toBeLessThan(0);
  expect({ writes: p.writes, audit: await audit(), status: result.status }).toEqual({
    writes: [], audit: [], status: undefined,
  });
  expect(result.error).toMatch(/expired/);
});

it.each([0, 1])("checks the D1 millisecond boundary with %i ms left", async (ms) => {
  const p = provider();
  const db = env.AUDIT_DB;
  const { draft_id } = await requests(p.fetchMock)();
  // Pin only SQLite's time argument to test equality without racing the clock.
  const instant = "2026-01-01T00:00:00.999Z";
  await db.prepare("UPDATE jobnimbus_confirmations SET expires_at = ?").bind(Date.parse(instant) + ms).run();
  const fixed: AuditStore = {
    prepare: (sql) => db.prepare(sql.replaceAll("'now'", `'${instant}'`)),
  };
  const result = await requests(p.fetchMock, operations[0], fixed)({ confirm: true, draft_id });
  if (ms === 0) {
    expect(result.error).toMatch(/expired/);
    expect(p.writes).toEqual([]);
    expect(await audit()).toEqual([]);
  } else {
    expect(result.status).toBe("created");
    expect(p.writes).toEqual([operations[0].write]);
    expect(await audit()).toEqual([{ email: owner, action: "create_contact", outcome: "ok" }]);
  }
});

it("rejects replay on unchanged reads and permits a newly approved identical draft", async () => {
  const p = provider();
  // A provider that accepts the POST but still returns its old search results.
  let writes = 0;
  const call = requests(async (input, init) => {
    if (init?.method !== "POST") return p.fetchMock(input, init);
    return Response.json({ jnid: "contact-" + ++writes });
  });
  const { draft_id } = await call();
  const confirm = { confirm: true, draft_id };
  expect((await call(confirm)).status).toBe("created");
  expect((await call(confirm)).error).toMatch(/already used/);
  expect(writes).toBe(1);
  const next = await call();
  expect(next.draft_id).not.toBe(draft_id);
  expect((await call({ ...confirm, draft_id: next.draft_id })).status).toBe("created");
  expect(writes).toBe(2);
  expect((await audit()).map((row) => row.outcome)).toEqual(["ok", "ok"]);
});

it.each([
  ["DELETE ON jobnimbus_confirmations", "ABORT", "Draft storage"],
  ["INSERT ON audit_log", "ABORT", "audit log"],
  ["INSERT ON audit_log", "IGNORE", "audit log"],
] as const)("fails closed on %s with RAISE(%s)", async (operation, failure, message) => {
  const p = provider();
  const call = requests(p.fetchMock);
  const { draft_id } = await call();
  const confirm = { confirm: true, draft_id };
  const raise = failure === "IGNORE" ? "IGNORE" : "ABORT, 'private storage detail'";
  await env.AUDIT_DB.prepare(`CREATE TRIGGER refuse BEFORE ${operation} BEGIN SELECT RAISE(${raise}); END`).run();
  try {
    const { error } = await call(confirm);
    expect(error).toContain(message);
    expect(error).not.toContain("private storage detail");
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
  if (operation.includes("audit_log")) expect((await call(confirm)).error).toMatch(/already used/);
  expect(p.writes).toEqual([]);
  expect(await audit()).toEqual([]);
});

it.each(["timeout", "invalid JSON", "rejection"])("keeps the draft spent after %s", async (failure) => {
  const p = provider();
  let writes = 0;
  const call = requests(async (input, init) => {
    if (init?.method !== "POST") return p.fetchMock(input, init);
    writes++;
    if (failure === "timeout") {
      return new Promise<Response>((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("Timeout", "AbortError")));
      });
    }
    return failure === "rejection" ? new Response("{}", { status: 422 }) : new Response("{");
  });
  const { draft_id } = await call();
  const confirm = { confirm: true, draft_id };
  const rejected = failure === "rejection";
  expect((await call(confirm)).error).toContain(rejected ? "rejected" : "unconfirmed");
  expect((await call(confirm)).error).toMatch(/already used/);
  expect(writes).toBe(1);
  expect(await audit()).toEqual([{ email: owner, action: "create_contact", outcome: rejected ? "failed" : "unconfirmed" }]);
});

it("does not issue a usable draft if D1 cannot persist it", async () => {
  const p = provider();
  await env.AUDIT_DB.prepare("CREATE TRIGGER refuse BEFORE INSERT ON jobnimbus_confirmations BEGIN SELECT RAISE(IGNORE); END").run();
  try {
    expect((await requests(p.fetchMock)()).error).toContain("Draft storage");
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
  expect(p.writes).toEqual([]);
  expect(await audit()).toEqual([]);
});

it("keeps the pending audit row when finalization fails after sending", async () => {
  const p = provider();
  const call = requests(p.fetchMock);
  const { draft_id } = await call();
  await env.AUDIT_DB.prepare("CREATE TRIGGER refuse BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'offline'); END").run();
  try {
    expect((await call({ confirm: true, draft_id })).status).toBe("created");
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
  await call({ confirm: true, draft_id });
  expect(p.writes).toEqual([operations[0].write]);
  expect(await audit()).toEqual([{ email: owner, action: "create_contact", outcome: "pending" }]);
});

it.each([422, 503])("keeps work order echoes out of tool and audit on %i", async (status) => {
  const p = provider();
  const privateValues = ["Private note", "+15555550100", "42 Test Lane", "https://files.example/permit", DEMO_API_KEY, "private@example.com"];
  const echo = privateValues.join(" ");
  const call = requests(async (url, init) => init?.method === "POST"
    ? Response.json({ message: echo, errors: { customer: [echo] } }, { status }) : p.fetchMock(url, init), operations[2]);
  const { draft_id } = await call();
  const result = await call({ draft_id, confirm: true });
  const rows = (await env.AUDIT_DB.prepare("SELECT * FROM audit_log").all()).results;
  expect(result.error).toContain(String(status));
  expect(rows).toEqual([expect.objectContaining({ outcome: status === 422 ? "failed" : "unconfirmed" })]);
  for (const value of privateValues) expect(JSON.stringify([result, rows])).not.toContain(value);
});

for (const op of operations.slice(0, 3)) {
  it.each(["", '{"number":123}', '{"jnid":"invalid id"}'])("reports unverified " + op.action + " on 200 with %j", async (body) => {
    const p = provider();
    let posts = 0;
    const call = requests(async (url, init) => {
      if (init?.method !== "POST") return p.fetchMock(url, init);
      posts++;
      return new Response(body);
    }, op);
    const { draft_id } = await call();
    const result = await call({ draft_id, confirm: true });
    expect(result).toMatchObject({ status: "created", verified: false });
    expect(result.warnings).toContainEqual(expect.stringMatching(/accepted.*look for.*do not create/i));
    expect((await call({ draft_id, confirm: true })).error).toMatch(/used|expired/);
    expect(posts).toBe(1);
    expect(await audit()).toEqual([{ email: owner, action: op.action, outcome: "ok" }]);
  });
}

it.each(["lost", "gateway", "incomplete lookup"])("reconciles an applied contact POST after %s", async (mode) => {
  const p = provider();
  const secret = "https://files.example/private";
  const call = requests(async (url, init) => {
    if (mode === "incomplete lookup" && p.writes.length && String(url).includes("/contacts?")) {
      return new Response("", { status: 403 });
    }
    const response = await p.fetchMock(url, init);
    if (init?.method !== "POST") return response;
    if (mode === "gateway") return Response.json({ message: secret }, { status: 502 });
    throw new Error(secret);
  });
  const { draft_id } = await call();
  const confirm = { draft_id, confirm: true };
  const first = await call(confirm);
  const replay = await call(confirm);
  expect(p.writes).toEqual([operations[0].write]);
  expect(await audit()).toEqual([{ email: owner, action: "create_contact", outcome: "unconfirmed" }]);
  const row = await env.AUDIT_DB.prepare("SELECT * FROM audit_log").first();
  expect(JSON.stringify([first, row])).not.toMatch(/Whitcomb|files\.example/);
  expect(first.error).toMatch(/unconfirmed.*read the record.*do not automatically repeat/i);
  expect(first.error).not.toMatch(/failed|rejected|nothing was changed/i);
  expect(replay.status).toBe(mode === "incomplete lookup" ? "blocked_duplicate_check_incomplete" : "blocked_changed_since_draft");
  if (mode !== "incomplete lookup") expect(replay.possible_duplicates).toHaveLength(1);
  expect(replay.next_step).toMatch(/this call.*check JobNimbus.*previous attempt/i);
});
