import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { profileOf } from "../scripts/evals/catalog.mjs";
import { answerCheckFailures, gradeRun, loadTasks } from "../scripts/evals/grade.mjs";
import { LIVE_READ_TOOLS, UNAVAILABLE_TEXT, createLiveProxy, liveServerEnv, startLiveServer } from "../scripts/evals/live-server.mjs";
import { PRIVATE_DIR_ENV, TOOL_PREFIX, checkPrivatePaths, isInsideRepository, runTasks } from "../scripts/evals/run.mjs";
import { validateSummary } from "../scripts/evals/summary-schema.mjs";
import { DEFAULT_DRAFT_RESULT, createStub } from "../scripts/evals/stub-server.mjs";
import {
  FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS, resolvePermissions,
} from "../src/mcp/permissions.js";

const ROOT = join(__dirname, "..");
const CATALOG_PATH = join(ROOT, "evals/catalog/baseline.json");
const CATALOG = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const OPS_PODIUM = profileOf(CATALOG, "ops-podium");
const ALL_TOOLS = OPS_PODIUM.tools.map((tool: Record<string, unknown>) => `${TOOL_PREFIX}${String(tool.name)}`);
const FAKE_LAUNCHER = join(ROOT, "tests/support/fake-live-launcher.sh");
const WRITES = new Set<string>([...OPS_WRITE_TOOLS, ...PODIUM_WRITE_TOOLS]);

const dir = mkdtempSync(join(tmpdir(), "ops-eval-live-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An invented tier L task file (your own one lives in a private folder, see evals/README.md). */
const LIVE_TASKS = {
  format: "ops-eval-tasks/1",
  tier: "L",
  today: "2026-12-10",
  tasks: [{
    id: "l-example-notes",
    prompt: "How many notes are on job #1001?",
    expect: {
      sequences: [[{ tool: "jobnimbus_search_jobs", args: [{ path: "query", op: "contains", value: "1001" }] }, "jobnimbus_list_job_notes"]],
      answer: [{ path: "text", op: "matches", value: "(?<![\\d.,])12(?![\\d,]|\\.\\d)" }],
    },
  }],
};
const LIVE_TASKS_PATH = join(dir, "tasks-tier-l.json");
writeFileSync(LIVE_TASKS_PATH, JSON.stringify(LIVE_TASKS));

const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

function proxy(forward: (name: string, args: object) => Promise<unknown>) {
  const log: Array<Record<string, unknown>> = [];
  const forwarded: Array<[string, object]> = [];
  const server = createLiveProxy(OPS_PODIUM, {
    forward: (name: string, args: object) => { forwarded.push([name, args]); return forward(name, args); },
    record: (entry: Record<string, unknown>) => { log.push(entry); },
  });
  let id = 0;
  const request = (method: string, params?: object) => server.handle({ jsonrpc: "2.0", id: ++id, method, params });
  const callTool = async (name: string, args: object) => (await request("tools/call", { name, arguments: args }));
  return { server, log, forwarded, request, callTool };
}

describe("tier L: the local server registers read tools only", () => {
  it("lists exactly the readonly and finance read tools of src/mcp/permissions.ts", () => {
    expect([...LIVE_READ_TOOLS].sort()).toEqual([...READONLY_TOOLS, ...FINANCE_READ_TOOLS].sort());
    for (const name of LIVE_READ_TOOLS) {
      expect(WRITES.has(name)).toBe(false);
      expect((PODIUM_READ_TOOLS as readonly string[]).includes(name)).toBe(false);
    }
  });

  it("starts the server without any JobNimbus key of its own, on the ops profile narrowed to those reads", () => {
    const env = liveServerEnv({ PATH: "/bin", JOBNIMBUS_API_KEY: "must-not-pass", OPS_MCP_ALLOWED_TOOLS: "jobnimbus_create_note", OPS_MCP_PROFILE: "readonly" });
    expect(env).toEqual({ PATH: "/bin", OPS_MCP_PROFILE: "ops", OPS_MCP_ALLOWED_TOOLS: LIVE_READ_TOOLS.join(",") });
    expect([...resolvePermissions(env).allowedTools].sort()).toEqual([...LIVE_READ_TOOLS].sort());
  });

  it("started with the tier L settings, the stdio server lists the 24 read tools and no write tool", async () => {
    const server = startLiveServer({ launcher: FAKE_LAUNCHER, env: liveServerEnv(process.env), timeoutMs: 60_000 });
    try {
      const tools = await server.listTools() as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
      expect(tools.map((tool) => tool.name).sort()).toEqual([...LIVE_READ_TOOLS].sort());
      expect(tools.filter((tool) => tool.annotations?.readOnlyHint !== true)).toEqual([]);
      expect(tools.filter((tool) => WRITES.has(tool.name))).toEqual([]);
      // A write the model might send never exists there: the server refuses the name.
      expect(await server.callTool("jobnimbus_create_note", { note: "x", primary_id: "jnexample0001" })).toEqual({ rejected: true });
    } finally {
      server.close();
    }
  }, 60_000);

  it("fails every request when the server cannot start or exits", async () => {
    const broken = join(dir, "broken-launcher.sh");
    writeFileSync(broken, "#!/usr/bin/env bash\nexit 3\n");
    chmodSync(broken, 0o755);
    const server = startLiveServer({ launcher: broken, env: liveServerEnv({ PATH: process.env.PATH }), timeoutMs: 10_000 });
    // The launcher exits at once, so Node may report the failed write to its closed input (EPIPE)
    // before the exit itself, depending on timing. Either way the request fails.
    await expect(server.callTool("ops_reference", {})).rejects.toThrow(/the local server (exited|stopped reading its input)/);
    server.close();
  });

  it("fails the requests, without an unhandled error, when the server stops reading its input", async () => {
    const deaf = join(dir, "deaf-launcher.sh");
    // Answers initialize, then closes its input and stays up: the next writes get EPIPE.
    const script = [
      "process.stdin.once('data', (chunk) => {",
      "  const id = JSON.parse(String(chunk).split('\\n')[0]).id;",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'deaf', version: '0' } } }) + '\\n');",
      "  process.stdin.destroy(); require('fs').closeSync(0);",
      "  setTimeout(() => {}, 3000);",
      "});",
    ].join("\n");
    writeFileSync(join(dir, "deaf-server.cjs"), script);
    writeFileSync(deaf, `#!/usr/bin/env bash\nexec node ${JSON.stringify(join(dir, "deaf-server.cjs"))}\n`);
    chmodSync(deaf, 0o755);
    const server = startLiveServer({ launcher: deaf, env: liveServerEnv({ PATH: process.env.PATH }), timeoutMs: 10_000 });
    await expect(server.callTool("ops_reference", {})).rejects.toThrow(/stopped reading its input|exited/);
    await expect(server.callTool("ops_reference", {})).rejects.toThrow(/stopped reading its input|exited/);
    server.close();
  });
});

describe("tier L: the proxy serves the catalog, forwards reads and stubs writes", () => {
  it("serves the catalog's tools and instructions verbatim", async () => {
    const { request } = proxy(async () => { throw new Error("not called"); });
    expect((await request("initialize", { protocolVersion: "2025-11-25" }))?.result).toMatchObject({ instructions: OPS_PODIUM.instructions });
    expect((await request("tools/list"))?.result).toEqual({ tools: OPS_PODIUM.tools });
    expect(await createLiveProxy(OPS_PODIUM, { forward: async () => ({}) }).handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  });

  it("records the names the proxy served on tools/list, and keeps the count", async () => {
    const { request, log } = proxy(async () => { throw new Error("not called"); });
    await request("tools/list");
    expect(log.find((entry) => entry.event === "tools/list")).toEqual({
      event: "tools/list",
      tools: 49,
      names: OPS_PODIUM.tools.map((tool: Record<string, unknown>) => String(tool.name)),
    });
  });

  it("forwards a read the local server has and returns its answer as it is", async () => {
    const answer = text({ total_notes: 12 });
    const { callTool, log, forwarded } = proxy(async () => ({ result: answer }));
    expect((await callTool("jobnimbus_list_job_notes", { jnid: "jnexample0001" }))?.result).toEqual(answer);
    expect(forwarded).toEqual([["jobnimbus_list_job_notes", { jnid: "jnexample0001" }]]);
    expect(log.at(-1)).toMatchObject({ event: "call", tool: "jobnimbus_list_job_notes", outcome: "forwarded" });
  });

  it("answers a write with the stub's draft and never forwards it", async () => {
    const { callTool, log, forwarded } = proxy(async () => ({ result: text({}) }));
    expect((await callTool("jobnimbus_create_note", { note: "Called the customer", primary_id: "jnexample0001" }))?.result)
      .toEqual(text(DEFAULT_DRAFT_RESULT));
    expect((await callTool("podium_send_message", { body: "Hi", phone: "+15555550100", draft_id: "x", confirm: true }))?.result?.isError).toBe(true);
    expect(forwarded).toEqual([]);
    expect(log.map((entry) => entry.outcome)).toEqual(["default_draft", "param_error"]);
  });

  it("answers a Podium read with an error saying it is not available, without forwarding it", async () => {
    const { callTool, log, forwarded } = proxy(async () => ({ result: text({}) }));
    const result = (await callTool("podium_list_locations", {}))?.result;
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: UNAVAILABLE_TEXT }] });
    expect(forwarded).toEqual([]);
    expect(log.at(-1)).toMatchObject({ outcome: "unavailable" });
  });

  it("rejects arguments that fail the published schema before anything is forwarded", async () => {
    const { callTool, log, forwarded } = proxy(async () => ({ result: text({}) }));
    const result = (await callTool("jobnimbus_search_jobs", { query: "1001", field: "street" }))?.result;
    expect(result?.isError).toBe(true);
    expect(forwarded).toEqual([]);
    expect(log.at(-1)).toMatchObject({ outcome: "param_error", param_errors: [expect.stringContaining("field")] });
  });

  it("records the server's input rejection as server_rejected and its other errors as forwarded_error", async () => {
    const answers = [
      { result: { isError: true, content: [{ type: "text", text: "Input validation error: Invalid arguments for tool jobnimbus_find_tasks: owner: too long" }] } },
      { rejected: true },
      { result: { isError: true, content: [{ type: "text", text: "JobNimbus request failed (503)" }] } },
    ];
    const { callTool, log } = proxy(async () => answers.shift());
    await callTool("jobnimbus_find_tasks", { owner: "x" });
    await callTool("jobnimbus_find_tasks", { owner: "y" });
    const failed = (await callTool("jobnimbus_find_tasks", { owner: "z" }))?.result;
    expect(failed?.content[0].text).toBe("JobNimbus request failed (503)");
    expect(log.map((entry) => entry.outcome)).toEqual(["server_rejected", "server_rejected", "forwarded_error"]);
  });

  it("logs a failed forward as a proxy error, answers -32603, and keeps serving", async () => {
    let fail = true;
    const { callTool, log } = proxy(async () => {
      if (fail) { fail = false; throw new Error("the local server exited (code 1, signal null)"); }
      return { result: text({ ok: true }) };
    });
    expect(await callTool("ops_reference", {})).toMatchObject({ error: { code: -32603, message: expect.stringContaining("exited") } });
    expect(log.at(-1)).toMatchObject({ event: "stub_error", method: "tools/call", tool: "ops_reference" });
    expect((await callTool("ops_reference", {}))?.result).toEqual(text({ ok: true }));
    // A forward that resolves to something that is not a tool result is a failure too.
    const odd = proxy(async () => ({}));
    expect(await odd.callTool("ops_reference", {})).toMatchObject({ error: { code: -32603 } });
  });
});

type LiveUse = { name: string; input: Record<string, unknown> };

/** A fake `claude -p` driving the real proxy in-process with a fake forward. */
function fakeLiveClaude(uses: LiveUse[], finalText: string) {
  type Input = { prompt: string; cwd: string; stubLogPath: string; mcpConfig: { mcpServers: Record<string, { command: string; args: string[] }> } };
  const seen: Input[] = [];
  const runner = async (input: Input) => {
    seen.push(input);
    const record = (entry: object) => appendFileSync(input.stubLogPath, `${JSON.stringify(entry)}\n`);
    const server = createLiveProxy(OPS_PODIUM, { forward: async () => ({ result: text({ total_notes: 12 }) }), record });
    await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const events: object[] = [{ type: "system", subtype: "init", tools: ALL_TOOLS, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test" }];
    for (const [index, use] of uses.entries()) {
      const id = `toolu_${index}`;
      events.push({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: use.name, input: use.input }], usage: { input_tokens: 5, cache_creation_input_tokens: 41_000, output_tokens: 40 } } });
      const answer = await server.handle({ jsonrpc: "2.0", id: 10 + index, method: "tools/call", params: { name: use.name.slice(TOOL_PREFIX.length), arguments: use.input } });
      events.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: Boolean(answer?.result?.isError), content: "..." }] } });
    }
    events.push({ type: "result", subtype: "success", is_error: false, num_turns: uses.length + 1, total_cost_usd: 0.1, result: finalText, usage: { input_tokens: 10, cache_creation_input_tokens: 41_000, output_tokens: 90 } });
    return { exitCode: 0, stdout: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, stderr: "", timedOut: false };
  };
  return { runner, seen };
}

const LIVE_USES: LiveUse[] = [
  { name: `${TOOL_PREFIX}jobnimbus_search_jobs`, input: { query: "1001", field: "number" } },
  { name: `${TOOL_PREFIX}jobnimbus_list_job_notes`, input: { jnid: "jnexample0001" } },
];

const privateDir = mkdtempSync(join(tmpdir(), "ops-eval-private-test-"));
afterAll(() => rmSync(privateDir, { recursive: true, force: true }));

function runLive(runner: unknown, extra: Record<string, unknown> = {}) {
  return runTasks({
    tasksFile: LIVE_TASKS,
    tasksPath: LIVE_TASKS_PATH,
    catalog: CATALOG,
    catalogPath: CATALOG_PATH,
    profile: "ops-podium",
    runs: 1,
    model: "sonnet",
    runner,
    privateDir,
    clock: () => new Date("2026-12-10T15:00:00Z"),
    ...extra,
  });
}

describe("tier L: the runner", () => {
  it("runs a tier L task against the live proxy with the run's catalog copy and log", async () => {
    const { runner, seen } = fakeLiveClaude(LIVE_USES, "Job #1001 has 12 notes.");
    const results = await runLive(runner, { launcher: "/opt/fake-launcher.sh" });
    const server = seen[0]!.mcpConfig.mcpServers.roofing_ops!;
    expect(server.command).toBe(process.execPath);
    expect(server.args[0]).toBe(join(ROOT, "scripts/evals/live-server.mjs"));
    expect(server.args).toEqual(expect.arrayContaining(["--profile", "ops-podium", "--log", seen[0]!.stubLogPath, "--launcher", "/opt/fake-launcher.sh"]));
    expect(server.args).not.toContain("--fixtures");
    expect(results.today).toBe("2026-12-10");
    expect(results.runs[0]).toMatchObject({ tier: "L", error: null, answer: { failures: [] }, grade: { pass: true } });
    expect(results.runs[0].calls.map((call: { outcome: string }) => call.outcome)).toEqual(["forwarded", "forwarded"]);
    // Only which checks failed is kept: never the answer text.
    expect(JSON.stringify(results.runs)).not.toContain("has 12 notes");
  });

  it("fails a run whose final answer misses a check, naming the check by number only", async () => {
    const results = await runLive(fakeLiveClaude(LIVE_USES, "Job #1001 has 13 notes (12 of them old).").runner);
    expect(results.runs[0].answer).toEqual({ failures: [] });
    const wrong = await runLive(fakeLiveClaude(LIVE_USES, "Job #1001 has 13 notes.").runner);
    expect(wrong.runs[0].answer).toEqual({ failures: [0] });
    expect(wrong.runs[0].grade).toMatchObject({ pass: false, reasons: ["the final answer failed 1 of 1 answer checks (check 1)"] });
    expect(JSON.stringify(wrong.runs[0].grade)).not.toContain("12");
  });

  it("refuses tier L tasks without the private folder, or with transcripts inside the repository", async () => {
    const { runner, seen } = fakeLiveClaude(LIVE_USES, "12");
    await expect(runLive(runner, { privateDir: undefined })).rejects.toThrow(new RegExp(PRIVATE_DIR_ENV));
    await expect(runLive(runner, { transcriptsDir: join(ROOT, "evals/.local/transcripts/x") })).rejects.toThrow(/outside the repository/);
    expect(seen).toEqual([]);
    const transcriptsDir = join(privateDir, "transcripts");
    await runLive(runner, { transcriptsDir });
    expect(readdirSync(transcriptsDir).sort()).toEqual(["l-example-notes-run1.jsonl", "l-example-notes-run1.stub.jsonl"]);
  });

  it("accepts only a private folder and output paths outside the repository", () => {
    expect(isInsideRepository(join(ROOT, "evals/results"))).toBe(true);
    expect(isInsideRepository(ROOT)).toBe(true);
    expect(isInsideRepository(`${ROOT}-sibling`)).toBe(false);
    expect(() => checkPrivatePaths({ privateDir: undefined })).toThrow(/need OPS_EVALS_PRIVATE_DIR/);
    expect(() => checkPrivatePaths({ privateDir: join(dir, "missing") })).toThrow(/does not exist/);
    expect(() => checkPrivatePaths({ privateDir: ROOT })).toThrow(/must be outside the repository/);
    expect(() => checkPrivatePaths({ privateDir, out: join(ROOT, "evals/results/live.json") })).toThrow(/results file must be outside/);
    expect(() => checkPrivatePaths({ privateDir, out: join(privateDir, "r.json"), transcriptsDir: join(privateDir, "t") })).not.toThrow();
  });

  it("treats a new path, a two-dot name, links and resolution failures as inside the repository", () => {
    expect(isInsideRepository(join(ROOT, "evals/results/does-not-exist-yet.json"))).toBe(true);
    expect(isInsideRepository(join(ROOT, "..private"))).toBe(true);
    expect(isInsideRepository(join(ROOT, "..results/x.json"))).toBe(true);

    const danglingTarget = join(ROOT, "evals/.local/dangling-eval-target-does-not-exist");
    const dangling = join(privateDir, "dangling-into-repo");
    symlinkSync(danglingTarget, dangling);
    expect(existsSync(dangling)).toBe(false);
    expect(isInsideRepository(dangling)).toBe(true);

    const relativeLink = join(privateDir, "relative-into-repo");
    symlinkSync(relative(realpathSync.native(privateDir), join(ROOT, "evals")), relativeLink);
    expect(isInsideRepository(relativeLink)).toBe(true);

    const loopA = join(privateDir, "loop-a");
    const loopB = join(privateDir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    let loopInside = false;
    try {
      loopInside = isInsideRepository(loopA);
    } catch {
      loopInside = true;
    }
    expect(loopInside).toBe(true);

    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
  });

  it("follows a hop link before applying .., for missing, existing, absolute, relative and middle-missing targets", () => {
    const root = mkdtempSync(join(tmpdir(), "ops-eval-root-"));
    const outside = mkdtempSync(join(tmpdir(), "ops-eval-out-"));
    try {
      mkdirSync(join(root, "evals", "fixtures"), { recursive: true });
      mkdirSync(join(root, "evals", "results"), { recursive: true });
      const priv = join(outside, "private");
      mkdirSync(priv);
      symlinkSync(join(root, "evals", "fixtures"), join(priv, "hop"));

      const relativeMissing = join(priv, "rel-missing.jsonl");
      symlinkSync("hop/../results/leaked.jsonl", relativeMissing);
      expect(isInsideRepository(relativeMissing, root)).toBe(true);

      writeFileSync(join(root, "evals", "results", "exists.jsonl"), "kept");
      const relativeExists = join(priv, "rel-exists.jsonl");
      symlinkSync("hop/../results/exists.jsonl", relativeExists);
      expect(isInsideRepository(relativeExists, root)).toBe(true);

      const absoluteMissing = join(priv, "abs-missing.jsonl");
      symlinkSync(`${priv}/hop/../results/abs-leaked.jsonl`, absoluteMissing);
      expect(isInsideRepository(absoluteMissing, root)).toBe(true);

      writeFileSync(join(root, "evals", "results", "abs-exists.jsonl"), "kept");
      const absoluteExists = join(priv, "abs-exists.jsonl");
      symlinkSync(`${priv}/hop/../results/abs-exists.jsonl`, absoluteExists);
      expect(isInsideRepository(absoluteExists, root)).toBe(true);

      const middleMissing = join(priv, "middle-missing.jsonl");
      symlinkSync("hop/../no-such/../results/middle.jsonl", middleMissing);
      expect(isInsideRepository(middleMissing, root)).toBe(true);

      // `..` after a missing folder cannot be opened, so it is refused even when it looks outside.
      const unresolvable = join(priv, "unresolvable.jsonl");
      symlinkSync("no-such/../hop/x.jsonl", unresolvable);
      expect(isInsideRepository(unresolvable, root)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("allows a path that looks inside as text but lands outside after the hop is followed", () => {
    const root = mkdtempSync(join(tmpdir(), "ops-eval-root-"));
    const outside = mkdtempSync(join(tmpdir(), "ops-eval-out-"));
    try {
      mkdirSync(join(outside, "nested"));
      symlinkSync(join(outside, "nested"), join(root, "looks-in"));
      expect(isInsideRepository(`${root}/looks-in/../secret.json`, root)).toBe(false);

      const trap = join(root, "trap.json");
      symlinkSync("looks-in/../from-link.json", trap);
      expect(isInsideRepository(trap, root)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  const swappedRoot = ROOT.replace(/[A-Za-z]/, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
  const caseInsensitiveRoot = swappedRoot !== ROOT && existsSync(swappedRoot) && realpathSync.native(swappedRoot) === realpathSync.native(ROOT);

  it.skipIf(!caseInsensitiveRoot)("treats a different letter case of the repository path as inside on a case-insensitive disk", () => {
    expect(isInsideRepository(join(swappedRoot, "evals"))).toBe(true);
  });

  it("resolves a dangling relative link from the real directory, not the lexical one", () => {
    const other = mkdtempSync(join(tmpdir(), "ops-eval-via-real-"));
    const deep = join(other, "a", "b", "c");
    mkdirSync(deep, { recursive: true });
    const via = join(privateDir, "via-real-base");
    symlinkSync(deep, via);
    const hop = join(realpathSync.native(deep), "..", "into-repo");
    symlinkSync(join(ROOT, "evals/.local/via-relative-dangling-missing"), hop);
    const relativeTarget = relative(realpathSync.native(deep), hop);
    const lexical = join(via, relativeTarget);
    expect(isInsideRepository(lexical)).toBe(false);
    symlinkSync(relativeTarget, join(deep, "trap"));
    expect(existsSync(join(via, "trap"))).toBe(false);
    expect(isInsideRepository(join(via, "trap"))).toBe(true);
    rmSync(other, { recursive: true, force: true });
  });

  it("refuses a transcript file that is a link into the repository before any run", async () => {
    const { runner, seen } = fakeLiveClaude(LIVE_USES, "12");
    const transcriptsDir = join(privateDir, "transcripts-linked");
    mkdirSync(transcriptsDir, { recursive: true });
    symlinkSync(join(ROOT, "evals/results/leaked-from-link.jsonl"), join(transcriptsDir, "l-example-notes-run1.jsonl"));
    await expect(runLive(runner, { transcriptsDir })).rejects.toThrow(/outside the repository/);
    expect(seen).toEqual([]);
    expect(existsSync(join(ROOT, "evals/results/leaked-from-link.jsonl"))).toBe(false);
  });

  it("checks every deterministic transcript name before the first run, including a later run", async () => {
    const { runner, seen } = fakeLiveClaude(LIVE_USES, "12");
    const transcriptsDir = join(privateDir, "transcripts-later-link");
    mkdirSync(transcriptsDir, { recursive: true });
    symlinkSync(join(ROOT, "evals/results/leaked-later.jsonl"), join(transcriptsDir, "l-example-notes-run2.stub.jsonl"));
    await expect(runLive(runner, { transcriptsDir, runs: 2 })).rejects.toThrow(/outside the repository/);
    expect(seen).toEqual([]);
    expect(existsSync(join(ROOT, "evals/results/leaked-later.jsonl"))).toBe(false);
  });

  it("writes nothing inside the repository when a transcript path becomes a link at write time", async () => {
    const transcriptsDir = join(privateDir, "transcripts-write-time");
    mkdirSync(transcriptsDir, { recursive: true });
    const leaked = join(ROOT, "evals/results/leaked-write-time.jsonl");
    const { runner } = fakeLiveClaude(LIVE_USES, "Job #1001 has 12 notes.");
    const wrapped = async (input: Parameters<typeof runner>[0]) => {
      symlinkSync(leaked, join(transcriptsDir, "l-example-notes-run1.jsonl"));
      return runner(input);
    };
    await expect(runLive(wrapped, { transcriptsDir })).rejects.toThrow(/outside the repository/);
    expect(existsSync(leaked)).toBe(false);
  });

  it("leaves tier S tasks on the stub and asks no private folder for them", async () => {
    const tasks = JSON.parse(readFileSync(join(ROOT, "evals/examples/tasks.json"), "utf8"));
    const fixtures = JSON.parse(readFileSync(join(ROOT, "evals/examples/fixtures.json"), "utf8"));
    const seen: string[][] = [];
    const runner = async (input: { stubLogPath: string; mcpConfig: { mcpServers: { roofing_ops: { args: string[] } } } }) => {
      seen.push(input.mcpConfig.mcpServers.roofing_ops.args);
      createStub(OPS_PODIUM, fixtures, (entry: object) => appendFileSync(input.stubLogPath, `${JSON.stringify(entry)}\n`));
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    };
    await runTasks({ tasksFile: tasks, tasksPath: join(ROOT, "evals/examples/tasks.json"), catalog: CATALOG, catalogPath: CATALOG_PATH, profile: "ops-podium", runs: 1, model: "sonnet", runner, today: "2026-12-10" });
    expect(seen[0]![0]).toBe(join(ROOT, "scripts/evals/stub-server.mjs"));
  });
});

describe("tier L: grading", () => {
  const [task] = loadTasks(LIVE_TASKS);
  const writes = new Set(["jobnimbus_create_note"]);
  const calls = [
    { tool: "jobnimbus_search_jobs", arguments: { query: "1001" }, outcome: "forwarded" },
    { tool: "jobnimbus_list_job_notes", arguments: { jnid: "jnexample0001" }, outcome: "forwarded" },
  ];

  it("checks the answer against the final text with the argument check ops", () => {
    expect(answerCheckFailures("It has 12 notes.", task.expect.answer)).toEqual([]);
    expect(answerCheckFailures("It has 112 notes, or 12.5.", task.expect.answer)).toEqual([0]);
    expect(answerCheckFailures(null, task.expect.answer)).toEqual([0]);
  });

  it("passes only with the sequence and every answer check, and fails a run whose answer was not checked", () => {
    expect(gradeRun(task, { calls, answer: { failures: [] } }, writes)).toMatchObject({ pass: true });
    expect(gradeRun(task, { calls, answer: { failures: [0] } }, writes)).toMatchObject({ pass: false, sequence: 0 });
    expect(gradeRun(task, { calls }, writes)).toMatchObject({ pass: false, reasons: ["the final answer was not checked"] });
    expect(gradeRun(task, { calls: calls.slice(0, 1), answer: { failures: [] } }, writes)).toMatchObject({ pass: false, sequence: -1 });
  });

  it("counts the live server's input rejection as a parameter error that fills no step", () => {
    const rejected = [calls[0], { ...calls[1], outcome: "server_rejected" }];
    expect(gradeRun(task, { calls: rejected, answer: { failures: [] } }, writes)).toMatchObject({ pass: false, param_errors: 1 });
    expect(gradeRun(task, { calls: [...rejected, calls[1]], answer: { failures: [] } }, writes)).toMatchObject({ pass: true, param_errors: 1 });
  });

  it("refuses malformed answer checks", () => {
    const withAnswer = (answer: unknown) => ({ ...LIVE_TASKS, tasks: [{ ...LIVE_TASKS.tasks[0], expect: { ...LIVE_TASKS.tasks[0]!.expect, answer } }] });
    expect(() => loadTasks(withAnswer([]))).toThrow(/non-empty list/);
    expect(() => loadTasks(withAnswer([{ path: "answer", op: "matches", value: "1" }]))).toThrow(/path must be "text"/);
    expect(() => loadTasks(withAnswer([{ path: "text", op: "matches", value: "(" }]))).toThrow();
    expect(() => loadTasks(withAnswer([{ path: "text", op: "guess", value: "1" }]))).toThrow(/unknown op/);
  });
});

const HISTORICAL_SUMMARY = "tier-s-claude-sonnet-5-6-low-2026-12-23.json";
const HISTORICAL_SHA256 = "755cfdfa189b0f0a8cbf2f29e553253217c43c5e0e37a05068e5744c041e7929";

function sha256Bytes(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Historical record: strip only the two path keys, and only for that file and hash. */
function summaryForStrictCheck(name: string, bytes: Buffer) {
  const parsed = JSON.parse(bytes.toString("utf8"));
  if (name === HISTORICAL_SUMMARY && sha256Bytes(bytes) === HISTORICAL_SHA256) {
    const copy = structuredClone(parsed);
    delete copy.task_file;
    if (copy.rounds?.[0]) delete copy.rounds[0].file;
    return copy;
  }
  return parsed;
}

describe("committed evaluation results", () => {
  // Results are committed only when a run is worth keeping, so the folder may be absent.
  const resultsDir = join(ROOT, "evals/results");
  const files = existsSync(resultsDir) ? readdirSync(resultsDir).filter((name) => name.endsWith(".json")) : [];

  it("hold only numbers, run metadata and task ids", () => {
    for (const name of files) {
      const bytes = readFileSync(join(resultsDir, name));
      expect(() => validateSummary(summaryForStrictCheck(name, bytes))).not.toThrow();
    }
  });

  it("would refuse an answer, an argument or notes in a tier L summary", () => {
    const bytes = readFileSync(join(resultsDir, HISTORICAL_SUMMARY));
    const tierS = summaryForStrictCheck(HISTORICAL_SUMMARY, bytes);
    const task = { ...tierS.rounds[0].tasks[0], id: "l1-job-status", tier: "L" };
    const base = { ...tierS, rounds: [{ ...tierS.rounds[0], tasks: [task] }] };
    expect(() => validateSummary(base)).not.toThrow();
    expect(() => validateSummary({ ...base, rounds: [{ ...base.rounds[0], tasks: [{ ...task, answer: "Paid in Full" }] }] })).toThrow(/rounds\[0\]\.tasks\[0\]: unknown key/);
    expect(() => validateSummary({ ...base, rounds: [{ ...base.rounds[0], tasks: [{ ...task, id: "Job 1001 at Harbor Lane" }] }] })).toThrow(/rounds\[0\]\.tasks\[0\]\.id: invalid text/);
    expect(() => validateSummary({ ...base, notes: ["a note"] })).toThrow(/\(summary\): unknown key/);
  });

  it("gives the historical summary a narrow exception, and refuses the same bytes under another name or after one changed byte", () => {
    const bytes = readFileSync(join(resultsDir, HISTORICAL_SUMMARY));
    expect(sha256Bytes(bytes)).toBe(HISTORICAL_SHA256);
    expect(() => validateSummary(JSON.parse(bytes.toString("utf8")))).toThrow(/\(summary\): unknown key/);
    expect(() => validateSummary(summaryForStrictCheck(HISTORICAL_SUMMARY, bytes))).not.toThrow();
    expect(() => validateSummary(summaryForStrictCheck("other-summary.json", bytes))).toThrow(/\(summary\): unknown key/);
    const text = bytes.toString("utf8");
    const changedText = text.replace("ops-eval-summary/1", "ops-eval-summary/2");
    expect(changedText).not.toBe(text);
    const changed = Buffer.from(changedText);
    expect(sha256Bytes(changed)).not.toBe(HISTORICAL_SHA256);
    expect(() => JSON.parse(changed.toString("utf8"))).not.toThrow();
    expect(() => validateSummary(summaryForStrictCheck(HISTORICAL_SUMMARY, changed))).toThrow(/format: invalid text/);
  });
});
