import { applyD1Migrations, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PERSON_LIMITS_PER_MINUTE, type LimitBucket } from "../../src/mcp/permissions.js";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";

/**
 * The per-person limits with the real Workers Rate Limiting
 * bindings of wrangler.jsonc, as the local runtime implements them: their
 * names, their limits, and a refused call through /mcp with its rows in the
 * real D1. A binding that were missing or misnamed would let every call
 * through (fail open), so these tests are what notice it.
 *
 * The bindings count in fixed one-minute windows of the wall clock, so each
 * test first waits, if needed, for a minute with time to spare.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function freshWindow() {
  const into = Date.now() % 60_000;
  if (into > 45_000) await new Promise((resolve) => setTimeout(resolve, 60_000 - into + 200));
}

function call(name: string, args: Record<string, unknown>): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

describe("per-person limits on the Workers runtime", () => {
  beforeEach(async () => {
    await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  });

  const bindings: [LimitBucket, () => RateLimit | undefined][] = [
    ["read", () => env.READ_LIMITER],
    ["write", () => env.WRITE_LIMITER],
    ["text", () => env.TEXT_LIMITER],
  ];
  for (const [bucket, binding] of bindings) {
    it(`has the ${bucket} binding of wrangler.jsonc, which allows ${PERSON_LIMITS_PER_MINUTE[bucket]} calls per key in a minute and refuses the next`, { timeout: 30_000 }, async () => {
      const limiter = binding();
      expect(limiter, `${bucket} binding`).toBeDefined();
      await freshWindow();
      const key = `limit-${crypto.randomUUID()}@summit-roofing.example`;
      const outcomes: boolean[] = [];
      for (let index = 0; index <= PERSON_LIMITS_PER_MINUTE[bucket]; index += 1) outcomes.push((await limiter!.limit({ key })).success);
      expect(outcomes).toEqual([...Array<boolean>(PERSON_LIMITS_PER_MINUTE[bucket]).fill(true), false]);
      // Another person's key has its own count.
      expect((await limiter!.limit({ key: `other-${key}` })).success).toBe(true);
    });
  }

  it("refuses a write through /mcp once the person's write bucket is full: nothing attempted, and the usage and rate_limited rows share one trace id", { timeout: 30_000 }, async () => {
    const email = "limit-e2e@summit-roofing.example";
    const settings = { ...env, USER_ROLES: JSON.stringify({ [email]: "ops" }) };
    await freshWindow();
    // Twenty writes earlier in this minute, counted under the verified email in lower case.
    for (let index = 0; index < PERSON_LIMITS_PER_MINUTE.write; index += 1) expect((await env.WRITE_LIMITER!.limit({ key: email })).success).toBe(true);
    const ctx = createExecutionContext();
    const response = await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job-invented-1" }), settings, "Limit-E2E@Summit-Roofing.example", undefined, (promise) => ctx.waitUntil(promise));
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    await waitOnExecutionContext(ctx);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]!.text).toMatch(/^Per-person limit reached: at most 20 writes to JobNimbus or Podium per minute/);
    const usage = (await env.AUDIT_DB.prepare("SELECT tool, outcome, trace_id FROM tool_usage WHERE email = ?").bind(email).all()).results;
    expect(usage).toEqual([{ tool: "jobnimbus_create_note", outcome: "error", trace_id: expect.stringMatching(UUID) }]);
    // No create_note row: the audited client writes one before any write it sends, so the write was never attempted.
    const audit = (await env.AUDIT_DB.prepare("SELECT action, outcome, detail, target_id, trace_id, finished_at FROM audit_log WHERE email = ?").bind(email).all()).results;
    expect(audit).toEqual([{ action: "rate_limited", outcome: "failed", detail: "write", target_id: null, trace_id: usage[0]!.trace_id, finished_at: expect.any(String) }]);
    expect(JSON.stringify(body)).not.toContain(String(usage[0]!.trace_id));
  });

  it("still lets a read through for the same person: each bucket counts on its own", { timeout: 30_000 }, async () => {
    const email = "limit-e2e-read@summit-roofing.example";
    const settings = { ...env, USER_ROLES: JSON.stringify({ [email]: "ops" }) };
    await freshWindow();
    for (let index = 0; index < PERSON_LIMITS_PER_MINUTE.write; index += 1) await env.WRITE_LIMITER!.limit({ key: email });
    const ctx = createExecutionContext();
    const response = await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-invented-1" }), settings, email, undefined, (promise) => ctx.waitUntil(promise));
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    await waitOnExecutionContext(ctx);
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0]!.text).toContain("Invented Test Job");
  });
});
