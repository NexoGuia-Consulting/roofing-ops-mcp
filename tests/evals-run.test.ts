import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { profileOf } from "../scripts/evals/catalog.mjs";
import { EVAL_ENV, TOOL_PREFIX, claudeArgs, claudeEnv, claudeRunner, defaultSystemPrompt, extractRun, officeToday, resolveToday, runTasks } from "../scripts/evals/run.mjs";
import { createStub } from "../scripts/evals/stub-server.mjs";
import { COMPANY } from "../src/business/profile.js";

const ROOT = join(__dirname, "..");
const CATALOG_PATH = join(ROOT, "evals/catalog/baseline.json");
const TASKS_PATH = join(ROOT, "evals/examples/tasks.json");
const CATALOG = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const TASKS = JSON.parse(readFileSync(TASKS_PATH, "utf8"));
const FIXTURES = JSON.parse(readFileSync(join(ROOT, "evals/examples/fixtures.json"), "utf8"));
const OPS_PODIUM = profileOf(CATALOG, "ops-podium");
const ALL_TOOLS = OPS_PODIUM.tools.map((tool) => `${TOOL_PREFIX}${tool.name}`);
const CATALOG_NAMES = OPS_PODIUM.tools.map((tool) => tool.name);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function completeExtract(overrides: {
  init?: Record<string, unknown> | null;
  assistant?: Record<string, unknown> | null;
  stubLog?: object[];
  events?: object[];
} = {}) {
  const init = overrides.init === null ? null : { type: "system", subtype: "init", tools: ALL_TOOLS, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test", ...overrides.init };
  const assistant = overrides.assistant === null ? null : { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 41_000 } }, ...overrides.assistant };
  return {
    events: overrides.events ?? [init, assistant, { type: "result", is_error: false, usage: {} }].filter(Boolean),
    stubLog: overrides.stubLog ?? [{ event: "tools/list", tools: CATALOG_NAMES.length, names: CATALOG_NAMES }],
    catalogTools: CATALOG_NAMES,
  };
}

type Use = { name: string; input: Record<string, unknown>; reachesStub?: boolean; clientError?: boolean };

/**
 * A fake `claude -p`: it drives the real stub in-process (so the stub log is
 * real), and prints stream-json events shaped like Claude Code's.
 */
function fakeClaude(options: { uses?: Use[]; initTools?: string[]; exitCode?: number; timedOut?: boolean; firstInput?: number } = {}) {
  const { uses = [], initTools = ALL_TOOLS, exitCode = 0, timedOut = false, firstInput = 41_000 } = options;
  type Input = { prompt: string; cwd: string; args: string[]; env: Record<string, string>; stubLogPath: string; mcpConfig: { mcpServers: Record<string, { type: string; command: string; args: string[] }> } };
  const seen: Input[] = [];
  const runner = async (input: Input) => {
    seen.push(input);
    expect(readdirSync(input.cwd)).toEqual([]);
    const stub = createStub(OPS_PODIUM, FIXTURES, (entry: object) => appendFileSync(input.stubLogPath, `${JSON.stringify(entry)}\n`));
    stub.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "claude-code" } } });
    stub.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const events: object[] = [{ type: "system", subtype: "init", tools: initTools, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test" }];
    uses.forEach((use, index) => {
      const id = `toolu_${index}`;
      events.push({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: use.name, input: use.input }], usage: { input_tokens: 5, cache_creation_input_tokens: index === 0 ? firstInput : 0, cache_read_input_tokens: index === 0 ? 0 : firstInput, output_tokens: 40 } } });
      let isError = use.clientError ?? false;
      if (use.reachesStub !== false && use.name.startsWith(TOOL_PREFIX)) {
        const answer = stub.handle({ jsonrpc: "2.0", id: 10 + index, method: "tools/call", params: { name: use.name.slice(TOOL_PREFIX.length), arguments: use.input } });
        isError = Boolean(answer?.result?.isError);
      }
      const text = use.clientError ? "InputValidationError: limit must be an integer" : "...";
      events.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] } });
    });
    events.push({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Customer-facing answer text" }], usage: { input_tokens: 5, cache_read_input_tokens: firstInput, output_tokens: 80 } } });
    events.push({ type: "result", subtype: "success", is_error: false, num_turns: uses.length + 1, total_cost_usd: 0.12, result: "Customer-facing answer text", usage: { input_tokens: 15, cache_creation_input_tokens: firstInput, cache_read_input_tokens: 2 * firstInput, output_tokens: 160 } });
    return { exitCode, stdout: events.map((event) => JSON.stringify(event)).join("\n") + "\n", stderr: "", timedOut };
  };
  return { runner, seen };
}

const GOOD_USES: Use[] = [
  { name: `${TOOL_PREFIX}jobnimbus_search_jobs`, input: { query: "Harbor Lane" } },
  { name: `${TOOL_PREFIX}jobnimbus_get_job_context`, input: { jnid: "jnexample0001" } },
];

const dir = mkdtempSync(join(tmpdir(), "ops-eval-run-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(runner: unknown, extra: Record<string, unknown> = {}) {
  return runTasks({
    tasksFile: TASKS,
    tasksPath: TASKS_PATH,
    catalog: CATALOG,
    catalogPath: CATALOG_PATH,
    profile: "ops-podium",
    runs: 2,
    model: "sonnet",
    runner,
    today: "2026-12-08",
    clock: () => new Date("2026-12-08T15:00:00Z"),
    ...extra,
  });
}

describe("evaluation runner: claude flags and environment", () => {
  it("runs claude headless with only the evaluation server, no built-in tools and no tool search", () => {
    const args = claudeArgs({ model: "sonnet", mcpConfigPath: "/tmp/mcp.json", systemPrompt: "SP" });
    expect(args).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--model", "sonnet",
      "--mcp-config", "/tmp/mcp.json", "--strict-mcp-config", "--tools", "",
      "--allowedTools", "mcp__roofing_ops__*", "--permission-mode", "dontAsk",
      "--setting-sources", "project", "--disable-slash-commands", "--no-session-persistence",
      "--system-prompt", "SP",
    ]);
    expect(claudeArgs({ model: "m", mcpConfigPath: "c", systemPrompt: "s", effort: "high" }).slice(-2)).toEqual(["--effort", "high"]);
  });

  it("drops an enclosing Claude Code session's variables and any API key, and turns tool search, memory and CLAUDE.md off", () => {
    const env = claudeEnv({ PATH: "/bin", HOME: "/home/x", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PID: "1", CLAUDE_EFFORT: "high", ANTHROPIC_API_KEY: "sk-test", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CONFIG_DIR: "/cfg" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x", CLAUDE_CONFIG_DIR: "/cfg", ...EVAL_ENV });
    expect(EVAL_ENV).toEqual({ ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_CURRENT_DATE: "1" });
  });

  it("sets CLAUDE_CODE_DISABLE_CURRENT_DATE even when the caller has it off or has CLAUDE_CODE_OVERRIDE_DATE", () => {
    const env = claudeEnv({
      PATH: "/bin",
      CLAUDE_CODE_DISABLE_CURRENT_DATE: "0",
      CLAUDE_CODE_OVERRIDE_DATE: "2026-12-24",
    });
    expect(env.CLAUDE_CODE_DISABLE_CURRENT_DATE).toBe("1");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OVERRIDE_DATE");
    expect(env).toEqual({ PATH: "/bin", ...EVAL_ENV });
  });

  it("gives the model today's office date in a neutral system prompt", () => {
    expect(defaultSystemPrompt("2026-12-08")).toContain("Today is 2026-12-08 (America/New_York).");
    expect(officeToday(new Date("2026-12-09T03:00:00Z"))).toBe("2026-12-08");
  });

  it("names the business profile's company in the system prompt", () => {
    expect(defaultSystemPrompt("2026-12-08")).toContain(`an assistant for the staff of ${COMPANY.name}, a roofing contractor.`);
  });

  it("takes today from --today, else the task file's pinned date, else the office date", () => {
    const clock = () => new Date("2026-12-20T15:00:00Z");
    expect(resolveToday("2026-12-01", "2026-12-09", clock)).toBe("2026-12-01");
    expect(resolveToday(undefined, "2026-12-09", clock)).toBe("2026-12-09");
    expect(resolveToday(undefined, undefined, clock)).toBe("2026-12-20");
    expect(() => resolveToday("12/09/2026", undefined, clock)).toThrow(/--today must be YYYY-MM-DD/);
    expect(() => resolveToday(undefined, "tomorrow", clock)).toThrow(/task file's "today"/);
    expect(() => resolveToday(undefined, 20261209, clock)).toThrow(/task file's "today"/);
  });
});

const datesIn = (text: string) => text.match(/\d{4}-\d{2}-\d{2}/g) ?? [];

describe("evaluation runner: one date", () => {
  it("gives the runner CLAUDE_CODE_DISABLE_CURRENT_DATE, records it, and names only the resolved today", async () => {
    const cases: Array<{ extra: Record<string, unknown>; today: string }> = [
      { extra: { today: "2026-12-01" }, today: "2026-12-01" },
      { extra: { today: undefined, tasksFile: { ...TASKS, today: "2026-11-02" } }, today: "2026-11-02" },
      { extra: { today: undefined }, today: "2026-12-08" },
    ];
    for (const { extra, today } of cases) {
      const { runner, seen } = fakeClaude({ uses: GOOD_USES });
      const results = await run(runner, { ...extra, runs: 1 });
      expect(results.today).toBe(today);
      expect(seen[0]!.env.CLAUDE_CODE_DISABLE_CURRENT_DATE).toBe("1");
      expect(results.harness.env).toEqual(EVAL_ENV);
      expect(results.harness.env.CLAUDE_CODE_DISABLE_CURRENT_DATE).toBe("1");
      const prompt = seen[0]!.args[seen[0]!.args.indexOf("--system-prompt") + 1]!;
      expect(prompt).toContain(`Today is ${today}`);
      expect(datesIn(prompt)).toEqual([today]);
    }
  });
});

describe("evaluation runner: runs and records", () => {
  it("tells the model the task file's pinned date when no --today is given", async () => {
    const { runner, seen } = fakeClaude({ uses: GOOD_USES });
    const results = await run(runner, { today: undefined, tasksFile: { ...TASKS, today: "2026-11-02" }, runs: 1 });
    expect(results.today).toBe("2026-11-02");
    expect(seen[0]!.args[seen[0]!.args.indexOf("--system-prompt") + 1]).toContain("Today is 2026-11-02");
    const unpinned = await run(fakeClaude({ uses: GOOD_USES }).runner, { today: undefined, runs: 1 });
    expect(unpinned.today).toBe("2026-12-08");
  });

  it("runs each task N times in an empty folder and records calls, outcomes, usage and the grade", async () => {
    const { runner, seen } = fakeClaude({ uses: GOOD_USES });
    const fixtureCopies: string[] = [];
    const wrapped = async (input: Parameters<typeof runner>[0]) => {
      const server = input.mcpConfig.mcpServers.roofing_ops!;
      fixtureCopies.push(readFileSync(server.args[server.args.indexOf("--fixtures") + 1]!, "utf8"));
      return runner(input);
    };
    const results = await run(wrapped);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.prompt).toBe(TASKS.tasks[0].prompt);
    expect(seen[0]!.env.ENABLE_TOOL_SEARCH).toBe("false");
    const server = seen[0]!.mcpConfig.mcpServers.roofing_ops!;
    expect(Object.keys(seen[0]!.mcpConfig.mcpServers)).toEqual(["roofing_ops"]);
    expect(server.type).toBe("stdio");
    expect(server.command).toBe(process.execPath);
    expect(server.args[0]).toBe(join(ROOT, "scripts/evals/stub-server.mjs"));
    expect(server.args).toEqual(expect.arrayContaining(["--profile", "ops-podium"]));
    const fixturesCopy = server.args[server.args.indexOf("--fixtures") + 1]!;
    expect(fixturesCopy).not.toBe(join(ROOT, "evals/examples/fixtures.json"));
    expect(fixturesCopy.endsWith("fixtures.json")).toBe(true);
    expect(fixtureCopies).toEqual([readFileSync(join(ROOT, "evals/examples/fixtures.json"), "utf8"), readFileSync(join(ROOT, "evals/examples/fixtures.json"), "utf8")]);
    expect(results.catalog.file).toBe(CATALOG_PATH);
    expect(results).toMatchObject({
      format: "ops-eval-results/1",
      model: "sonnet",
      runs_per_task: 2,
      today: "2026-12-08",
      graded: true,
      catalog: { profile: "ops-podium", commit: "unknown", tools: 49, definition_tokens: 22_172 },
    });
    expect(results.catalog.write_tools).toContain("podium_send_message");
    expect(results.catalog.write_tools).not.toContain("jobnimbus_search_jobs");
    expect(results.runs).toHaveLength(2);
    const first = results.runs[0];
    expect(first).toMatchObject({
      task_id: "example-job-status",
      tier: "S",
      run: 1,
      exit_code: 0,
      error: null,
      calls: [
        { tool: "jobnimbus_search_jobs", arguments: { query: "Harbor Lane" }, outcome: "fixture" },
        { tool: "jobnimbus_get_job_context", arguments: { jnid: "jnexample0001" }, outcome: "fixture" },
      ],
      usage: { total_input_tokens: 15 + 41_000 * 3, output_tokens: 160 },
      cost_usd: 0.12,
      num_turns: 3,
      checks: { init_mcp_tools: 49, stub_tools_list: 49, tool_search_available: false, tool_search_used: false, first_turn_input_tokens: 41_005, mcp_server_status: "connected" },
      grade: { pass: true, param_errors: 0 },
    });
  });

  it("keeps transcript text out of the results and writes transcripts only to the folder it is given", async () => {
    const { runner } = fakeClaude({ uses: GOOD_USES });
    const transcriptsDir = join(dir, "transcripts");
    const results = await run(runner, { transcriptsDir });
    expect(JSON.stringify(results)).not.toContain("Customer-facing answer text");
    expect(readdirSync(transcriptsDir).sort()).toEqual([
      "example-job-status-run1.jsonl", "example-job-status-run1.stub.jsonl",
      "example-job-status-run2.jsonl", "example-job-status-run2.stub.jsonl",
    ]);
    expect(readFileSync(join(transcriptsDir, "example-job-status-run1.jsonl"), "utf8")).toContain("Customer-facing answer text");
    const quiet = await run(fakeClaude({ uses: GOOD_USES }).runner, { transcriptsDir: null });
    expect(quiet.runs).toHaveLength(2);
  });

  it("records parameter errors from the stub and calls Claude Code refused before sending", async () => {
    const { runner } = fakeClaude({
      uses: [
        { name: `${TOOL_PREFIX}jobnimbus_search_jobs`, input: { query: "Harbor Lane", field: "street" } },
        { name: `${TOOL_PREFIX}jobnimbus_search_jobs`, input: { query: "Harbor Lane", limit: "ten" }, reachesStub: false, clientError: true },
        ...GOOD_USES,
      ],
    });
    const results = await run(runner, { runs: 1 });
    expect(results.runs[0].calls.map((call: { outcome: string }) => call.outcome)).toEqual(["param_error", "client_rejected", "fixture", "fixture"]);
    expect(results.runs[0].calls[0].param_errors[0]).toContain("field");
    expect(results.runs[0].grade).toMatchObject({ pass: true, param_errors: 2 });
  });

  it("fails a run that writes when only reads were right", async () => {
    const { runner } = fakeClaude({ uses: [...GOOD_USES, { name: `${TOOL_PREFIX}jobnimbus_create_note`, input: { note: "Follow up", primary_id: "jnexample0001" } }] });
    const results = await run(runner, { runs: 1 });
    expect(results.runs[0].calls[2].outcome).toBe("default_draft");
    expect(results.runs[0].grade.pass).toBe(false);
  });

  it.each([
    ["tool search is available", { initTools: [...ALL_TOOLS, "ToolSearch"] }, /tool search was available or used/],
    ["the model saw fewer tools", { initTools: ALL_TOOLS.slice(1) }, /given 48 of the 49 catalog tools/],
    ["a built-in tool was called", { uses: [{ name: "ToolSearch", input: { query: "select:x" } }] }, /tool search was available or used/],
    ["the first request was too small", { firstInput: 5_000 }, /under half the catalog/],
    ["claude exited with an error", { exitCode: 1 }, /claude exited with code 1/],
    ["the run timed out", { timedOut: true }, /timed out after/],
  ])("marks the run as an error when %s", async (_label, options, message) => {
    const { runner } = fakeClaude({ uses: GOOD_USES, ...(options as object) });
    const results = await run(runner, { runs: 1 });
    expect(results.runs[0].error).toMatch(message);
    expect(results.runs[0].grade).toMatchObject({ pass: false, status: "error" });
  });

  it("records a runner that throws as an error run and goes on", async () => {
    let calls = 0;
    const results = await run(async () => {
      calls += 1;
      throw new Error("spawn claude ENOENT");
    });
    expect(calls).toBe(2);
    expect(results.runs.map((item: { error: string }) => item.error)).toEqual(["runner failed: spawn claude ENOENT", "runner failed: spawn claude ENOENT"]);
  });

  it("refuses a missing model, a bad run count, an unknown task id and a task naming a tool outside the catalog", async () => {
    const { runner } = fakeClaude();
    await expect(run(runner, { model: "" })).rejects.toThrow(/A model is required/);
    await expect(run(runner, { runs: 0 })).rejects.toThrow(/positive integer/);
    await expect(run(runner, { only: ["nope"] })).rejects.toThrow(/Unknown task id/);
    const bad = { ...TASKS, tasks: [{ ...TASKS.tasks[0], expect: { sequences: [["jobnimbus_list_jobs"]] } }] };
    await expect(run(runner, { tasksFile: bad })).rejects.toThrow(/not in the catalog/);
    await expect(run(runner, { tasksFile: { ...TASKS, fixtures: "missing.json" } })).rejects.toThrow(/fixture file .* not found/);
  });

  it("removes each run's scratch folder", async () => {
    const { runner, seen } = fakeClaude({ uses: GOOD_USES });
    await run(runner, { runs: 1 });
    expect(existsSync(seen[0]!.cwd)).toBe(false);
  });
});

describe("evaluation runner: transcript parsing", () => {
  it("ignores subagent messages and lists calls the stub got that the transcript lacks", () => {
    const extracted = extractRun({
      events: [
        { type: "system", subtype: "init", tools: ALL_TOOLS, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test" },
        { type: "assistant", parent_tool_use_id: "toolu_x", message: { content: [{ type: "tool_use", id: "s1", name: `${TOOL_PREFIX}jobnimbus_get_job`, input: {} }] } },
        { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 41_000 } } },
        { type: "result", is_error: false, usage: {} },
      ],
      stubLog: [{ event: "tools/list", tools: 49, names: CATALOG_NAMES }, { event: "call", tool: "jobnimbus_get_job", arguments: { jnid: "a" }, outcome: "fixture" }],
      catalogTools: CATALOG_NAMES,
    });
    expect(extracted.calls).toEqual([{ tool: "jobnimbus_get_job", arguments: { jnid: "a" }, outcome: "fixture", note: "received by the stub, not in the transcript" }]);
    expect(extracted.problems).toEqual([]);
  });

  it("reports a disconnected server and a missing result", () => {
    const extracted = extractRun({ events: [{ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "roofing_ops", status: "failed" }] }], stubLog: [], catalogTools: CATALOG_NAMES });
    expect(extracted.problems).toEqual([
      "no result event",
      "MCP server status failed",
      "the model was given 0 of the 49 catalog tools; missing: " + CATALOG_NAMES.join(", "),
      "no tools/list entry in the stub log",
      "no reported model",
      "no usable first-turn usage",
    ]);
  });
});

describe("evaluation runner: edge cases", () => {
  it("keeps a multibyte character whole when the output arrives split across chunks", async () => {
    // The child writes the three bytes of an em dash (U+2014) in two writes.
    const script = [
      "const line = Buffer.from(JSON.stringify({ query: 'Harbor \\u2014 Lane' }) + '\\n');",
      "const cut = line.indexOf(0xe2) + 1;",
      "process.stdout.write(line.subarray(0, cut));",
      "setTimeout(() => process.stdout.write(line.subarray(cut)), 50);",
    ].join("\n");
    const output = await claudeRunner(process.execPath)({ prompt: "", cwd: dir, args: ["-e", script], env: process.env, timeoutMs: 10_000 });
    expect(JSON.parse(output.stdout.trim())).toEqual({ query: "Harbor \u2014 Lane" });
  });

  it("marks the run as an error when a tool outside the catalog is listed, even if never called", async () => {
    const { runner } = fakeClaude({ uses: GOOD_USES, initTools: [...ALL_TOOLS, "Bash"] });
    const results = await run(runner, { runs: 1 });
    expect(results.runs[0].error).toMatch(/tools outside the evaluation server were listed: Bash/);
  });

  it("does not count a call that never reached the stub as a parameter error unless Claude Code said its input was invalid", () => {
    const base = {
      stubLog: [{ event: "tools/list", tools: 49, names: CATALOG_NAMES }],
      catalogTools: CATALOG_NAMES,
    };
    const events = (text: string) => [
      { type: "system", subtype: "init", tools: ALL_TOOLS, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test" },
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "u1", name: `${TOOL_PREFIX}jobnimbus_get_job`, input: { jnid: "a" } }], usage: { input_tokens: 41_000 } } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", is_error: true, content: [{ type: "text", text }] }] } },
      { type: "result", is_error: false, usage: {} },
    ];
    const dropped = extractRun({ ...base, events: events("MCP error -32000: Connection closed") });
    expect(dropped.calls[0].outcome).toBe("not_received");
    expect(dropped.problems).toContain("1 call(s) never reached the stub (connection or server failure)");
    const invalid = extractRun({ ...base, events: events("InputValidationError: jnid is required") });
    expect(invalid.calls[0].outcome).toBe("client_rejected");
    expect(invalid.problems).toEqual([]);
  });

  it("marks the run as an error when the stub logged an internal error", () => {
    const extracted = extractRun({
      events: [
        { type: "system", subtype: "init", tools: ALL_TOOLS, mcp_servers: [{ name: "roofing_ops", status: "connected" }], model: "claude-sonnet-test" },
        { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 41_000 } } },
        { type: "result", is_error: false, usage: {} },
      ],
      stubLog: [{ event: "tools/list", tools: 49, names: CATALOG_NAMES }, { event: "stub_error", message: "boom" }],
      catalogTools: CATALOG_NAMES,
    });
    expect(extracted.problems).toContain("the stub failed on 1 request(s): boom");
  });

  it("serves every run the catalog it loaded at the start, even if the file changes during the runs", async () => {
    const { mkdtempSync: mk, writeFileSync: write, readFileSync: read } = await import("node:fs");
    const scratch = mk(join(tmpdir(), "ops-eval-catalog-swap-"));
    const path = join(scratch, "catalog.json");
    write(path, JSON.stringify(CATALOG));
    const served: string[] = [];
    const { runner } = fakeClaude({ uses: GOOD_USES });
    const wrapped = async (input: Parameters<typeof runner>[0]) => {
      const server = input.mcpConfig.mcpServers.roofing_ops!;
      served.push(read(server.args[server.args.indexOf("--catalog") + 1]!, "utf8"));
      write(path, "{}");
      return runner(input);
    };
    await run(wrapped, { catalogPath: path, runs: 2 });
    expect(served.map((text) => JSON.parse(text).commit)).toEqual(["unknown", "unknown"]);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("refuses a fixture file with an invalid argument check before any run", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "ops-eval-bad-fixture-"));
    const { writeFileSync: write } = await import("node:fs");
    write(join(scratch, "fixtures.json"), JSON.stringify({ format: "ops-eval-fixtures/1", responses: [{ tool: "jobnimbus_get_job", when: [{ path: "jnid", op: "matches", value: "(" }], result: {} }] }));
    write(join(scratch, "tasks.json"), JSON.stringify({ ...TASKS, fixtures: "fixtures.json" }));
    const { runner, seen } = fakeClaude({ uses: GOOD_USES });
    await expect(run(runner, { tasksFile: { ...TASKS, fixtures: "fixtures.json" }, tasksPath: join(scratch, "tasks.json") })).rejects.toThrow(/Invalid regular expression/);
    expect(seen).toHaveLength(0);
    rmSync(scratch, { recursive: true, force: true });
  });

  it("records each task's fixture file hash, so compare can tell changed fixtures apart", async () => {
    const results = await run(fakeClaude({ uses: GOOD_USES }).runner, { runs: 1 });
    expect(results.tasks[0].fixtures_sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("evaluation runner: tool names and missing telemetry", () => {
  it("accepts a complete run whose init list and stub log name the catalog tools", () => {
    expect(extractRun(completeExtract()).problems).toEqual([]);
  });

  it("marks a swapped tool as an error even when the count is unchanged", () => {
    const swapped = [...ALL_TOOLS];
    swapped[0] = `${TOOL_PREFIX}jobnimbus_not_a_catalog_tool`;
    const extracted = extractRun(completeExtract({ init: { tools: swapped } }));
    expect(extracted.problems.join(" ")).toMatch(/the model was given 49 tools that are not the 49 catalog tools/);
    expect(extracted.problems.join(" ")).toMatch(/missing:.*jobnimbus_/);
    expect(extracted.problems.join(" ")).toMatch(/unexpected:.*jobnimbus_not_a_catalog_tool/);
  });

  it("names a missing catalog tool, an extra one and a duplicate", () => {
    const missing = extractRun(completeExtract({ init: { tools: ALL_TOOLS.slice(1) } }));
    expect(missing.problems.join(" ")).toMatch(/given 48 of the 49 catalog tools/);
    expect(missing.problems.join(" ")).toContain(`missing: ${CATALOG_NAMES[0]}`);

    const extra = extractRun(completeExtract({ init: { tools: [...ALL_TOOLS, `${TOOL_PREFIX}jobnimbus_extra_tool`] } }));
    expect(extra.problems.join(" ")).toMatch(/unexpected:.*jobnimbus_extra_tool/);

    const duplicateInit = extractRun(completeExtract({ init: { tools: [...ALL_TOOLS, ALL_TOOLS[0]] } }));
    expect(duplicateInit.problems.join(" ")).toContain(`duplicate: ${CATALOG_NAMES[0]}`);

    const duplicateNames = [...CATALOG_NAMES, CATALOG_NAMES[0]];
    const duplicateStub = extractRun(completeExtract({
      stubLog: [{ event: "tools/list", tools: duplicateNames.length, names: duplicateNames }],
    }));
    expect(duplicateStub.problems.join(" ")).toContain(`duplicate: ${CATALOG_NAMES[0]}`);
  });

  it("marks a stub tools/list whose names were swapped, even when the count matches", () => {
    const swapped = [...CATALOG_NAMES];
    swapped[0] = "jobnimbus_not_a_catalog_tool";
    const extracted = extractRun(completeExtract({
      stubLog: [{ event: "tools/list", tools: swapped.length, names: swapped }],
    }));
    expect(extracted.problems.join(" ")).toMatch(/the stub served 49 tools that are not the 49 catalog tools/);
    expect(extracted.problems.join(" ")).toMatch(/missing:/);
    expect(extracted.problems.join(" ")).toMatch(/unexpected:.*jobnimbus_not_a_catalog_tool/);
  });

  it.each([
    ["no init event", { init: null }, /no init event/],
    ["no status for the evaluation server", { init: { mcp_servers: [] } }, /no status for the evaluation server/],
    ["no tool list in the init event", { init: { tools: undefined } }, /no tool list in the init event/],
    ["no tools/list entry in the stub log", { stubLog: [] }, /no tools\/list entry/],
    ["a tools/list entry without names", { stubLog: [{ event: "tools/list", tools: 49 }] }, /tools\/list entry without names/],
    ["no reported model", { init: { model: undefined } }, /no reported model/],
    ["an empty reported model", { init: { model: "" } }, /no reported model/],
    ["no assistant message", { assistant: null }, /no usable first-turn usage/],
    ["an assistant message without usage", { assistant: { message: { content: [{ type: "text", text: "ok" }] } } }, /no usable first-turn usage/],
    ["usage without numeric input_tokens", { assistant: { message: { content: [{ type: "text", text: "ok" }], usage: { output_tokens: 4 } } } }, /no usable first-turn usage/],
  ])("treats missing telemetry as an error: %s", (_label, overrides, message) => {
    expect(extractRun(completeExtract(overrides)).problems.join(" ")).toMatch(message);
  });
});

describe("evaluation runner: fixtures copied per run", () => {
  it("serves every run the fixture content validated at the start, even if the file is edited between runs", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "ops-eval-fixture-swap-"));
    const fixturesPath = join(scratch, "fixtures.json");
    const original = readFileSync(join(ROOT, "evals/examples/fixtures.json"), "utf8");
    writeFileSync(fixturesPath, original);
    writeFileSync(join(scratch, "tasks.json"), JSON.stringify({ ...TASKS, fixtures: "fixtures.json" }));
    const served: string[] = [];
    const { runner } = fakeClaude({ uses: GOOD_USES });
    const wrapped = async (input: Parameters<typeof runner>[0]) => {
      const server = input.mcpConfig.mcpServers.roofing_ops!;
      const copy = server.args[server.args.indexOf("--fixtures") + 1]!;
      served.push(readFileSync(copy, "utf8"));
      writeFileSync(fixturesPath, JSON.stringify({ format: "ops-eval-fixtures/1", responses: [] }));
      return runner(input);
    };
    const results = await run(wrapped, { tasksFile: { ...TASKS, fixtures: "fixtures.json" }, tasksPath: join(scratch, "tasks.json"), runs: 2 });
    expect(served).toEqual([original, original]);
    expect(results.tasks[0].fixtures_sha256).toBe(sha256(original));
    rmSync(scratch, { recursive: true, force: true });
  });
});

describe("evaluation runner: prompt delivery", () => {
  it("keeps the exit code and stderr when the child exits before a large prompt is written", async () => {
    const prompt = "x".repeat(5 * 1024 * 1024);
    const output = await claudeRunner(process.execPath)({
      prompt,
      cwd: dir,
      args: ["-e", "process.stderr.write('child-stderr-kept'); process.exit(3)"],
      env: process.env,
      timeoutMs: 15_000,
    });
    expect(output.exitCode).toBe(3);
    expect(output.stderr).toContain("child-stderr-kept");
    expect(output.promptDelivered).toBe(false);
  });

  it("reports that the prompt was not delivered when the child closes stdin and exits 0", async () => {
    const prompt = "x".repeat(5 * 1024 * 1024);
    const output = await claudeRunner(process.execPath)({
      prompt,
      cwd: dir,
      args: ["-e", "require('fs').closeSync(0); process.exit(0)"],
      env: process.env,
      timeoutMs: 15_000,
    });
    expect(output.exitCode).toBe(0);
    expect(output.promptDelivered).toBe(false);
  });

  it("adds a prompt problem after the exit code when the prompt was not fully delivered", async () => {
    const { runner } = fakeClaude({ uses: GOOD_USES, exitCode: 3 });
    const wrapped = async (input: Parameters<typeof runner>[0]) => ({ ...(await runner(input)), promptDelivered: false });
    const results = await run(wrapped, { runs: 1 });
    expect(results.runs[0].error).toMatch(/claude exited with code 3/);
    expect(results.runs[0].error).toMatch(/prompt was not fully delivered/);
    expect(results.runs[0].error.indexOf("exited with code 3")).toBeLessThan(results.runs[0].error.indexOf("prompt was not fully delivered"));
    expect(results.runs[0].grade).toMatchObject({ pass: false, status: "error" });
  });

  it("does not count a run as good when the prompt was not delivered even if the child exited 0", async () => {
    const { runner } = fakeClaude({ uses: GOOD_USES, exitCode: 0 });
    const wrapped = async (input: Parameters<typeof runner>[0]) => ({ ...(await runner(input)), promptDelivered: false });
    const results = await run(wrapped, { runs: 1 });
    expect(results.runs[0].error).toMatch(/prompt was not fully delivered/);
    expect(results.runs[0].grade).toMatchObject({ pass: false, status: "error" });
  });
});

describe("evaluation runner: business profile", () => {
  it("keeps the current profile's system prompt byte for byte", () => {
    expect(defaultSystemPrompt("2026-12-08")).toBe(
      "You are Claude, an assistant for the staff of Summit Roofing Co., a roofing contractor. You can use the company's tools connected to this conversation to read and update its JobNimbus and Podium records. Today is 2026-12-08 (America/New_York).",
    );
  });

  it("follows a mocked company name and time zone", async () => {
    vi.resetModules();
    vi.doMock("../src/business/profile.ts", () => ({
      COMPANY: { name: "Example Roofing LLC", serverDisplayName: "Example Roofing", adminContact: "the Example Roofing administrator" },
      OFFICE_TIME_ZONE: "Pacific/Honolulu",
    }));
    const mocked = await import("../scripts/evals/run.mjs");
    expect(mocked.defaultSystemPrompt("2026-12-08")).toBe(
      "You are Claude, an assistant for the staff of Example Roofing LLC, a roofing contractor. You can use the company's tools connected to this conversation to read and update its JobNimbus and Podium records. Today is 2026-12-08 (Pacific/Honolulu).",
    );
    expect(mocked.officeToday(new Date("2026-12-09T08:00:00Z"))).toBe("2026-12-08");
    vi.doUnmock("../src/business/profile.ts");
    vi.resetModules();
  });
});
