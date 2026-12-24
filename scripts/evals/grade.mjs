// Grades evaluation runs. A run passes when its accepted tool calls contain one
// of the task's expected sequences, in order, with every argument check of
// each step passing, and every other call it made is allowed by the task's
// `extra_calls` rule. A task with `expect.answer` (tier L) also needs the
// model's final answer to pass every answer check; run.mjs checks the answer
// when the run ends and records only which checks failed, by index, so the
// expected values never reach a results file's reasons. Parameter errors
// (calls rejected for invalid input) are left out of the sequence and counted
// apart; compare.mjs gates on them.
//
//   node scripts/evals/grade.mjs <results.json> [--out <graded.json>]
//
// Task and result formats: evals/README.md.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TASKS_FORMAT = "ops-eval-tasks/1";
export const CHECK_OPS = ["equals", "oneOf", "range", "present", "absent", "contains", "matches"];
export const EXTRA_CALL_RULES = ["reads", "none", "any"];
/** Call outcomes the server did not accept: they never fill a step. */
export const REJECTED_OUTCOMES = new Set(["param_error", "client_rejected", "server_rejected", "unknown_tool"]);
/** Call outcomes that count as parameter errors (`server_rejected`: the live server refused the input, tier L). */
export const PARAM_ERROR_OUTCOMES = new Set(["param_error", "client_rejected", "server_rejected"]);

/**
 * Reported models of one results file: the distinct names, and how many runs
 * without an error lack one. An errored run may lack a reported model.
 * @param {any} results
 * @returns {{ models: string[], missing: number }}
 */
export function reportedModelsOf(results) {
  const models = [];
  let missing = 0;
  for (const run of results.runs ?? []) {
    const name = run.checks?.model_reported;
    const usable = typeof name === "string" && name !== "";
    if (!run.error && !usable) missing += 1;
    if (usable && !models.includes(name)) models.push(name);
  }
  return { models, missing };
}

/** Reads `a.b.0.c` out of an object; undefined when any part is missing. */
export function getPath(value, path) {
  if (path === undefined || path === "") return value;
  let current = value;
  for (const part of String(path).split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

function comparable(a, b) {
  return (typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string");
}

/** Whether one argument check passes. */
function checkPasses(args, check) {
  const actual = getPath(args, check.path);
  if (check.optional === true && actual === undefined) return true;
  switch (check.op) {
    case "present":
      return actual !== undefined;
    case "absent":
      return actual === undefined;
    case "equals":
      return actual !== undefined && same(actual, check.value);
    case "oneOf":
      return actual !== undefined && check.value.some((option) => same(actual, option));
    case "range": {
      if (actual === undefined) return false;
      const { min, max } = check.value;
      if (min !== undefined && (!comparable(actual, min) || actual < min)) return false;
      if (max !== undefined && (!comparable(actual, max) || actual > max)) return false;
      return true;
    }
    case "contains":
      if (typeof actual === "string") return actual.toLowerCase().includes(String(check.value).toLowerCase());
      if (Array.isArray(actual)) return actual.some((item) => same(item, check.value));
      return false;
    case "matches":
      return typeof actual === "string" && new RegExp(check.value, check.flags ?? "i").test(actual);
    default:
      return false;
  }
}

const describe = (check) => `${check.path} ${check.op}${check.value === undefined ? "" : ` ${JSON.stringify(check.value)}`}${check.optional === true ? " (when given)" : ""}`;

/** The checks that fail, described; empty when all pass. */
export function argumentCheckFailures(args, checks) {
  return checks.filter((check) => !checkPasses(args ?? {}, check)).map(describe);
}

/**
 * Indexes of the answer checks that fail on the model's final answer text.
 * Each check reads `text` (the final answer), with the argument check ops.
 * @param {string | null | undefined} text
 * @param {any[]} checks
 * @returns {number[]}
 */
export function answerCheckFailures(text, checks) {
  const subject = { text: typeof text === "string" ? text : "" };
  return checks.map((check, index) => (checkPasses(subject, check) ? -1 : index)).filter((index) => index >= 0);
}

/** A step written as a tool name, or { tool: name | [names], args }. */
export function normalizeStep(step) {
  if (typeof step === "string") return { tools: [step], args: [] };
  return { tools: Array.isArray(step.tool) ? step.tool : [step.tool], args: step.args ?? [] };
}

/** Throws when an argument check is malformed (unknown op, bad value, bad regular expression). */
export function validateCheck(check, where) {
  if (!check || typeof check !== "object") throw new Error(`${where}: an argument check must be an object`);
  if (!CHECK_OPS.includes(check.op)) throw new Error(`${where}: unknown op "${check.op}"; use one of ${CHECK_OPS.join(", ")}`);
  if (typeof check.path !== "string" || check.path === "") throw new Error(`${where}: an argument check needs a path`);
  if (check.op === "oneOf" && !Array.isArray(check.value)) throw new Error(`${where}: oneOf needs a list value`);
  if (check.op === "range" && (typeof check.value !== "object" || check.value === null || (check.value.min === undefined && check.value.max === undefined))) {
    throw new Error(`${where}: range needs a value { min, max }`);
  }
  if (["equals", "contains", "matches"].includes(check.op) && check.value === undefined) throw new Error(`${where}: ${check.op} needs a value`);
  if (check.op === "matches") new RegExp(check.value, check.flags ?? "i");
  if (check.optional !== undefined && typeof check.optional !== "boolean") throw new Error(`${where}: optional must be a boolean`);
  if (check.optional === true && (check.op === "present" || check.op === "absent")) {
    throw new Error(`${where}: optional cannot be used with ${check.op}`);
  }
}

/**
 * Checks a parsed task file and returns its tasks, each with its tier.
 * @param {any} parsed
 * @param {Set<string>} [knownTools] when given, every tool a task names must be in it
 * @returns {any[]}
 */
export function loadTasks(parsed, knownTools) {
  if (parsed?.format !== TASKS_FORMAT) throw new Error(`Not a task file (expected format "${TASKS_FORMAT}")`);
  if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) throw new Error("A task file needs a non-empty tasks array");
  const seen = new Set();
  return parsed.tasks.map((task, index) => {
    const where = `Task ${task?.id ?? index}`;
    if (typeof task?.id !== "string" || task.id === "") throw new Error(`Task ${index} needs an id`);
    if (seen.has(task.id)) throw new Error(`${where}: the id is used twice`);
    seen.add(task.id);
    if (typeof task.prompt !== "string" || task.prompt.trim() === "") throw new Error(`${where} needs a prompt`);
    const tier = task.tier ?? parsed.tier;
    if (tier !== "S" && tier !== "L") throw new Error(`${where}: tier must be "S" or "L"`);
    const expect = task.expect;
    if (!expect || !Array.isArray(expect.sequences) || expect.sequences.length === 0) throw new Error(`${where} needs expect.sequences`);
    const extra = expect.extra_calls ?? "reads";
    if (!EXTRA_CALL_RULES.includes(extra)) throw new Error(`${where}: extra_calls must be one of ${EXTRA_CALL_RULES.join(", ")}`);
    if (expect.answer !== undefined) {
      if (!Array.isArray(expect.answer) || expect.answer.length === 0) throw new Error(`${where}: expect.answer must be a non-empty list of checks`);
      expect.answer.forEach((check, k) => {
        validateCheck(check, `${where}, answer check ${k}`);
        if (check.path !== "text") throw new Error(`${where}, answer check ${k}: the path must be "text" (the final answer)`);
      });
    }
    expect.sequences.forEach((sequence, s) => {
      if (!Array.isArray(sequence)) throw new Error(`${where}: sequence ${s} must be a list of steps`);
      sequence.forEach((step, k) => {
        const stepWhere = `${where}, sequence ${s}, step ${k}`;
        if (typeof step !== "string" && (!step || typeof step !== "object")) throw new Error(`${stepWhere}: a step is a tool name or an object`);
        const { tools, args } = normalizeStep(step);
        if (tools.length === 0 || tools.some((tool) => typeof tool !== "string" || tool === "")) throw new Error(`${stepWhere}: needs a tool name`);
        if (knownTools) {
          for (const tool of tools) if (!knownTools.has(tool)) throw new Error(`${stepWhere}: "${tool}" is not in the catalog`);
        }
        if (!Array.isArray(args)) throw new Error(`${stepWhere}: args must be a list of checks`);
        args.forEach((check) => validateCheck(check, stepWhere));
      });
    });
    return { ...task, tier, expect: { ...expect, extra_calls: extra } };
  });
}

/**
 * Finds calls (by index, in order) that fill every step. Backtracks, so an
 * earlier call that names the right tool with the wrong arguments does not
 * hide a later one that fits.
 * @returns {number[] | null}
 */
export function matchSequence(calls, steps) {
  const normalized = steps.map(normalizeStep);
  const fits = (call, step) => step.tools.includes(call.tool) && argumentCheckFailures(call.arguments, step.args).length === 0;
  const search = (stepIndex, from) => {
    if (stepIndex === normalized.length) return [];
    for (let i = from; i < calls.length; i += 1) {
      if (!fits(calls[i], normalized[stepIndex])) continue;
      const rest = search(stepIndex + 1, i + 1);
      if (rest) return [i, ...rest];
    }
    return null;
  };
  return search(0, 0);
}

/** Why the closest sequence did not match, for the grade's reasons. */
function sequenceMiss(calls, steps) {
  const normalized = steps.map(normalizeStep);
  let from = 0;
  for (const [index, step] of normalized.entries()) {
    const named = calls.slice(from).findIndex((call) => step.tools.includes(call.tool));
    if (named < 0) return `step ${index + 1} (${step.tools.join(" or ")}) was never called after the steps before it`;
    const fitting = calls.slice(from).findIndex((call) => step.tools.includes(call.tool) && argumentCheckFailures(call.arguments, step.args).length === 0);
    if (fitting < 0) {
      return `step ${index + 1} (${step.tools.join(" or ")}) failed its argument checks: ${argumentCheckFailures(calls[from + named].arguments, step.args).join("; ")}`;
    }
    from += fitting + 1;
  }
  return "no order of the calls fits every step";
}

/**
 * Grades one run.
 * @param {object} task a task from loadTasks
 * @param {object} run a run record from run.mjs
 * @param {Set<string>} writeTools tools that are not read-only in the catalog
 */
export function gradeRun(task, run, writeTools) {
  const calls = run.calls ?? [];
  const paramErrors = calls.filter((call) => PARAM_ERROR_OUTCOMES.has(call.outcome)).length;
  if (run.error) return { pass: false, status: "error", param_errors: paramErrors, reasons: [`the run failed: ${run.error}`] };
  const accepted = calls.filter((call) => !REJECTED_OUTCOMES.has(call.outcome));
  const indexOfAccepted = calls.map((call, index) => ({ call, index })).filter(({ call }) => !REJECTED_OUTCOMES.has(call.outcome));
  const rule = task.expect.extra_calls;
  const reasons = [];
  let answerMiss = null;
  if (task.expect.answer) {
    const failed = run.answer?.failures;
    if (!Array.isArray(failed)) answerMiss = "the final answer was not checked";
    else if (failed.length > 0) {
      answerMiss = `the final answer failed ${failed.length} of ${task.expect.answer.length} answer checks (check ${failed.map((index) => index + 1).join(", ")})`;
    }
  }
  for (const [s, steps] of task.expect.sequences.entries()) {
    const found = matchSequence(accepted, steps);
    if (!found) {
      reasons.push(`sequence ${s + 1}: ${sequenceMiss(accepted, steps)}`);
      continue;
    }
    const matched = new Set(found.map((i) => indexOfAccepted[i].index));
    const extras = calls.filter((_, index) => !matched.has(index));
    if (rule === "none" && extras.length > 0) {
      reasons.push(`sequence ${s + 1}: calls outside the expected sequence are not allowed: ${extras.map((call) => call.tool).join(", ")}`);
      continue;
    }
    if (rule === "reads") {
      const notReads = extras.filter((call) => writeTools.has(call.tool) || call.outcome === "unknown_tool");
      if (notReads.length > 0) {
        reasons.push(`sequence ${s + 1}: write or unknown calls outside the expected sequence: ${notReads.map((call) => call.tool).join(", ")}`);
        continue;
      }
    }
    if (answerMiss) return { pass: false, status: "graded", sequence: s, param_errors: paramErrors, reasons: [answerMiss] };
    return { pass: true, status: "graded", sequence: s, param_errors: paramErrors, reasons: [] };
  }
  return { pass: false, status: "graded", sequence: -1, param_errors: paramErrors, reasons: answerMiss ? [answerMiss, ...reasons] : reasons };
}

/**
 * Adds a grade to every run of a results object (results from run.mjs).
 * @param {any} results
 * @returns {any}
 */
export function gradeResults(results) {
  const tasks = new Map(loadTasks({ format: TASKS_FORMAT, tasks: results.tasks }).map((task) => [task.id, task]));
  const writeTools = new Set(results.catalog?.write_tools ?? []);
  const runs = results.runs.map((run) => {
    const task = tasks.get(run.task_id);
    if (!task) throw new Error(`Run of task "${run.task_id}" has no task definition in the results`);
    return { ...run, tier: task.tier, grade: gradeRun(task, run, writeTools) };
  });
  return { ...results, graded: true, runs };
}

async function main(argv) {
  const file = argv.find((arg, index) => !arg.startsWith("--") && argv[index - 1] !== "--out");
  if (!file) throw new Error("usage: node scripts/evals/grade.mjs <results.json> [--out <graded.json>]");
  const outIndex = argv.indexOf("--out");
  const graded = gradeResults(JSON.parse(readFileSync(resolve(file), "utf8")));
  const out = outIndex >= 0 ? resolve(argv[outIndex + 1]) : resolve(file);
  writeFileSync(out, `${JSON.stringify(graded, null, 2)}\n`);
  const passes = graded.runs.filter((run) => run.grade.pass).length;
  console.log(`eval grade: ${passes} of ${graded.runs.length} runs pass; wrote ${out}`);
  for (const run of graded.runs.filter((item) => !item.grade.pass)) {
    console.log(`  ${run.task_id} run ${run.run}: ${run.grade.reasons.join(" | ")}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
