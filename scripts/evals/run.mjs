// Runs a task file N times per task against a model, through `claude -p`
// (Claude Code headless), with the evaluation stub as the
// only MCP server. Records per run: the tool calls and their arguments, how
// the stub answered each (parameter errors included), token usage, cost, turns
// and wall time. The results file holds no transcript text; transcripts go to
// a git-ignored local folder; tier L transcripts and results hold customer
// data, so they go to the private folder instead (below).
//
//   pnpm eval:run -- --tasks <tasks.json> --model <model> [--catalog <catalog.json>]
//     [--profile ops-podium] [--runs 3] [--out <results.json>] [--only id,id]
//     [--today YYYY-MM-DD] [--timeout-ms 300000] [--effort <level>]
//     [--transcripts-dir <dir> | --no-transcripts] [--system-prompt-file <file>]
//     [--claude <path to claude>] [--launcher <script>]  (tier L: the Keychain launcher)
//
// Without --catalog it dumps the catalog of the current code first (tsx).
//
// Tier L tasks run against scripts/evals/live-server.mjs instead
// of the stub: the same catalog, reads forwarded to the local read-only server,
// writes stubbed. They need OPS_EVALS_PRIVATE_DIR (the private folder,
// outside the clone): results and transcripts default to it, and a results
// file, transcript folder or private folder inside the repository is refused.
// The exact `claude` flags and environment are in evals/README.md and in
// claudeArgs() and claudeEnv() below; every results file records them.
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANY, OFFICE_TIME_ZONE } from "../../src/business/profile.ts";
import { countsAsWrite, profileOf } from "./catalog.mjs";
import { measureCatalog } from "./catalog-size.mjs";
import { answerCheckFailures, gradeResults, loadTasks } from "./grade.mjs";
import { loadFixtures } from "./stub-server.mjs";

export const RESULTS_FORMAT = "ops-eval-results/1";
export const SERVER_NAME = "roofing_ops";
export const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STUB = join(ROOT, "scripts", "evals", "stub-server.mjs");
const LIVE = join(ROOT, "scripts", "evals", "live-server.mjs");
export const PRIVATE_DIR_ENV = "OPS_EVALS_PRIVATE_DIR";

/**
 * Resolves a path one component at a time: follow a link when it is met, and
 * apply `..` to the real folder reached so far. A missing tail is joined onto
 * that folder. A loop or any other resolution failure throws, so the caller
 * can fail closed.
 */
function resolvePath(path, depth = 0) {
  if (depth > 40) throw new Error("path resolution loop");
  const parts = isAbsolute(path) ? path.split(sep).slice(1) : path.split(sep);
  let current = isAbsolute(path) ? sep : realpathSync.native(".");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = current === sep ? `${sep}${part}` : join(current, part);
    let stats;
    try {
      stats = lstatSync(next);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const missing = parts.slice(i).filter((item) => item !== "" && item !== ".");
        // The system cannot open `..` after a folder that does not exist.
        if (missing.includes("..")) throw new Error("path cannot be resolved");
        return join(current, ...missing);
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      const target = readlinkSync(next);
      const rest = parts.slice(i + 1).join(sep);
      const followed = isAbsolute(target) ? target : `${current}${sep}${target}`;
      return resolvePath(rest ? `${followed}${sep}${rest}` : followed, depth + 1);
    }
    current = realpathSync.native(next);
  }
  return current;
}

/** Whether a path is the repository or inside it. */
export function isInsideRepository(path, root = ROOT) {
  try {
    const realRoot = realpathSync.native(root);
    const rel = relative(realRoot, resolvePath(path));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  } catch {
    return true;
  }
}

export class PrivatePathError extends Error {
  constructor(message) {
    super(message);
    this.name = "PrivatePathError";
  }
}

function refuseIfInside(path, message, root = ROOT) {
  if (path && isInsideRepository(path, root)) throw new PrivatePathError(message);
}

/**
 * Where a tier L run may write. Tier L results and transcripts hold customer
 * data: they go to the private folder (OPS_EVALS_PRIVATE_DIR), which must be
 * outside the repository, and any path given must be outside it too.
 * @param {{ privateDir?: string, out?: string, transcriptsDir?: string | null }} paths
 * @param {string} [root]
 */
export function checkPrivatePaths({ privateDir, out, transcriptsDir }, root = ROOT) {
  if (!privateDir) throw new Error(`Tier L tasks need ${PRIVATE_DIR_ENV}: the private folder outside the repository (evals/README.md)`);
  if (!existsSync(privateDir)) throw new Error(`${PRIVATE_DIR_ENV} (${privateDir}) does not exist`);
  refuseIfInside(privateDir, `${PRIVATE_DIR_ENV} must be outside the repository`, root);
  refuseIfInside(out, "A tier L results file must be outside the repository (it holds customer data)", root);
  refuseIfInside(transcriptsDir, "Tier L transcripts must be outside the repository (they hold customer data)", root);
}

/**
 * Replaces Claude Code's coding-agent system prompt, so the model meets the
 * tools as a general assistant, not as a coding agent. The same
 * text on both sides of every comparison; results record its sha256.
 */
export function defaultSystemPrompt(today) {
  return [
    `You are Claude, an assistant for the staff of ${COMPANY.name}, a roofing contractor.`,
    "You can use the company's tools connected to this conversation to read and update its JobNimbus and Podium records.",
    `Today is ${today} (${OFFICE_TIME_ZONE}).`,
  ].join(" ");
}

/** The office date, YYYY-MM-DD. */
export const officeToday = (now = new Date()) => now.toLocaleDateString("en-CA", { timeZone: OFFICE_TIME_ZONE });

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The date the model is told is today: --today, else the task file's `today`
 * (a task set whose requests name dates pins it, so the same requests mean
 * the same days whenever they run), else today's office date.
 * @param {string | undefined} given --today
 * @param {unknown} fromTasks the task file's `today`
 * @param {() => Date} [clock]
 * @returns {string}
 */
export function resolveToday(given, fromTasks, clock = () => new Date()) {
  if (given !== undefined) {
    if (!DATE.test(given)) throw new Error(`--today must be YYYY-MM-DD, got "${given}"`);
    return given;
  }
  if (fromTasks !== undefined) {
    if (typeof fromTasks !== "string" || !DATE.test(fromTasks)) throw new Error(`The task file's "today" must be YYYY-MM-DD, got ${JSON.stringify(fromTasks)}`);
    return fromTasks;
  }
  return officeToday(clock());
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const canonicalJson = (value) => JSON.stringify(canonical(value));

/**
 * The `claude` arguments for one run. The prompt goes on stdin, because
 * `--tools` and `--allowedTools` take several values and would swallow it.
 * @param {{ model: string, mcpConfigPath: string, systemPrompt: string, effort?: string }} options
 * @returns {string[]}
 */
export function claudeArgs({ model, mcpConfigPath, systemPrompt, effort }) {
  return [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--model", model,
    "--mcp-config", mcpConfigPath,
    "--strict-mcp-config",
    "--tools", "",
    "--allowedTools", `${TOOL_PREFIX}*`,
    "--permission-mode", "dontAsk",
    "--setting-sources", "project",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt", systemPrompt,
    ...(effort ? ["--effort", effort] : []),
  ];
}

/** Variables set for every run (documented in evals/README.md). */
export const EVAL_ENV = {
  ENABLE_TOOL_SEARCH: "false",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  // Claude Code adds "Today's date is <real date>." in an environment block
  // that --system-prompt does not replace. This removes that line so the only
  // date is the system prompt's.
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1",
};

/**
 * The environment for one run: the caller's, without the variables of an
 * enclosing Claude Code session or an API key (runs use the operator's Claude plan,
 * not a model API key), plus EVAL_ENV.
 */
export function claudeEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (key === "CLAUDECODE" || key === "CLAUDE_PID" || key === "CLAUDE_EFFORT" || key.startsWith("CLAUDE_CODE_")) continue;
    if (key === "ANTHROPIC_API_KEY" || key === "ANTHROPIC_AUTH_TOKEN") continue;
    env[key] = value;
  }
  return { ...env, ...EVAL_ENV };
}

/**
 * The real runner: spawns `claude -p` in the run's empty folder.
 * @returns {(input: { prompt: string, cwd: string, args: string[], env: object, timeoutMs: number }) => Promise<{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean, promptDelivered: boolean }>}
 */
export function claudeRunner(claudePath = "claude") {
  return ({ prompt, cwd, args, env, timeoutMs }) => new Promise((resolvePromise, reject) => {
    const child = spawn(claudePath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let promptDelivered = false;
    let stdinFailed = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    }, timeoutMs);
    // Decode as one stream, so a character split across two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    // The child may exit before the prompt is written; keep that EPIPE from
    // becoming an unhandled error, and record that the prompt was not delivered.
    child.stdin.on("error", () => { stdinFailed = true; });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ exitCode, stdout, stderr, timedOut, promptDelivered: promptDelivered && !stdinFailed });
    });
    child.stdin.end(prompt, (error) => {
      if (!error && !stdinFailed) promptDelivered = true;
    });
  });
}

/** Parses stream-json output; lines that are not JSON are counted, not fatal. */
export function parseStreamJson(text) {
  const events = [];
  let unparsed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      unparsed += 1;
    }
  }
  return { events, unparsed };
}

/** What Claude Code says when it refuses a tool call's input before sending it. */
const INVALID_INPUT = /input ?validation|invalid (input|argument|param)|does not match (the )?schema/i;

/** A tool_result's text, whether its content is a string or a list of blocks. */
function resultText(block) {
  if (typeof block?.content === "string") return block.content;
  if (Array.isArray(block?.content)) return block.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ");
  return "";
}

/** Parses the stub's JSONL log. */
export function parseStubLog(text) {
  return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

/**
 * Turns one run's transcript and stub log into a run record (no transcript
 * text). Calls follow the order the model made them; each gets the stub's
 * outcome, or "client_rejected" when Claude Code refused it as invalid input
 * before it reached the stub. A call that never reached the stub for any other
 * reason ("not_received": a dropped connection, a timeout) makes the run an
 * error, so a harness failure is never scored as the model's parameter error.
 * @param {{ events: any[], stubLog: any[], catalogTools: string[], definitionTokens?: number }} input
 * @returns {any}
 */
export function extractRun({ events, stubLog, catalogTools, definitionTokens = 0 }) {
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  const result = [...events].reverse().find((event) => event.type === "result");
  const assistant = events.filter((event) => event.type === "assistant" && !event.parent_tool_use_id);
  const toolUses = assistant.flatMap((event) => (event.message?.content ?? []).filter((block) => block.type === "tool_use"));
  const toolResults = new Map(events
    .filter((event) => event.type === "user")
    .flatMap((event) => (Array.isArray(event.message?.content) ? event.message.content : []))
    .filter((block) => block.type === "tool_result")
    .map((block) => [block.tool_use_id, block]));

  const stubCalls = stubLog.filter((entry) => entry.event === "call");
  const used = new Set();
  const calls = [];
  const otherToolUses = [];
  for (const use of toolUses) {
    if (typeof use.name !== "string" || !use.name.startsWith(TOOL_PREFIX)) {
      otherToolUses.push(use.name);
      continue;
    }
    const tool = use.name.slice(TOOL_PREFIX.length);
    const args = use.input ?? {};
    const index = stubCalls.findIndex((entry, i) => !used.has(i) && entry.tool === tool && canonicalJson(entry.arguments ?? {}) === canonicalJson(args));
    if (index >= 0) {
      used.add(index);
      const entry = stubCalls[index];
      calls.push({ tool, arguments: args, outcome: entry.outcome, ...(entry.param_errors ? { param_errors: entry.param_errors } : {}) });
    } else {
      const answer = toolResults.get(use.id);
      const rejectedAsInvalid = answer?.is_error === true && INVALID_INPUT.test(resultText(answer));
      calls.push({ tool, arguments: args, outcome: rejectedAsInvalid ? "client_rejected" : "not_received" });
    }
  }
  stubCalls.forEach((entry, i) => {
    if (!used.has(i)) calls.push({ tool: entry.tool, arguments: entry.arguments ?? {}, outcome: entry.outcome, note: "received by the stub, not in the transcript" });
  });

  const initTools = Array.isArray(init?.tools) ? init.tools : [];
  const listed = stubLog.filter((entry) => entry.event === "tools/list");
  const firstUsage = assistant[0]?.message?.usage;
  const usage = result?.usage ?? {};
  const totalInput = (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  const initMcpNames = initTools.filter((name) => typeof name === "string" && name.startsWith(TOOL_PREFIX)).map((name) => name.slice(TOOL_PREFIX.length));
  const lastListed = listed.length ? listed[listed.length - 1] : null;
  const checks = {
    model_reported: typeof init?.model === "string" && init.model !== "" ? init.model : null,
    mcp_server_status: init?.mcp_servers?.find((server) => server.name === SERVER_NAME)?.status ?? null,
    init_mcp_tools: initMcpNames.length,
    init_other_tools: initTools.filter((name) => typeof name !== "string" || !name.startsWith(TOOL_PREFIX)),
    stub_tools_list: lastListed ? (Array.isArray(lastListed.names) ? lastListed.names.length : lastListed.tools ?? null) : null,
    tool_search_available: initTools.includes("ToolSearch"),
    tool_search_used: otherToolUses.some((name) => /tool.?search/i.test(name ?? "")),
    other_tool_uses: otherToolUses,
    first_turn_input_tokens: firstUsage && typeof firstUsage.input_tokens === "number"
      ? firstUsage.input_tokens + (firstUsage.cache_creation_input_tokens ?? 0) + (firstUsage.cache_read_input_tokens ?? 0)
      : null,
  };
  const problems = [];
  if (!init) problems.push("no init event");
  if (!result) problems.push("no result event");
  if (init && checks.mcp_server_status === null) problems.push("no status for the evaluation server");
  else if (checks.mcp_server_status !== null && checks.mcp_server_status !== "connected") problems.push(`MCP server status ${checks.mcp_server_status}`);
  if (init && !Array.isArray(init.tools)) problems.push("no tool list in the init event");
  else if (init) {
    const mismatch = toolNameProblem(initMcpNames, catalogTools, "model");
    if (mismatch) problems.push(mismatch);
  }
  if (listed.length === 0) problems.push("no tools/list entry in the stub log");
  for (const entry of listed) {
    if (!Array.isArray(entry.names)) {
      problems.push("a tools/list entry without names");
      continue;
    }
    const mismatch = toolNameProblem(entry.names, catalogTools, "stub");
    if (mismatch) problems.push(mismatch);
  }
  if (init && (typeof init.model !== "string" || init.model === "")) problems.push("no reported model");
  if (!assistant[0] || !firstUsage || typeof firstUsage.input_tokens !== "number") problems.push("no usable first-turn usage");
  else if (checks.first_turn_input_tokens < definitionTokens / 2) {
    problems.push(`the first request had ${checks.first_turn_input_tokens} input tokens, under half the catalog's ${definitionTokens}; the definitions may have been deferred`);
  }
  if (checks.tool_search_available || checks.tool_search_used) problems.push("tool search was available or used; the run does not represent clients that load the whole catalog");
  if (init && checks.init_other_tools.length > 0) problems.push(`tools outside the evaluation server were listed: ${checks.init_other_tools.join(", ")}`);
  const notReceived = calls.filter((call) => call.outcome === "not_received").length;
  if (notReceived > 0) problems.push(`${notReceived} call(s) never reached the stub (connection or server failure)`);
  const stubErrors = stubLog.filter((entry) => entry.event === "stub_error");
  if (stubErrors.length > 0) problems.push(`the stub failed on ${stubErrors.length} request(s): ${stubErrors.map((entry) => entry.message).join("; ")}`);
  if (checks.other_tool_uses.length > 0) problems.push(`tools outside the evaluation server were called: ${checks.other_tool_uses.join(", ")}`);
  if (result?.is_error) problems.push(`claude reported an error result (${result.subtype ?? "unknown"})`);
  return {
    calls,
    usage: {
      input_tokens: usage.input_tokens ?? null,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? null,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? null,
      total_input_tokens: result ? totalInput : null,
      output_tokens: usage.output_tokens ?? null,
    },
    cost_usd: result?.total_cost_usd ?? null,
    num_turns: result?.num_turns ?? null,
    checks,
    problems,
    finalText: typeof result?.result === "string" ? result.result : null,
  };
}

/** The installed `claude` version, or null. */
export function claudeVersion(claudePath = "claude") {
  try {
    return execFileSync(claudePath, ["--version"], { encoding: "utf8", env: claudeEnv() }).trim();
  } catch {
    return null;
  }
}

const safeName = (text) => text.replace(/[^A-Za-z0-9._-]+/g, "_");

/** Counts names; a mismatch names whose list it is, then missing, unexpected and duplicate tools. */
function toolNameProblem(actual, expected, whose) {
  const count = (names) => {
    const map = new Map();
    for (const name of names) map.set(name, (map.get(name) ?? 0) + 1);
    return map;
  };
  const got = count(actual);
  const want = count(expected);
  const missing = [];
  const unexpected = [];
  const duplicate = [];
  for (const [name, n] of want) {
    const seen = got.get(name) ?? 0;
    if (seen < n) missing.push(name);
    if (seen > n) duplicate.push(name);
  }
  for (const [name, n] of got) if (!want.has(name) && n > 0) unexpected.push(name);
  if (missing.length === 0 && unexpected.length === 0 && duplicate.length === 0) return null;
  const head = whose === "model"
    ? (actual.length !== expected.length
      ? `the model was given ${actual.length} of the ${expected.length} catalog tools`
      : `the model was given ${actual.length} tools that are not the ${expected.length} catalog tools`)
    : (actual.length !== expected.length
      ? `the stub served ${actual.length} tools`
      : `the stub served ${actual.length} tools that are not the ${expected.length} catalog tools`);
  const parts = [head];
  if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
  if (unexpected.length) parts.push(`unexpected: ${unexpected.join(", ")}`);
  if (duplicate.length) parts.push(`duplicate: ${duplicate.join(", ")}`);
  return parts.join("; ");
}

function transcriptRunPaths(transcriptsDir, taskId, run) {
  const stem = join(transcriptsDir, `${safeName(taskId)}-run${run}`);
  return { jsonl: `${stem}.jsonl`, stub: `${stem}.stub.jsonl`, stderr: `${stem}.stderr.txt` };
}

function transcriptPaths(transcriptsDir, tasks, runs) {
  const paths = [];
  for (const task of tasks) {
    for (let run = 1; run <= runs; run += 1) {
      const files = transcriptRunPaths(transcriptsDir, task.id, run);
      paths.push(files.jsonl, files.stub, files.stderr);
    }
  }
  return paths;
}

function assertTranscriptsOutside(transcriptsDir, tasks, runs) {
  if (!transcriptsDir) return;
  for (const path of transcriptPaths(transcriptsDir, tasks, runs)) {
    refuseIfInside(path, "Tier L transcripts must be outside the repository (they hold customer data)");
  }
}

/**
 * Runs every task `runs` times and returns the results object (graded).
 * @param {object} options
 * @param {object} options.tasksFile parsed task file
 * @param {string} options.tasksPath where the task file is (fixtures paths are relative to it)
 * @param {object} options.catalog parsed catalog file
 * @param {string} options.catalogPath
 * @param {string} options.profile
 * @param {number} options.runs
 * @param {string} options.model
 * @param {any} options.runner claudeRunner() or a fake with the same shape
 * @param {string} [options.today]
 * @param {string} [options.systemPrompt]
 * @param {string} [options.effort]
 * @param {number} [options.timeoutMs]
 * @param {string | null} [options.transcriptsDir] null keeps no transcripts
 * @param {string[]} [options.only] task ids to run
 * @param {string | null} [options.claudeVersion]
 * @param {string} [options.privateDir] the private folder (OPS_EVALS_PRIVATE_DIR); required for tier L tasks
 * @param {string} [options.launcher] tier L: the script that starts the local server (default scripts/start-keychain.sh)
 * @param {(line: string) => void} [options.log]
 * @param {() => Date} [options.clock]
 * @returns {Promise<any>}
 */
export async function runTasks(options) {
  const {
    tasksFile, tasksPath, catalog, catalogPath, profile, runs, model, runner,
    effort, timeoutMs = 300_000, transcriptsDir = null, only,
    log = () => {}, clock = () => new Date(),
  } = options;
  if (!model) throw new Error("A model is required (--model): baseline and candidate must use the same one");
  const today = resolveToday(options.today, tasksFile?.today, clock);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("runs must be a positive integer");
  const catalogProfile = profileOf(catalog, profile);
  const knownTools = new Set(catalogProfile.tools.map((tool) => tool.name));
  let tasks = loadTasks(tasksFile, knownTools);
  if (only?.length) {
    const missing = only.filter((id) => !tasks.some((task) => task.id === id));
    if (missing.length) throw new Error(`Unknown task id(s): ${missing.join(", ")}`);
    tasks = tasks.filter((task) => only.includes(task.id));
  }
  if (tasks.some((task) => task.tier === "L")) {
    checkPrivatePaths({ privateDir: options.privateDir, transcriptsDir });
    assertTranscriptsOutside(transcriptsDir, tasks, runs);
  }
  const tasksDir = dirname(resolve(tasksPath));
  const fixturesFor = (task) => {
    const file = task.fixtures ?? tasksFile.fixtures;
    return file ? resolve(tasksDir, file) : undefined;
  };
  const fixtures = new Map();
  for (const task of tasks) {
    const file = fixturesFor(task);
    if (!file || fixtures.has(file)) continue;
    if (!existsSync(file)) throw new Error(`Task ${task.id}: fixture file ${file} not found`);
    const text = readFileSync(file, "utf8");
    // Fail before any run, not inside the stub halfway through.
    loadFixtures(JSON.parse(text));
    fixtures.set(file, { text, sha256: sha256(text) });
  }
  tasks = tasks.map((task) => {
    const file = fixturesFor(task);
    return { ...task, fixtures_sha256: file ? fixtures.get(file).sha256 : null };
  });
  // Every run's stub reads this copy, so the catalog cannot change under a run.
  const catalogText = JSON.stringify(catalog);
  const systemPrompt = options.systemPrompt ?? defaultSystemPrompt(today);
  const size = measureCatalog(catalogProfile);
  const startedAt = clock();
  const sampleArgs = claudeArgs({ model, mcpConfigPath: "<per-run mcp config>", systemPrompt: "<system prompt>", effort });
  const results = {
    format: RESULTS_FORMAT,
    started_at: startedAt.toISOString(),
    finished_at: null,
    model,
    runs_per_task: runs,
    today,
    catalog: {
      file: catalogPath,
      commit: catalog.commit ?? null,
      profile,
      sha256: sha256(canonicalJson(catalogProfile)),
      tools: catalogProfile.tools.length,
      write_tools: catalogProfile.tools.filter(countsAsWrite).map((tool) => tool.name),
      definition_tokens: size.totalTokens,
      instructions_tokens: size.instructionsTokens,
    },
    harness: {
      claude_version: options.claudeVersion ?? null,
      args: sampleArgs,
      env: EVAL_ENV,
      system_prompt_sha256: sha256(systemPrompt),
      effort: effort ?? "default",
    },
    task_file: tasksPath,
    tasks,
    runs: [],
  };

  for (const task of tasks) {
    for (let run = 1; run <= runs; run += 1) {
      const base = mkdtempSync(join(tmpdir(), "ops-eval-"));
      const cwd = join(base, "work");
      mkdirSync(cwd);
      const stubLogPath = join(base, "stub.jsonl");
      writeFileSync(stubLogPath, "");
      const fixtureFile = fixturesFor(task);
      const runCatalogPath = join(base, "catalog.json");
      writeFileSync(runCatalogPath, catalogText);
      let runFixturesPath;
      if (fixtureFile) {
        runFixturesPath = join(base, "fixtures.json");
        writeFileSync(runFixturesPath, fixtures.get(fixtureFile).text);
      }
      const serverArgs = task.tier === "L"
        ? [LIVE, "--catalog", runCatalogPath, "--profile", profile, "--log", stubLogPath, ...(options.launcher ? ["--launcher", options.launcher] : [])]
        : [STUB, "--catalog", runCatalogPath, "--profile", profile, "--log", stubLogPath, ...(runFixturesPath ? ["--fixtures", runFixturesPath] : [])];
      const mcpConfig = { mcpServers: { [SERVER_NAME]: { type: "stdio", command: process.execPath, args: serverArgs } } };
      const mcpConfigPath = join(base, "mcp.json");
      writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig));
      const args = claudeArgs({ model, mcpConfigPath, systemPrompt, effort });
      const started = Date.now();
      let record;
      try {
        const output = await runner({ prompt: task.prompt, cwd, args, env: claudeEnv(), timeoutMs, mcpConfig, mcpConfigPath, stubLogPath });
        const wallMs = Date.now() - started;
        const { events, unparsed } = parseStreamJson(output.stdout);
        const stubLog = parseStubLog(readFileSync(stubLogPath, "utf8"));
        const extracted = extractRun({ events, stubLog, catalogTools: catalogProfile.tools.map((tool) => tool.name), definitionTokens: size.totalTokens });
        const problems = [...extracted.problems];
        if (output.timedOut) problems.unshift(`timed out after ${timeoutMs} ms`);
        else if (output.exitCode !== 0) problems.unshift(`claude exited with code ${output.exitCode}`);
        if (output.promptDelivered === false) problems.push("the prompt was not fully delivered");
        if (unparsed > 0) problems.push(`${unparsed} output line(s) were not JSON`);
        const { problems: _ignored, finalText, ...rest } = extracted;
        // Only which answer checks failed is kept, never the answer text.
        const answer = task.expect.answer ? { failures: answerCheckFailures(finalText, task.expect.answer) } : undefined;
        record = { task_id: task.id, tier: task.tier, run, wall_ms: wallMs, exit_code: output.exitCode, ...rest, ...(answer ? { answer } : {}), error: problems.length ? problems.join("; ") : null };
        if (transcriptsDir) {
          mkdirSync(transcriptsDir, { recursive: true });
          const files = transcriptRunPaths(transcriptsDir, task.id, run);
          if (task.tier === "L") {
            for (const path of [files.jsonl, files.stub, files.stderr]) {
              refuseIfInside(path, "Tier L transcripts must be outside the repository (they hold customer data)");
            }
          }
          writeFileSync(files.jsonl, output.stdout);
          writeFileSync(files.stub, readFileSync(stubLogPath, "utf8"));
          if (output.stderr) writeFileSync(files.stderr, output.stderr);
        }
      } catch (error) {
        if (error instanceof PrivatePathError) throw error;
        record = { task_id: task.id, tier: task.tier, run, wall_ms: Date.now() - started, exit_code: null, calls: [], usage: {}, cost_usd: null, num_turns: null, checks: {}, error: `runner failed: ${error instanceof Error ? error.message : String(error)}` };
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
      results.runs.push(record);
      log(`${task.id} run ${run}/${runs}: ${record.error ? `ERROR ${record.error}` : `${record.calls.length} call(s): ${record.calls.map((call) => call.tool).join(" > ") || "none"}`}`);
    }
  }
  results.finished_at = clock().toISOString();
  return gradeResults(results);
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main(argv) {
  const tasksPath = option(argv, "--tasks");
  const model = option(argv, "--model");
  if (!tasksPath || !model) throw new Error("usage: pnpm eval:run -- --tasks <tasks.json> --model <model> [options]; see the header of scripts/evals/run.mjs");
  let catalogPath = option(argv, "--catalog");
  if (!catalogPath) {
    const { buildCatalog } = await import("./catalog.mjs");
    const built = await buildCatalog();
    catalogPath = join(ROOT, "evals", ".local", `catalog-${built.commit}-working-tree.json`);
    mkdirSync(dirname(catalogPath), { recursive: true });
    writeFileSync(catalogPath, `${JSON.stringify(built, null, 2)}\n`);
    console.log(`eval run: dumped the current code's catalog to ${catalogPath}`);
  }
  const profile = option(argv, "--profile") ?? "ops-podium";
  const runs = Number.parseInt(option(argv, "--runs") ?? "3", 10);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const label = `${stamp}-${safeName(basename(tasksPath, ".json"))}-${safeName(model)}`;
  const tasksFile = JSON.parse(readFileSync(resolve(tasksPath), "utf8"));
  const tierL = (tasksFile.tasks ?? []).some((task) => (task?.tier ?? tasksFile.tier) === "L");
  const privateDir = process.env[PRIVATE_DIR_ENV] ? resolve(process.env[PRIVATE_DIR_ENV]) : undefined;
  // Tier L output defaults to the private folder; tier S to evals/.local/.
  const localBase = tierL && privateDir ? privateDir : join(ROOT, "evals", ".local");
  const out = resolve(option(argv, "--out") ?? join(localBase, "results", `${label}.json`));
  const transcriptsDir = argv.includes("--no-transcripts")
    ? null
    : resolve(option(argv, "--transcripts-dir") ?? join(localBase, "transcripts", label));
  if (tierL) checkPrivatePaths({ privateDir, out, transcriptsDir });
  const systemPromptFile = option(argv, "--system-prompt-file");
  const claudePath = option(argv, "--claude") ?? "claude";
  const results = await runTasks({
    tasksFile,
    tasksPath: resolve(tasksPath),
    catalog: JSON.parse(readFileSync(resolve(catalogPath), "utf8")),
    catalogPath: resolve(catalogPath),
    profile,
    runs,
    model,
    runner: claudeRunner(claudePath),
    today: option(argv, "--today"),
    systemPrompt: systemPromptFile ? readFileSync(resolve(systemPromptFile), "utf8").trim() : undefined,
    effort: option(argv, "--effort"),
    timeoutMs: Number.parseInt(option(argv, "--timeout-ms") ?? "300000", 10),
    transcriptsDir,
    only: option(argv, "--only")?.split(",").map((id) => id.trim()).filter(Boolean),
    claudeVersion: claudeVersion(claudePath),
    privateDir,
    launcher: option(argv, "--launcher"),
    log: (line) => console.log(line),
  });
  if (tierL) refuseIfInside(out, "A tier L results file must be outside the repository (it holds customer data)");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  const passes = results.runs.filter((run) => run.grade.pass).length;
  const errors = results.runs.filter((run) => run.error).length;
  console.log(`eval run: ${passes} of ${results.runs.length} runs pass, ${errors} ended in an error; wrote ${out}`);
  if (transcriptsDir) console.log(`eval run: transcripts in ${transcriptsDir}${tierL ? " (private folder: customer data)" : " (git-ignored)"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
