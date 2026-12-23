import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { podiumAuditor } from "../../src/remote/audit.js";
import { REPEAT_SEND_WINDOW_MS } from "../../src/podium/client.js";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";
import { PodiumTokenStore } from "../../src/podium/tokens.js";
import { message, podiumProvider } from "../support/podium-sends.js";

const key = "invented-podium-test-key-0123456789abcdef";
const send = "podium_send_message";
const approve = "podium_send_approved_message";
const preview = "podium_preview_message";
const audit = async () => (await env.AUDIT_DB.prepare("SELECT * FROM audit_log").all()).results;

beforeEach(async () => {
  await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
  await new PodiumTokenStore(env.OAUTH_KV, key).save({
    access_token: "fictional", refresh_token: "refresh", expires_at: Date.now() + 3600_000,
    connected_by: "admin@summit-roofing.example", connected_at: new Date().toISOString(),
  });
});

function office(db = env.AUDIT_DB) {
  const p = podiumProvider();
  const owner = crypto.randomUUID() + "@summit-roofing.example";
  const other = crypto.randomUUID() + "@summit-roofing.example";
  const settings = {
    ...env, AUDIT_DB: db, JOBNIMBUS_API_KEY: "fictional", PODIUM_CLIENT_ID: "client", PODIUM_CLIENT_SECRET: "secret",
    PODIUM_TOKEN_KEY: key, USER_ROLES: JSON.stringify({ [owner]: "ops", [other]: "ops" }),
  };
  async function call(name: string, args: object, user = owner) {
    const request = new Request("https://mcp.example/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const response = await handleMcpRequest(request, settings, user, p.fetch);
    const { result } = await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>();
    const text = result.content[0]!.text;
    return result.isError ? { error: text } : JSON.parse(text);
  }
  return { p, call, owner, other };
}

it.each([[false, false], [true, false], [false, true]])("shares one reservation across operators and separate card and text requests (%s, %s)", async (cardFlag, textFlag) => {
  const { p, call, other } = office();
  const card = await call(preview, { ...message, open_in_inbox: cardFlag });
  const text = await call(send, { ...message, open_in_inbox: textFlag }, other);
  expect(card.draft_id, JSON.stringify(card)).toBeTruthy();
  expect(text.draft_id).not.toBe(card.draft_id);
  p.overlap();
  const results = await Promise.all([
    call(approve, { draft_id: card.draft_id }),
    call(send, { confirm: true, draft_id: text.draft_id }, other),
  ]);
  expect(p.arrivals).toBe(2);
  expect(p.posts).toEqual(["/v4/messages"]);
  expect(results.map((r) => r.status).sort()).toEqual(["blocked_already_sent", "sent_to_podium"]);
  const rows = await audit();
  expect(rows).toEqual([expect.objectContaining({ action: send, outcome: "ok", target_id: expect.stringMatching(/:\*\*\*0100:d[0-9a-f]{8}$/) })]);
  expect(JSON.stringify(rows)).not.toContain(message.body);
  expect(JSON.stringify(rows)).not.toContain(message.to);
});

it("keeps draft ownership and cancellation separate from the company repeat window", async () => {
  const { p, call, other } = office();
  const { draft_id } = await call(preview, message);
  expect((await call(approve, { draft_id }, other)).error).toMatch(/no draft/);
  expect(await call("podium_cancel_message_draft", { draft_id })).toMatchObject({ state: "cancelled" });
  expect((await call(approve, { draft_id })).error).toMatch(/already used/);
  expect(p.posts).toEqual([]);
  const a = await call(preview, message);
  const b = await call(preview, { ...message, to: "+15555550101" }, other);
  p.overlap();
  const results = await Promise.all([call(approve, { draft_id: a.draft_id }), call(approve, { draft_id: b.draft_id }, other)]);
  expect(results.map((r) => r.status)).toEqual(["sent_to_podium", "sent_to_podium"]);
  expect(p.posts).toHaveLength(2);
  const rows = await audit();
  expect(rows.filter((r) => r.action === send)).toHaveLength(2);
  expect(rows).toContainEqual(expect.objectContaining({ id: draft_id, action: "podium_cancel_message_draft", target_id: null }));
});

it("blocks a new operator after an unknown send", async () => {
  const { p, call, other } = office();
  const { draft_id } = await call(preview, message);
  p.loseResponse = true;
  expect((await call(approve, { draft_id })).error).toMatch(/unconfirmed/);
  const fresh = await call(send, message, other);
  expect(await call(send, { confirm: true, draft_id: fresh.draft_id }, other)).toMatchObject({
    status: "blocked_already_sent", earlier_send: { outcome: "unconfirmed" },
  });
  expect(p.posts).toHaveLength(1);
  expect(await audit()).toEqual([expect.objectContaining({ id: draft_id, outcome: "unconfirmed" })]);
});

it("checks the inclusive millisecond boundary at the conditional insert itself", async () => {
  const { owner, other } = office();
  let now = Date.parse("2026-12-10T15:00:00.123Z");
  const reserve = (email: string) => podiumAuditor(env.AUDIT_DB, email, () => new Date(now));
  let attempts = 0;
  const write = async () => ++attempts;
  await reserve(owner)(send, "masked", write);
  now += REPEAT_SEND_WINDOW_MS;
  await expect(reserve(other)(send, "masked", write)).rejects.toMatchObject({ earlier: { outcome: "ok" } });
  expect(attempts).toBe(1);
  now += 1;
  expect(await reserve(other)(send, "masked", write)).toBe(2);
});

it.each(["IGNORE", "ABORT, 'unavailable'"])("requires one inserted row even on D1 RAISE(%s)", async (failure) => {
  const { p, call } = office();
  const { draft_id } = await call(preview, message);
  await env.AUDIT_DB.prepare(`CREATE TRIGGER refuse_send BEFORE INSERT ON audit_log
    WHEN NEW.action = 'podium_send_message' BEGIN SELECT RAISE(${failure}); END`).run();
  try {
    expect((await call(approve, { draft_id })).error).toMatch(/audit log is unavailable/);
    expect(p.posts).toEqual([]);
    expect(await audit()).toEqual([]);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse_send").run();
  }
});

it("keeps the pending reservation if the final audit update fails", async () => {
  const { p, call, other } = office();
  const { draft_id } = await call(preview, message);
  await env.AUDIT_DB.prepare(`CREATE TRIGGER keep_pending BEFORE UPDATE ON audit_log
    WHEN OLD.action = 'podium_send_message' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`).run();
  try {
    expect(await call(approve, { draft_id })).toMatchObject({ status: "sent_to_podium" });
    const fresh = await call(send, message, other);
    expect(await call(send, { confirm: true, draft_id: fresh.draft_id }, other)).toMatchObject({
      status: "blocked_already_sent", earlier_send: { outcome: "pending" },
    });
    expect(p.posts).toHaveLength(1);
    expect(await audit()).toEqual([expect.objectContaining({ id: draft_id, outcome: "pending" })]);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER keep_pending").run();
  }
});

for (const tool of [approve, send]) {
  it.each(["partial", "missing", "malformed", "late", "duplicate"])("blocks %s opt-out data on " + tool, async (mode) => {
    const { p, call } = office();
    const { draft_id } = await call(tool === approve ? preview : send, message);
    const original = p.fetch;
    const match = { type: "phone", identifier: message.to };
    const stop = { ...match, transactionalOptedOutAt: "2026-01-01T00:00:00Z" };
    const others = Array(20).fill({ type: "email", identifier: "other@example.com" });
    const channels = mode === "partial" ? undefined : mode === "missing" ? others
      : mode === "malformed" ? [{ ...match, transactionalOptedOutAt: true }]
      : mode === "late" ? [...others, stop] : [match, stop];
    p.fetch = async (url, init) => init?.method === "GET"
      ? Response.json({ data: { uid: "pc1", channels } }) : original(url, init);
    const result = await call(tool, tool === approve ? { draft_id } : { draft_id, confirm: true });
    expect(p.posts).toHaveLength(0);
    expect(await audit()).toEqual([]);
    if (mode === "late" || mode === "duplicate") expect(result.status).toBe("not_sent_opted_out");
    else expect(result.error).toMatch(/opt-out/);
    expect((await call("podium_message_draft_status", { draft_id })).state).toBe("waiting");
  });
}

it.each([true, false])("recognizes an earlier inbox setting of %s across operators", async (flag) => {
  const { p, call, other } = office();
  const first = await call(preview, { ...message, open_in_inbox: flag });
  await call(approve, { draft_id: first.draft_id });
  const next = await call(send, { ...message, open_in_inbox: !flag }, other);
  expect((await call(send, { draft_id: next.draft_id, confirm: true }, other)).status).toBe("blocked_already_sent");
  expect(p.posts).toHaveLength(1);
  expect(await audit()).toHaveLength(1);
});

it.each([401, 408, 429, 503, "timeout"] as const)("attempts one send after approval on %s", async (failure) => {
  const { p, call } = office();
  const { draft_id } = await call(preview, message);
  const original = p.fetch;
  let writes = 0;
  let refreshes = 0;
  p.fetch = async (url, init) => {
    if (String(url).endsWith("/oauth/token")) {
      refreshes++;
      return Response.json({ access_token: "second", expires_in: 3600 });
    }
    if (init?.method !== "POST") return original(url, init);
    if (++writes > 1) return Response.json({ data: { uid: "second" } }, { status: 202 });
    if (failure === "timeout") throw new DOMException("Timeout", "TimeoutError");
    return Response.json({}, { status: failure });
  };
  const result = await call(approve, { draft_id });
  expect(writes).toBe(1);
  expect(refreshes).toBe(0);
  expect(result.error).toBeTruthy();
  expect(await audit()).toEqual([expect.objectContaining({ id: draft_id, outcome: failure === 401 ? "failed" : "unconfirmed" })]);
  expect((await call(approve, { draft_id })).error).toMatch(/already used/);
  expect(writes).toBe(1);
});

it.each([422, 503])("keeps Podium echoes out of tool and audit on %i", async (status) => {
  const { p, call } = office();
  const { draft_id } = await call(preview, message);
  const original = p.fetch;
  const privateValues = [message.body, message.to, "42 Test Lane", "https://files.example/permit", "fake-token-123", "private@example.com"];
  const echo = privateValues.join(" ");
  p.fetch = async (url, init) => init?.method === "POST"
    ? Response.json({ code: "invalid_request_values", message: echo, error: echo }, { status }) : original(url, init);
  const result = await call(approve, { draft_id });
  const rows = await audit();
  expect(result.error).toContain(String(status));
  expect(rows).toEqual([expect.objectContaining({ outcome: status === 422 ? "failed" : "unconfirmed" })]);
  for (const value of privateValues) expect(JSON.stringify([result, rows])).not.toContain(value);
});

const create = "podium_create_contact";
const proposal = { name: "Nora Sample", phone: message.to, location_uids: [message.location_uid] };

function contacts(db = env.AUDIT_DB) {
  const officeTools = office(db);
  const { p } = officeTools;
  const original = p.fetch;
  p.fetch = async (url, init) => {
    const response = await original(url, init);
    return init?.method === "GET" ? Response.json({ code: "resource_not_found" }, { status: 404 }) : response;
  };
  return officeTools;
}

it.each([approve, "podium_cancel_message_draft", create])("rejects %s when expiry passes after binding", async (tool) => {
  const db = env.AUDIT_DB;
  let expiredAtRun = false;
  const delayed = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      if (!sql.startsWith("UPDATE pending_drafts SET used_at")) return statement;
      return {
        bind(...args: unknown[]) {
          const bound = statement.bind(...args);
          return {
            async run() {
              const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
              const changed = await db.prepare(`UPDATE pending_drafts
                SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+0.1 seconds')
                WHERE id = ? AND expires_at > ${now}`).bind(args[1]).run();
              if (changed.meta.changes !== 1) throw new Error("Expected a valid draft at bind time.");
              await new Promise((resolve) => setTimeout(resolve, 180));
              expiredAtRun = await db.prepare(`SELECT expires_at <= ${now} AS expired FROM pending_drafts WHERE id = ?`)
                .bind(args[1]).first("expired") === 1;
              return bound.run();
            },
          };
        },
      };
    },
  } as D1Database;
  const { p, call } = tool === create ? contacts(delayed) : office(delayed);
  const { draft_id } = tool === create ? await call(create, proposal) : await call(preview, message);
  const result = await call(tool, tool === create ? { draft_id, confirm: true } : { draft_id });
  expect(expiredAtRun).toBe(true);
  expect(await db.prepare("SELECT used_at FROM pending_drafts WHERE id = ?").bind(draft_id).first()).toEqual({ used_at: null });
  expect(p.posts).toHaveLength(0);
  expect(await audit()).toEqual([]);
  if (tool === approve || tool === create) expect(result.error).toMatch(/expired/);
  else expect(result.state).toBe("expired");
});

for (const table of ["pending_drafts", "audit_log"]) {
  it.each(["IGNORE", "ABORT, 'unavailable'"])("handles " + table + " insert RAISE(%s)", async (failure) => {
    const { p, call, owner, other } = office();
    const db = env.AUDIT_DB;
    await db.prepare(`CREATE TRIGGER refuse_row BEFORE INSERT ON ${table} BEGIN SELECT RAISE(${failure}); END`).run();
    try {
      const draft = await call(preview, message);
      if (table === "pending_drafts") {
        expect(draft.draft_id).toBeUndefined();
        expect(draft.error).toMatch(/draft store is unavailable/);
        expect(await db.prepare("SELECT id FROM pending_drafts WHERE email = ?").bind(owner).first()).toBeNull();
      } else {
        const args = { draft_id: draft.draft_id };
        const cancel = "podium_cancel_message_draft";
        expect((await call(cancel, args, other)).error).toBeTruthy();
        expect(await call(cancel, args)).toMatchObject({
          state: "cancelled", history_recorded: false, next_step: expect.stringMatching(/check the conversation/i),
        });
        expect((await call(approve, args)).error).toMatch(/already used/);
        expect((await call("podium_message_draft_status", args)).state).toBe("unknown");
        expect(await db.prepare("SELECT payload, used_at FROM pending_drafts WHERE id = ?").bind(args.draft_id).first())
          .toEqual({ payload: "", used_at: expect.any(String) });
      }
      expect(p.posts).toHaveLength(0);
      expect(await audit()).toEqual([]);
    } finally {
      await db.prepare("DROP TRIGGER refuse_row").run();
    }
  });
}

const contactPath = `/v4/contacts/${message.to}`;
const newRecipient = { ...message, new_recipient: true as const };
const notFoundError = /did not find|not found|does not exist/i;
const NEW_RECIPIENT_WARNING = "New recipient (new_recipient: true): this phone or email was not checked against any Podium or JobNimbus record.";

function inconclusiveContactFetch(mode: string, original: typeof fetch): typeof fetch {
  return async (url, init) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    if (path === "/oauth/token") return Response.json({ code: "resource_not_found" }, { status: 404 });
    if (init?.method === "POST") return original(url, init);
    if (!path.startsWith("/v4/contacts/")) return original(url, init);
    if (mode === "route_not_found") return Response.json({ code: "route_not_found" }, { status: 404 });
    if (mode === "non_json") return new Response("not json", { status: 404 });
    if (mode === "contradictory") {
      return Response.json({
        code: "resource_not_found",
        data: { uid: "pc1", channels: [{ type: "phone", identifier: message.to }] },
      }, { status: 404 });
    }
    if (mode === "oauth") return new Response(null, { status: 401 });
    if (mode === "partial_ok") {
      return Response.json({ data: { uid: "pc1", channels: [{ type: "phone", identifier: message.to }] } }, { status: 206 });
    }
    if (mode === "absent") return Response.json({ code: "resource_not_found" }, { status: 404 });
    return original(url, init);
  };
}

async function pendingRow(draft_id: string) {
  return env.AUDIT_DB.prepare("SELECT payload, used_at FROM pending_drafts WHERE id = ?").bind(draft_id).first();
}

for (const tool of [approve, send]) {
  it.each([
    ["route_not_found", [contactPath]],
    ["non_json", [contactPath]],
    ["contradictory", [contactPath]],
    ["oauth", [contactPath, "/oauth/token"]],
    ["partial_ok", [contactPath]],
  ] as const)("blocks inconclusive opt-out (%s) on " + tool, async (mode, expectedPaths) => {
    const { p, call } = office();
    const { draft_id } = await call(tool === approve ? preview : send, message);
    const before = await pendingRow(draft_id);
    expect(before).toMatchObject({ payload: expect.any(String), used_at: null });
    const original = p.fetch;
    const paths: string[] = [];
    p.fetch = async (url, init) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      paths.push(path);
      return inconclusiveContactFetch(mode, original)(url, init);
    };
    const blocked = await call(tool, tool === approve ? { draft_id } : { draft_id, confirm: true });
    expect(blocked.error).toMatch(/opt-out/);
    expect(JSON.stringify(blocked)).not.toMatch(notFoundError);
    expect(paths).toEqual(expectedPaths);
    expect(p.posts).toEqual([]);
    expect(await audit()).toEqual([]);
    expect(await pendingRow(draft_id)).toEqual(before);
    p.fetch = original;
    expect(await call(tool, tool === approve ? { draft_id } : { draft_id, confirm: true })).toMatchObject({ status: "sent_to_podium" });
    expect(p.posts).toEqual(["/v4/messages"]);
  });

  it("sends once for a new_recipient absent Podium contact on " + tool, async () => {
    const { p, call } = office();
    const original = p.fetch;
    const absent = inconclusiveContactFetch("absent", original);
    p.fetch = absent;
    const { draft_id } = await call(tool === approve ? preview : send, newRecipient);
    const confirmPaths: string[] = [];
    p.fetch = async (url, init) => {
      confirmPaths.push(decodeURIComponent(new URL(String(url)).pathname));
      return absent(url, init);
    };
    const sent = await call(tool, tool === approve ? { draft_id } : { draft_id, confirm: true });
    expect(confirmPaths).toEqual([contactPath, "/v4/messages"]);
    expect(sent).toMatchObject({ status: "sent_to_podium" });
    expect(p.posts).toEqual(["/v4/messages"]);
    expect(await audit()).toEqual([expect.objectContaining({ action: send, outcome: "ok" })]);
  });
}

it("saves a new_recipient draft with an opt-out warning when the contact lookup is inconclusive", async () => {
  const { p, call } = office();
  const original = p.fetch;
  p.fetch = inconclusiveContactFetch("route_not_found", original);
  const draft = await call(preview, newRecipient);
  expect(draft.draft_id).toBeTruthy();
  expect(draft.warnings).toEqual([
    NEW_RECIPIENT_WARNING,
    expect.stringMatching(/checked again before sending/i),
  ]);
  expect(JSON.stringify(draft.warnings)).not.toMatch(notFoundError);
  expect(p.posts).toEqual([]);
});

it("keeps the approval pending when a token 404 interrupts the second contact lookup", async () => {
  const { p, call } = contacts();
  const email = "nora@example.com";
  const { draft_id } = await call(create, { ...proposal, email });
  const row = () => env.AUDIT_DB.prepare("SELECT payload, used_at FROM pending_drafts WHERE id=?").bind(draft_id).first();
  const pending = await row();
  expect(pending).toMatchObject({ payload: expect.any(String), used_at: null });
  const original = p.fetch;
  const paths: string[] = [];
  p.fetch = async (url, init) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    paths.push(path);
    if (path === "/oauth/token") return Response.json({ code: "resource_not_found" }, { status: 404 });
    if (path.endsWith(email)) return new Response(null, { status: 401 });
    return original(url, init);
  };
  const result = await call(create, { draft_id, confirm: true });
  expect(result.error).toMatch(/lookup/i);
  expect(paths).toEqual([`/v4/contacts/${proposal.phone}`, `/v4/contacts/${email}`, "/oauth/token"]);
  expect(await row()).toEqual(pending);
  expect(p.posts).toEqual([]);
  expect(await audit()).toEqual([]);
});

it("persists a sealed contact draft for its owner and spends it once across overlapping requests", async () => {
  const { p, call, owner, other } = contacts();
  const { draft_id } = await call(create, proposal);
  const row = () => env.AUDIT_DB.prepare("SELECT email, tool, payload, used_at FROM pending_drafts WHERE id=?").bind(draft_id).first();
  const pending = await row();
  expect(pending).toMatchObject({ email: owner, tool: create, used_at: null, payload: expect.any(String) });
  expect(JSON.stringify(pending)).not.toContain(proposal.name);
  expect(JSON.stringify(pending)).not.toContain(proposal.phone);
  const args = { draft_id, confirm: true };
  expect((await call(create, args, other)).error).toMatch(/no draft/);
  expect((await call(create, { ...args, extra: true })).error).toBeTruthy();
  expect(await audit()).toEqual([]);
  p.overlap();
  const results = await Promise.all([call(create, args), call(create, args)]);
  expect(p.arrivals).toBe(2);
  expect(results).toContainEqual(expect.objectContaining({ status: "accepted", verified: false }));
  expect(results).toContainEqual(expect.objectContaining({ error: expect.stringMatching(/used or expired/) }));
  expect(await row()).toMatchObject({ payload: "", used_at: expect.any(String) });
  expect((await call(create, args)).error).toMatch(/this call.*already used.*Read the contact/i);
  expect(p.posts).toEqual(["/v4/contacts"]);
  const rows = await audit();
  expect(rows).toEqual([expect.objectContaining({ email: owner, action: create, outcome: "ok", target_id: "***0100" })]);
  expect(JSON.stringify(rows)).not.toContain(proposal.name);
  expect(JSON.stringify(rows)).not.toContain(proposal.phone);
});

it.each(["expired", "corrupt", "ignored audit", "ignored consume", "ignored draft"])("blocks contact POST on %s", async mode => {
  const { p, call } = contacts();
  const db = env.AUDIT_DB;
  const ignore = (event: string) => db.prepare(`CREATE TRIGGER refuse_contact BEFORE ${event} BEGIN SELECT RAISE(IGNORE); END`).run();
  try {
    if (mode === "ignored draft") await ignore("INSERT ON pending_drafts");
    const draft = await call(create, proposal);
    if (mode === "ignored draft") {
      expect(draft.error).toMatch(/could not be saved/);
      expect(draft.draft_id).toBeUndefined();
    } else {
      const args = { draft_id: draft.draft_id, confirm: true };
      if (mode === "expired") await db.prepare("UPDATE pending_drafts SET expires_at=created_at WHERE id=?").bind(args.draft_id).run();
      if (mode === "corrupt") await db.prepare("UPDATE pending_drafts SET payload='' WHERE id=?").bind(args.draft_id).run();
      if (mode === "ignored consume") await ignore("UPDATE ON pending_drafts");
      if (mode === "ignored audit") await ignore("INSERT ON audit_log");
      expect((await call(create, args)).error).toMatch(/expired|could not be read|audit log/);
      if (mode === "ignored audit") expect((await call(create, args)).error).toMatch(/already used/);
    }
    expect(p.posts).toEqual([]);
    expect(await audit()).toEqual([]);
  } finally {
    await db.prepare("DROP TRIGGER IF EXISTS refuse_contact").run();
  }
});

it.each([422, 401, "timeout"] as const)("spends the contact draft on %s without replay or provider text", async status => {
  const { p, call } = contacts();
  const { draft_id } = await call(create, proposal);
  const original = p.fetch;
  p.fetch = async (url, init) => {
    const response = await original(url, init);
    if (init?.method !== "POST") return response;
    if (status === "timeout") throw new DOMException("Timeout", "TimeoutError");
    return Response.json({ message: proposal.name + proposal.phone }, { status });
  };
  const args = { draft_id, confirm: true };
  const result = await call(create, args);
  expect(result.error).toBeTruthy();
  expect((await call(create, args)).error).toMatch(/this call.*already used.*Read the contact/i);
  expect(p.posts).toEqual(["/v4/contacts"]);
  const rows = await audit();
  expect(rows).toEqual([expect.objectContaining({ outcome: status === "timeout" ? "unconfirmed" : "failed" })]);
  for (const value of [proposal.phone, proposal.name]) expect(JSON.stringify({ result, rows })).not.toContain(value);
});

const update = "podium_update_contact";
const updatePhone = message.to;
const completeUpdateContact = () => Response.json({
  data: {
    uid: "pc1", name: "Nora Sample",
    channels: [{ type: "phone", identifier: updatePhone }],
    locations: [{ uid: message.location_uid }],
  },
});

it.each([
  ["an incomplete contact", (original: typeof fetch) => original, () => Response.json({ data: { uid: "pc1", channels: [{ type: "phone", identifier: updatePhone }] } })],
  ["a token renewal 404", (original: typeof fetch) => {
    return (async (url, init) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      if (path === "/oauth/token") return Response.json({ code: "resource_not_found" }, { status: 404 });
      if (init?.method === "GET" && path.startsWith("/v4/contacts/")) return new Response(null, { status: 401 });
      return original(url, init);
    }) as typeof fetch;
  }, completeUpdateContact],
] as const)("leaves a podium_update_contact draft unused when confirmation sees %s, then applies it once", async (_case, wrap, reread) => {
  const { p, call } = office();
  const original = p.fetch;
  p.fetch = (async (url, init) => init?.method === "GET" && decodeURIComponent(new URL(String(url)).pathname).startsWith("/v4/contacts/")
    ? completeUpdateContact() : original(url, init)) as typeof fetch;
  const { draft_id } = await call(update, { identifier: updatePhone, name: "Nora S" });
  const pending = await pendingRow(draft_id);
  expect(pending).toMatchObject({ payload: expect.any(String), used_at: null });
  const patched: string[] = [];
  p.fetch = wrap((async (url, init) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    if (init?.method === "PATCH") {
      patched.push(path);
      return Response.json({ data: {} }, { status: 202 });
    }
    if (init?.method === "GET" && path.startsWith("/v4/contacts/")) return reread();
    return original(url, init);
  }) as typeof fetch);
  const blocked = await call(update, { draft_id, confirm: true });
  expect(blocked.error).toMatch(/draft was not used|could not be read/i);
  expect(blocked.error).not.toMatch(/was found|not found|did not find|does not exist/i);
  expect(patched).toEqual([]);
  expect(p.posts).toEqual([]);
  expect(await audit()).toEqual([]);
  expect(await pendingRow(draft_id)).toEqual(pending);
  p.fetch = (async (url, init) => {
    const path = decodeURIComponent(new URL(String(url)).pathname);
    if (init?.method === "PATCH") {
      patched.push(path);
      return Response.json({ data: {} }, { status: 202 });
    }
    if (init?.method === "GET" && path.startsWith("/v4/contacts/")) return completeUpdateContact();
    return original(url, init);
  }) as typeof fetch;
  expect(await call(update, { draft_id, confirm: true })).toMatchObject({ status: "accepted" });
  expect(patched).toEqual([`/v4/contacts/${updatePhone}`]);
  expect(await audit()).toEqual([expect.objectContaining({ action: update, outcome: "ok" })]);
});

it("does not imply a lost message response means Podium was never reached", async () => {
  const { p, call } = office();
  const { draft_id } = await call(send, message);
  p.loseResponse = true;
  const confirm = () => call(send, { draft_id, confirm: true });
  const first = await confirm();
  const replay = await confirm();
  expect(p.posts).toEqual(["/v4/messages"]);
  expect(await audit()).toEqual([expect.objectContaining({ id: draft_id, outcome: "unconfirmed" })]);
  expect(first.error).toMatch(/unconfirmed.*Check Podium before any retry/);
  expect(first.error).not.toMatch(/could not reach|failed|not sent/i);
  expect(replay.error).toMatch(/this call.*already used.*check the conversation/i);
});
