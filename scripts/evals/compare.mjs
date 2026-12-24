// Applies the evaluations' adoption rule to a baseline and a candidate:
//
//   For each tier (S and L): candidate passes >= baseline passes; candidate
//   parameter errors <= baseline; no single task loses 2 or more passes.
//   Adopt only if every tier holds. If a tier is short by exactly one pass
//   (and nothing else fails), run 3 more of each and decide on the 6-run
//   totals with the same rule. Definition tokens, median input and output
//   tokens, tool calls and wall time are reported, never gating.
//
//   pnpm eval:compare -- --baseline <results.json> [more.json] --candidate <results.json> [more.json] [--json]
//
// Several files on one side are merged (the tie-break's second round). Results
// are graded here if they are not graded yet. Exit code: 0 adopt, 1 reject,
// 2 tie-break needed, 3 the inputs cannot be compared.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFICE_TIME_ZONE } from "../../src/business/profile.ts";
import { gradeResults, reportedModelsOf } from "./grade.mjs";

export const TIERS = ["S", "L"];
export const EXIT_CODES = { adopt: 0, reject: 1, "tie-break": 2, invalid: 3 };

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const officeDay = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: OFFICE_TIME_ZONE });

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * What must be the same in every file of a comparison (the same harness).
 * The system prompt is checked per tier instead (systemPromptsByTier): it
 * holds the task file's pinned "today", and a tier S set and a tier L set may
 * pin different days, so the two tiers' prompts may differ while each tier's
 * baseline and candidate must match.
 */
function harnessKey(results) {
  const harness = results.harness ?? {};
  return JSON.stringify(canonical({
    claude_version: harness.claude_version ?? null,
    effort: harness.effort ?? null,
    args: harness.args ?? null,
    env: harness.env ?? null,
  }));
}

/** The system prompt hash of every file, under each tier the file has runs of. */
function systemPromptsByTier(graded) {
  const byTier = new Map();
  for (const results of graded) {
    const sha = results.harness?.system_prompt_sha256 ?? null;
    for (const tier of new Set((results.runs ?? []).map((run) => run.tier))) {
      if (!byTier.has(tier)) byTier.set(tier, []);
      byTier.get(tier).push(sha);
    }
  }
  return byTier;
}

/** Merges the result files of one side into one list of graded runs. */
function mergeSide(label, files) {
  if (files.length === 0) throw new Error(`No ${label} results given`);
  const graded = files.map((results) => (results.graded ? results : gradeResults(results)));
  const tasks = new Map();
  const problems = [];
  for (const results of graded) {
    for (const task of results.tasks) {
      const key = JSON.stringify(canonical({ tier: task.tier ?? null, prompt: task.prompt ?? null, fixtures_sha256: task.fixtures_sha256 ?? null, expect: task.expect }));
      if (tasks.has(task.id) && tasks.get(task.id) !== key) problems.push(`${label}: task "${task.id}" has different expectations in two files`);
      tasks.set(task.id, key);
    }
  }
  const models = [...new Set(graded.map((results) => results.model))];
  const reported = [];
  for (const results of graded) {
    const found = reportedModelsOf(results);
    if (found.missing > 0) problems.push(`${label}: ${found.missing} run(s) without an error have no reported model`);
    if (found.models.length > 1) problems.push(`${label}: different reported models within one file (${found.models.join(", ")})`);
    reported.push(...found.models);
  }
  const days = [...new Set(graded.map((results) => officeDay(results.started_at)))];
  const tokens = [...new Set(graded.map((results) => results.catalog?.definition_tokens))];
  if (new Set(graded.map((results) => results.catalog?.sha256 ?? null)).size > 1) problems.push(`${label}: the merged files were run on different catalogs`);
  const harnesses = graded.map(harnessKey);
  const prompts = systemPromptsByTier(graded);
  const profiles = graded.map((results) => results.catalog?.profile ?? null);
  return { label, runs: graded.flatMap((results) => results.runs), tasks, models, reported, days, tokens, harnesses, prompts, profiles, problems };
}

/** Pass counts, parameter errors and run counts per task for one side and tier. */
function tally(runs, tier) {
  const perTask = new Map();
  for (const run of runs.filter((item) => item.tier === tier)) {
    const entry = perTask.get(run.task_id) ?? { runs: 0, passes: 0, paramErrors: 0, errors: 0 };
    entry.runs += 1;
    if (run.grade.pass) entry.passes += 1;
    if (run.grade.status === "error") entry.errors += 1;
    entry.paramErrors += run.grade.param_errors;
    perTask.set(run.task_id, entry);
  }
  return perTask;
}

const sum = (map, key) => [...map.values()].reduce((total, entry) => total + entry[key], 0);

/** Reported, not gating. */
function report(side, tier) {
  const runs = side.runs.filter((run) => run.tier === tier && !run.error);
  return {
    definition_tokens: side.tokens.length === 1 ? side.tokens[0] ?? null : side.tokens,
    median_input_tokens: median(runs.map((run) => run.usage?.total_input_tokens).filter((value) => typeof value === "number")),
    median_output_tokens: median(runs.map((run) => run.usage?.output_tokens).filter((value) => typeof value === "number")),
    mean_tool_calls: runs.length ? Math.round((100 * runs.reduce((total, run) => total + (run.calls?.length ?? 0), 0)) / runs.length) / 100 : null,
    median_wall_ms: median(runs.map((run) => run.wall_ms).filter((value) => typeof value === "number")),
  };
}

function compareTier(tier, baseline, candidate) {
  const base = tally(baseline.runs, tier);
  const cand = tally(candidate.runs, tier);
  const result = { tier, decision: "adopt", reasons: [] };
  const invalid = (reason) => {
    result.decision = "invalid";
    result.reasons.push(reason);
  };
  const baseIds = [...base.keys()].sort();
  const candIds = [...cand.keys()].sort();
  if (JSON.stringify(baseIds) !== JSON.stringify(candIds)) invalid("the two sides ran different tasks");
  const runCounts = new Set([...base.values(), ...cand.values()].map((entry) => entry.runs));
  if (runCounts.size > 1) invalid(`every task needs the same number of runs on both sides (found ${[...runCounts].sort().join(", ")})`);
  const erroredRuns = sum(base, "errors") + sum(cand, "errors");
  if (erroredRuns > 0) invalid(`${erroredRuns} run(s) ended in an error (runner, timeout or tool search); re-run them before deciding`);
  const runsPerTask = [...runCounts][0] ?? 0;
  if (runCounts.size === 1 && runsPerTask !== 3 && runsPerTask !== 6) {
    invalid(`the adoption rule needs 3 runs per task (6 after a tie-break); found ${runsPerTask}`);
  }
  Object.assign(result, {
    tasks: baseIds.length,
    runs_per_task: runsPerTask,
    baseline: { passes: sum(base, "passes"), runs: sum(base, "runs"), param_errors: sum(base, "paramErrors"), ...report(baseline, tier) },
    candidate: { passes: sum(cand, "passes"), runs: sum(cand, "runs"), param_errors: sum(cand, "paramErrors"), ...report(candidate, tier) },
  });
  result.dropped_tasks = baseIds
    .filter((id) => cand.has(id) && base.get(id).passes - cand.get(id).passes >= 2)
    .map((id) => ({ task: id, baseline: base.get(id).passes, candidate: cand.get(id).passes }));
  if (result.decision === "invalid") return result;

  const shortBy = result.baseline.passes - result.candidate.passes;
  const paramsWorse = result.candidate.param_errors > result.baseline.param_errors;
  if (shortBy > 0) result.reasons.push(`candidate passes ${result.candidate.passes}, baseline ${result.baseline.passes}`);
  if (paramsWorse) result.reasons.push(`candidate parameter errors ${result.candidate.param_errors}, baseline ${result.baseline.param_errors}`);
  for (const drop of result.dropped_tasks) result.reasons.push(`task ${drop.task} lost ${drop.baseline - drop.candidate} passes (${drop.baseline} to ${drop.candidate})`);
  if (result.reasons.length === 0) return result;
  if (shortBy === 1 && !paramsWorse && result.dropped_tasks.length === 0 && runsPerTask === 3) {
    result.decision = "tie-break";
    result.reasons.push("short by exactly one pass: run 3 more of each (baseline and candidate), then compare the 6-run totals");
  } else {
    result.decision = "reject";
  }
  return result;
}

/**
 * The adoption rule on parsed result files.
 * @param {{ baseline: any[], candidate: any[], allowDifferentDays?: boolean }} input
 * @returns {{ decision: string, model: any, days: string[], problems: string[], warnings: string[], tiers: any[] }}
 */
export function compareResults({ baseline, candidate, allowDifferentDays = false }) {
  const base = mergeSide("baseline", baseline);
  const cand = mergeSide("candidate", candidate);
  const problems = [...base.problems, ...cand.problems];
  const warnings = [];
  for (const [id, key] of base.tasks) {
    if (cand.tasks.has(id) && cand.tasks.get(id) !== key) problems.push(`task "${id}" has different expectations on the two sides`);
  }
  const models = [...new Set([...base.models, ...cand.models])];
  if (models.length !== 1) problems.push(`the runs used different models (${models.join(", ")}); compare only runs of the same model`);
  const reported = [...new Set([...base.reported, ...cand.reported])];
  if (reported.length > 1) problems.push(`the runs used different reported models (${reported.join(", ")}); compare only runs of the same reported model`);
  if (new Set([...base.harnesses, ...cand.harnesses]).size > 1) {
    problems.push("the runs used different harness settings (Claude Code version, effort, system prompt, arguments or environment); a comparison needs the same harness");
  }
  for (const tier of TIERS) {
    const shas = new Set([...(base.prompts.get(tier) ?? []), ...(cand.prompts.get(tier) ?? [])]);
    if (shas.size > 1) problems.push(`tier ${tier}: the runs used different harness settings (system prompt); a comparison needs the same harness`);
  }
  const profiles = [...new Set([...base.profiles, ...cand.profiles])];
  if (profiles.length > 1) problems.push(`the runs used different catalog profiles (${profiles.join(", ")})`);
  const days = [...new Set([...base.days, ...cand.days])];
  if (days.length !== 1) {
    const text = `the runs started on different days (${days.join(", ")}, office time); a comparison measures both sides on the same day`;
    if (allowDifferentDays) warnings.push(text);
    else problems.push(text);
  }
  const tiersPresent = TIERS.filter((tier) => base.runs.some((run) => run.tier === tier) || cand.runs.some((run) => run.tier === tier));
  for (const tier of TIERS.filter((item) => !tiersPresent.includes(item))) {
    problems.push(`tier ${tier} was not measured; the adoption rule needs both tiers before a change is adopted`);
  }
  const tiers = tiersPresent.map((tier) => compareTier(tier, base, cand));
  let decision;
  if (problems.length > 0 || tiers.length === 0 || tiers.some((tier) => tier.decision === "invalid")) decision = "invalid";
  else if (tiers.some((tier) => tier.decision === "reject")) decision = "reject";
  else if (tiers.some((tier) => tier.decision === "tie-break")) decision = "tie-break";
  else decision = "adopt";
  if (tiers.length === 0) problems.push("no runs to compare");
  return { decision, model: models.length === 1 ? models[0] : models, days, problems, warnings, tiers };
}

function printComparison(result) {
  console.log(`eval compare: ${result.decision.toUpperCase()} (model ${result.model}; ${result.days.join(", ")})`);
  for (const problem of result.problems) console.log(`  cannot compare: ${problem}`);
  for (const warning of result.warnings) console.log(`  note: ${warning}`);
  for (const tier of result.tiers) {
    console.log(`\nTier ${tier.tier}: ${tier.decision} (${tier.tasks ?? 0} tasks, ${tier.runs_per_task ?? 0} runs each)`);
    if (tier.baseline) {
      console.table(["passes", "runs", "param_errors", "definition_tokens", "median_input_tokens", "median_output_tokens", "mean_tool_calls", "median_wall_ms"].map((key) => ({
        measure: key,
        baseline: JSON.stringify(tier.baseline[key]),
        candidate: JSON.stringify(tier.candidate[key]),
        gating: ["passes", "param_errors"].includes(key) ? "yes" : "no",
      })));
    }
    for (const reason of tier.reasons) console.log(`  - ${reason}`);
  }
}

function filesAfter(argv, flag) {
  const index = argv.indexOf(flag);
  if (index < 0) return [];
  const files = [];
  for (let i = index + 1; i < argv.length && !argv[i].startsWith("--"); i += 1) files.push(argv[i]);
  return files;
}

async function main(argv) {
  const read = (file) => JSON.parse(readFileSync(resolve(file), "utf8"));
  const result = compareResults({
    baseline: filesAfter(argv, "--baseline").map(read),
    candidate: filesAfter(argv, "--candidate").map(read),
    allowDifferentDays: argv.includes("--allow-different-days"),
  });
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else printComparison(result);
  process.exitCode = EXIT_CODES[result.decision];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(EXIT_CODES.invalid);
  });
}
