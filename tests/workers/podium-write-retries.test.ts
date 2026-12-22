import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET_RETRY_PAUSE_MS } from "../../src/jobnimbus/client.js";
import { PodiumTokenStore } from "../../src/podium/tokens.js";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";
import { message } from "../support/podium-sends.js";

const key = "invented-podium-test-key-0123456789abcdef";
const secret = "fictional-client-secret";
const phone = message.to;
const email = "nora@example.com";
const name = "Nora Sample";
const conversation = "22222222-2222-4222-8222-222222222222";
const body = "Internal inspection reminder";
const privateValues = [phone, email, name, body, "Previous Name", "https://files.example/permit",
  "test-access", "test-renewed", "test-refresh", secret, key];
const echo = privateValues.join(" ");
const phonePath = "/v4/contacts/%2B15555550100";
const emailPath = "/v4/contacts/nora%40example.com";
const operations = [
  {
    tool: "podium_create_contact", input: { name, phone, email, location_uids: [message.location_uid] },
    reads: [phonePath, emailPath], write: "POST /v4/contacts", target: "***0100",
    success: { status: "accepted", verified: false, note: expect.stringContaining("podium_get_contact") },
  },
  {
    tool: "podium_update_contact", input: { identifier: phone, name },
    reads: [phonePath], write: "PATCH " + phonePath, target: "***0100",
    success: { status: "accepted", note: expect.stringContaining("podium_get_contact") },
  },
  {
    tool: "podium_create_conversation_note", input: { conversation_uid: conversation, body },
    reads: [], write: "POST /v4/conversations/" + conversation + "/notes", target: conversation,
    success: { status: "note_added", conversation_uid: conversation },
  },
] as const;

const audit = async () => (await env.AUDIT_DB.prepare("SELECT * FROM audit_log").all()).results;
const drafts = async () => (await env.AUDIT_DB.prepare("SELECT * FROM pending_drafts").all()).results;
const saveToken = (ttl: number) => new PodiumTokenStore(env.OAUTH_KV, key).save({
  access_token: "test-access", refresh_token: "test-refresh", expires_at: Date.now() + ttl,
  connected_by: "admin@summit-roofing.example", connected_at: new Date().toISOString(),
});

beforeEach(async () => {
  await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
  await env.AUDIT_DB.prepare("DELETE FROM pending_drafts").run();
  await saveToken(3600_000);
});
afterEach(() => { vi.restoreAllMocks(); });

const rejected = (status: number) => Response.json({ message: echo }, { status });
const brokenBody = (status: number) => new Response(new ReadableStream<Uint8Array>({
  start(controller) { controller.error(new Error(echo)); },
}), { status });
const accepted = () => new Response(null, { status: 202 });
type Outcome = "failed" | "unconfirmed" | "ok";
type Failure = { label: string; reply: () => Response; outcome: Exclude<Outcome, "ok">; status?: number };
function httpFailures(statuses: number[], outcome: Failure["outcome"], reply = rejected): Failure[] {
  return statuses.map(status => ({
    label: String(status) + (reply === brokenBody ? " broken body" : ""), status, outcome, reply: () => reply(status),
  }));
}
const failures: Failure[] = [
  ...httpFailures([400, 401, 403, 422], "failed"),
  ...httpFailures([408, 429, 500, 502, 503, 504], "unconfirmed"),
  ...httpFailures([400, 401, 403, 422], "failed", brokenBody),
  ...httpFailures([408, 429, 503], "unconfirmed", brokenBody),
  { label: "timeout", reply: () => { throw new DOMException(echo, "TimeoutError"); }, outcome: "unconfirmed" },
  { label: "network", reply: () => { throw new TypeError(echo); }, outcome: "unconfirmed" },
  { label: "truncated JSON", reply: () => new Response('{"data":'), outcome: "unconfirmed", status: 200 },
  { label: "non-JSON", reply: () => new Response(echo), outcome: "unconfirmed", status: 200 },
  { label: "broken body", reply: () => brokenBody(200), outcome: "unconfirmed", status: 200 },
  { label: "oversized", reply: () => new Response("x".repeat(1_048_577)), outcome: "unconfirmed", status: 200 },
  { label: "redirect", reply: () => Response.redirect("https://files.example/permit", 307), outcome: "unconfirmed", status: 307 },
];

function expectNoPrivateValues(values: unknown) {
  const serialized = JSON.stringify(values);
  for (const value of privateValues) expect(serialized).not.toContain(value);
}

type Result = { isError?: boolean; content: { text: string }[] };
const text = (result: Result) => result.content[0]!.text;
const oauth = "POST /oauth/token";
const readsWith = (paths: readonly string[], token: string) => paths.map(path => "GET " + path + " Bearer " + token);

describe.each(operations)("$tool", op => {
  const contact = op.reads.length > 0;
  const reads = readsWith(op.reads, "test-access");
  const write = op.write + " Bearer test-access";

  async function prepare(reply: () => Response) {
    const owner = crypto.randomUUID() + "@summit-roofing.example";
    const settings = {
      ...env, JOBNIMBUS_API_KEY: "fictional", USER_ROLES: JSON.stringify({ [owner]: "ops" }),
      PODIUM_CLIENT_ID: "client", PODIUM_CLIENT_SECRET: secret, PODIUM_TOKEN_KEY: key,
    };
    const calls: string[] = [];
    const pending: unknown[] = [];
    let writes = 0;
    const provider = {
      refresh: () => Response.json({ access_token: "test-renewed", expires_in: 3600 }),
      lookup: () => Response.json({ data: {
        uid: "pc1", name: "Previous Name", locations: [], address: null,
        channels: [{ type: "phone", identifier: phone }, { type: "email", identifier: email }],
      } }),
    };
    const fake: typeof fetch = async (input, init) => {
      const url = String(input).replace(/^https:\/\/api\.podium\.com\//, "/");
      const request = init?.method + " " + url;
      const auth = new Headers(init?.headers).get("Authorization");
      calls.push(request + (auth ? " " + auth : ""));
      if (init?.redirect !== "manual") calls.push("automatic redirect enabled");
      if (request === oauth) return provider.refresh();
      if (init?.method === "GET") return provider.lookup();
      // A replay could appear to succeed and hide the first attempt in a single audit row.
      pending.push(await audit());
      return ++writes === 1 ? reply() : accepted();
    };
    async function call(args: object) {
      const request = new Request("https://mcp.example/mcp", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: op.tool, arguments: args } }),
      });
      const response = await handleMcpRequest(request, settings, owner, fake);
      return (await response.json<{ result: Result }>()).result;
    }

    const timers = vi.spyOn(globalThis, "setTimeout");
    let draftId: string | undefined;
    if (contact) {
      const preview = await call(op.input);
      expect(preview.isError).toBeFalsy();
      const draft = JSON.parse(text(preview));
      expect(draft).toMatchObject({ status: "draft_not_sent", draft_id: expect.stringMatching(/^pd_/) });
      draftId = draft.draft_id;
    }
    expect(calls).toEqual(reads);
    expect(await audit()).toEqual([]);
    const initial = await drafts();
    expect(initial).toEqual(contact ? [expect.objectContaining({
      tool: op.tool, email: owner, id: draftId, used_at: null, payload: expect.stringMatching(/.+/),
    })] : []);
    expectNoPrivateValues(initial);
    const run = () => call(contact ? { confirm: true, draft_id: draftId } : op.input);
    const row = { action: op.tool, email: owner, target_id: op.target };

    async function checkSpent(expected: string[]) {
      if (contact) {
        expect(await drafts()).toEqual([expect.objectContaining({ id: draftId, used_at: expect.any(String), payload: "" })]);
        const replay = await run();
        expect(replay.isError).toBe(true);
        expectNoPrivateValues(replay);
        expect(text(replay)).toMatch(/already used.*podium_get_contact/);
      } else expect(await drafts()).toEqual([]);
      expect(calls).toEqual([...reads, ...expected]);
      expect(timers.mock.calls.map(call => call[1])).not.toContain(GET_RETRY_PAUSE_MS);
    }

    async function check(result: Result, expected: string[], outcome: Outcome) {
      expect(calls).toEqual([...reads, ...expected]);
      expectNoPrivateValues(pending);
      expect(pending).toEqual([[expect.objectContaining({ ...row, outcome: "pending" })]]);
      await checkSpent(expected);
      const rows = await audit();
      expectNoPrivateValues(rows);
      expect(rows).toEqual([expect.objectContaining({
        ...row, outcome, finished_at: expect.any(String), detail: outcome === "ok" ? null : text(result),
      })]);
      if (outcome === "ok") {
        expect(result.isError).toBeFalsy();
        expect(JSON.parse(text(result))).toMatchObject(op.success);
      } else {
        expect(result.isError).toBe(true);
        expectNoPrivateValues(result);
        if (outcome === "unconfirmed") {
          expect(text(result)).toMatch(/unconfirmed.*may have applied.*Check Podium.*do not automatically repeat/i);
          expect(text(result)).not.toMatch(/nothing was changed|not sent|rejected|failed/i);
        } else expect(text(result)).not.toMatch(/unconfirmed/i);
      }
    }
    return { run, check, checkSpent, provider, calls, initial, row, timers };
  }

  it.each(failures)("writes once on $label", async failure => {
    const { run, check } = await prepare(failure.reply);
    const result = await run();
    await check(result, [...reads, write], failure.outcome);
    if (failure.status) expect(text(result)).toContain(String(failure.status));
    else expect(text(result)).toContain("No usable response");
  });

  it.each([200, 202])("accepts HTTP %i once", async status => {
    const { run, check } = await prepare(() => status === 202 ? accepted() : Response.json({ data: { uid: "pc1" } }));
    await check(await run(), [...reads, write], "ok");
  });

  it.each([202, 401])("renews proactively before a single write returning %i", async status => {
    const { run, check } = await prepare(() => status === 202 ? accepted() : rejected(status));
    await saveToken(60_000);
    const result = await run();
    await check(result, [oauth, ...readsWith(op.reads, "test-renewed"), op.write + " Bearer test-renewed"], status === 202 ? "ok" : "failed");
    if (status === 401) expect(text(result)).toMatch(/401.*reconnect/);
  });

  it("stops before the resource on failed proactive renewal", async () => {
    const { run, provider, calls, initial, row, timers } = await prepare(accepted);
    await saveToken(60_000);
    provider.refresh = () => rejected(503);
    const result = await run();
    expect(calls).toEqual([...reads, oauth]);
    expect(timers.mock.calls.map(call => call[1])).not.toContain(GET_RETRY_PAUSE_MS);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/503/);
    expect(text(result)).not.toMatch(/unconfirmed/);
    expect(await drafts()).toEqual(initial);
    const rows = await audit();
    expect(rows).toEqual(contact ? [] : [expect.objectContaining({ ...row, outcome: "failed", detail: text(result) })]);
    expectNoPrivateValues([rows, result]);
  });

  it("blocks the write if the pending audit insert changes no rows", async () => {
    const { run, checkSpent } = await prepare(accepted);
    await env.AUDIT_DB.prepare("CREATE TRIGGER refuse_write BEFORE INSERT ON audit_log BEGIN SELECT RAISE(IGNORE); END").run();
    try {
      const result = await run();
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/not sent.*audit log is unavailable/);
      expectNoPrivateValues(result);
      await checkSpent(reads);
      expect(await audit()).toEqual([]);
    } finally {
      await env.AUDIT_DB.prepare("DROP TRIGGER refuse_write").run();
    }
  });

  if (contact) it("refreshes after a read 401 but never replays the rejected write", async () => {
    const { run, check, provider } = await prepare(() => rejected(401));
    const lookup = provider.lookup;
    provider.lookup = () => {
      provider.lookup = lookup;
      return rejected(401);
    };
    const result = await run();
    await check(result, [reads[0]!, oauth, ...readsWith(op.reads, "test-renewed"), op.write + " Bearer test-renewed"], "failed");
    expect(text(result)).toMatch(/401.*reconnect/);
  });
});
