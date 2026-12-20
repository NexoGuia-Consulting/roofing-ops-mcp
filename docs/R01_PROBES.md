# R01 offline reproduction notebook

These are observation checks for [R01](R01.md). A passing assertion
reproduces the observation, including unsafe behavior. Invert the relevant
assertions in each follow-up. These snippets are outside CI.

From the repository root with the reviewed commit available, run the block
below in Bash. It extracts a disposable copy, reuses the existing test
fixtures and runs Vitest with fake providers and local D1. It needs the
usual cached dependencies or registry access for setup and loopback for
Miniflare. The snippets use Vitest transpilation only. The copy is left in
the printed directory for inspection.

```bash
(
  set -eo pipefail
  report="$PWD/docs/R01_PROBES.md"
  dest=$(mktemp -d)
  echo "$dest"
  git archive ea9c61cc9b66202d0560fb1d9ef020199f2b26ca | tar -x -C "$dest"
  cd "$dest"
  extract() {
    awk -v section="## $1" '$0==section {active=1}
      active && /^```ts$/ {code=1; next}
      code && /^```$/ {exit}
      code {print}' "$report"
  }
  sed '/^it("shares/,$d' tests/workers/podium-reservation.test.ts |
    sed 's/function office()/function office(db = env.AUDIT_DB)/;s/\.\.\.env, JOBNIMBUS/...env, AUDIT_DB: db, JOBNIMBUS/' > tests/workers/r01-p.test.ts
  extract Podium >> tests/workers/r01-p.test.ts
  sed '/^it.each(operations)/,$d' tests/workers/jobnimbus-confirmations.test.ts > tests/workers/r01-j.test.ts
  extract JobNimbus >> tests/workers/r01-j.test.ts
  extract Demo > tests/r01.test.ts
  ./scripts/session.sh exec vitest run tests/r01.test.ts tests/jobnimbus-confirmations.test.ts tests/podium-reservation.test.ts
  ./scripts/session.sh exec vitest run --config vitest.workers.config.ts tests/workers/r01-p.test.ts tests/workers/r01-j.test.ts
)
```

## Podium

```ts
it("inbox flag only", async () => {
  const { p, call, other } = office();
  const a = await call(preview, message);
  const b = await call(send, { ...message, open_in_inbox: true }, other);
  p.overlap();
  const results = await Promise.all([call(approve, { draft_id: a.draft_id }),
    call(send, { draft_id: b.draft_id, confirm: true }, other)]);
  expect(p.arrivals).toBe(2);
  expect(results.map(r => r.status)).toEqual(["sent_to_podium", "sent_to_podium"]);
  expect(p.posts).toHaveLength(2);
  expect((await audit()).map(r => r.outcome)).toEqual(["ok","ok"]);
});

it.each(["partial", "lateStop", "echo", "refresh", "timeout", "stop"])("provider %s", async mode => {
  const { p, call, other } = office();
  const { draft_id } = await call(preview, message);
  const original = p.fetch;
  let posts = 0, refresh = 0;
  const echo = message.body + " " + message.to + " https://files.example/permit";
  p.fetch = async (url, init) => {
    if (String(url).endsWith("/oauth/token")) {
      refresh++;
      return Response.json({ access_token: "second", expires_in: 3600 });
    }
    if (init?.method !== "POST") {
      if (mode === "lateStop") return Response.json({ data: { channels: [...Array(20).fill({type:"email",identifier:"other@example.com"}), {type:"phone",identifier:message.to,transactionalOptedOutAt:new Date().toISOString()}] } });
      if (mode === "partial") return Response.json({ data: { uid: "pc1" } });
      if (mode === "stop") return Response.json({ data: { channels: [
        { type: "phone", identifier: message.to, transactionalOptedOutAt: new Date().toISOString() }
      ] } });
      return original(url, init);
    }
    posts++;
    if (mode === "refresh" && posts === 1) return new Response("{}", { status: 401 });
    if (mode === "echo") return Response.json({ message: echo }, { status: 422 });
    if (mode === "timeout") throw new DOMException("Timeout", "TimeoutError");
    return Response.json({ data: { uid: "m1" } }, { status: 202 });
  };
  const result = await call(approve, { draft_id });
  const rows = await audit();
  expect(posts).toBe(mode === "refresh" ? 2 : mode === "stop" ? 0 : 1);
  expect(refresh).toBe(mode === "refresh" ? 1 : 0);
  if (mode === "stop") {
    expect(result.status).toBe("not_sent_opted_out");
    expect(rows).toHaveLength(0);
    return;
  }
  expect(rows).toHaveLength(1);
  if (mode === "echo") {
    expect(rows[0].outcome).toBe("failed");
    expect(rows[0].detail).toContain(echo);
    expect(result.error).toContain(echo);
  } else if (mode === "timeout") {
    expect(rows[0].outcome).toBe("unconfirmed");
    const b = await call(send, message, other);
    expect((await call(send, { confirm: true, draft_id: b.draft_id }, other)).status).toBe("blocked_already_sent");
    expect(posts).toBe(1);
  } else {
    expect(rows[0].outcome).toBe("ok");
    expect(result.status).toBe("sent_to_podium");
  }
});

it("expires in the queue", async () => {
  const db = env.AUDIT_DB;
  const { p, call } = office({
    prepare(sql) {
      const s = db.prepare(sql);
      if (!sql.startsWith("UPDATE pending_drafts SET used_at")) return s;
      return { bind(...args) {
        const bound = s.bind(...args);
        return { async run() {
          await db.prepare("UPDATE pending_drafts SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+0.1 seconds') WHERE id=?").bind(args[1]).run();
          await new Promise(r => setTimeout(r, 180));
          const expired = await db.prepare("SELECT expires_at > ? AND expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now') AS yes FROM pending_drafts WHERE id=?").bind(args[0],args[1]).first("yes");
          if (expired !== 1) throw Error("bad fixture");
          return bound.run();
        }};
      }};
    }
  });
  const { draft_id } = await call(preview, message);
  expect((await call(approve, { draft_id })).status).toBe("sent_to_podium");
  expect(p.posts).toHaveLength(1);
  expect((await audit())[0].outcome).toBe("ok");
});

it("cancel during confirmation", async () => {
  const { p, call } = office();
  const { draft_id } = await call(preview, message);
  const original = p.fetch;
  let release, arrive;
  const gate = new Promise(r => release = r);
  const ready = new Promise(r => arrive = r);
  p.fetch = async (url, init) => {
    if (init?.method === "GET") { arrive(); await gate; }
    return original(url, init);
  };
  const pending = call(approve, { draft_id });
  await ready;
  const cancel = await call("podium_cancel_message_draft", { draft_id });
  release();
  expect(cancel.state).toBe("cancelled");
  expect((await pending).error).toMatch(/used or expired/);
  expect(p.posts).toHaveLength(0);
  expect((await audit()).map(r => r.action)).toEqual(["podium_cancel_message_draft"]);
});

it.each(["pending_drafts","audit_log"])("ignored insert %s", async table => {
  const { p, call } = office();
  await env.AUDIT_DB.prepare(`CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`).run();
  try {
    const { draft_id } = await call(preview, message);
    expect(draft_id).toBeTruthy();
    if (table === "audit_log") {
      expect((await call("podium_cancel_message_draft", { draft_id })).state).toBe("cancelled");
      expect((await call("podium_message_draft_status", { draft_id })).state).toBe("unknown");
    } else {
      expect((await call(approve, { draft_id })).error).toMatch(/no draft/);
    }
    expect(p.posts).toHaveLength(0);
    expect(await audit()).toHaveLength(0);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
});
```

## JobNimbus

```ts
it("two approved ids", async () => {
  const p = provider(), call = requests(p.fetchMock);
  const a = await call(), b = await call({}, other);
  expect(a.draft_id).not.toBe(b.draft_id);
  p.overlap(operations[0].read);
  await Promise.all([call({ draft_id: a.draft_id, confirm: true }),
    call({ draft_id: b.draft_id, confirm: true }, other)]);
  expect(p.arrivals()).toBe(2);
  expect(p.writes).toEqual([operations[0].write, operations[0].write]);
  expect((await audit()).map(r => r.outcome)).toEqual(["ok","ok"]);
});

it.each([0,1,2])("empty 200 for %i", async i => {
  const p = provider();
  let posts = 0;
  const call = requests(async (url, init) => {
    if (init?.method !== "POST") return p.fetchMock(url, init);
    posts++;
    return new Response("");
  }, operations[i]);
  const { draft_id } = await call();
  const result = await call({ draft_id, confirm: true });
  expect(result.status).toBe("created");
  if (i === 2) expect(result.verified).toBe(false);
  else expect(result[i ? "job" : "contact"].jnid).toBeFalsy();
  await call({ draft_id, confirm: true });
  expect(posts).toBe(1);
  expect((await audit()).map(r => r.outcome)).toEqual(["ok"]);
});

it("work order rejection echo", async () => {
  const p = provider();
  const echo = "Fictional https://files.example/permit";
  const call = requests(async (url, init) => init?.method === "POST"
    ? Response.json({ message: echo }, { status: 422 }) : p.fetchMock(url, init), operations[2]);
  const { draft_id } = await call();
  const result = await call({ draft_id, confirm: true });
  expect(result.error).toContain(echo);
  const row = await env.AUDIT_DB.prepare("SELECT * FROM audit_log").first();
  expect(row.outcome).toBe("failed");
  expect(JSON.stringify(row)).not.toContain(echo);
});
```

## Demo

```ts
import { it,expect } from "vitest";
import { createDemoPodiumClient } from "../src/demo/podium-wiring.js";
import { message, podiumProvider } from "./support/podium-sends.js";
it("demo same body, changed inbox",async()=>{
  const p=podiumProvider(), c=createDemoPodiumClient(p.fetch,1000);
  const a=await c.previewMessage(message), b=await c.sendMessage({...message,open_in_inbox:true});
  p.overlap();
  await Promise.all([a,b].map(({draft_id})=>c.sendMessage({confirm:true,draft_id})));
  expect(p.arrivals).toBe(2);
  expect(p.posts).toHaveLength(2);
});
```
