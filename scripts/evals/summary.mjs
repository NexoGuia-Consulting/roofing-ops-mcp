// Summarizes graded results files into what may be committed: scores, parameter
// errors, token numbers, calls, time and cost per task and in total. No
// arguments, call list or transcript text, so a summary never carries record
// data (tier L included).
//
//   node scripts/evals/summary.mjs <results.json> [more.json ...] [--out <summary.json>]
//
// Several files are rounds of the same set (for example a baseline and its
// same-day repeat): each round is summarized on its own, plus the difference
// in passes between the first two rounds.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeResults, reportedModelsOf } from "./grade.mjs";
import { SUMMARY_FORMAT, validateSummary } from "./summary-schema.mjs";

export { SUMMARY_FORMAT };

/** Median of numbers (null values left out); null when none. */
export function median(values) {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const sum = (values) => values.reduce((total, value) => total + (typeof value === "number" ? value : 0), 0);
const round = (value, digits = 2) => (value === null ? null : Math.round(value * 10 ** digits) / 10 ** digits);

/** Refuses mixed or missing reported models. An errored run may lack one. */
function assertReportedModels(files) {
  const reported = [];
  for (const { results, file } of files) {
    const found = reportedModelsOf(results);
    if (found.missing > 0) throw new Error(`${file}: a run without an error has no reported model`);
    if (found.models.length > 1) throw new Error(`${file}: different reported models within one file`);
    reported.push(...found.models);
  }
  if (new Set(reported).size > 1) throw new Error("the files have different reported models");
  return reported[0] ?? null;
}

/** One results file (graded or not) as a round summary. */
export function summarizeRound(raw, file) {
  const results = raw.graded ? raw : gradeResults(raw);
  const ids = results.tasks.map((task) => task.id);
  const tasks = ids.map((id) => {
    const runs = results.runs.filter((run) => run.task_id === id);
    return {
      id,
      tier: runs[0]?.tier ?? null,
      runs: runs.length,
      passes: runs.filter((run) => run.grade.pass).length,
      errors: runs.filter((run) => run.error).length,
      param_errors: sum(runs.map((run) => run.grade.param_errors)),
      median_calls: median(runs.map((run) => run.calls?.length ?? null)),
      median_total_input_tokens: median(runs.map((run) => run.usage?.total_input_tokens ?? null)),
      median_output_tokens: median(runs.map((run) => run.usage?.output_tokens ?? null)),
      median_wall_ms: median(runs.map((run) => run.wall_ms ?? null)),
    };
  });
  const runs = results.runs;
  return {
    started_at: results.started_at,
    finished_at: results.finished_at,
    runs: runs.length,
    passes: runs.filter((run) => run.grade.pass).length,
    errors: runs.filter((run) => run.error).length,
    param_errors: sum(runs.map((run) => run.grade.param_errors)),
    median_calls_per_run: median(runs.map((run) => run.calls?.length ?? null)),
    median_total_input_tokens_per_run: median(runs.map((run) => run.usage?.total_input_tokens ?? null)),
    median_output_tokens_per_run: median(runs.map((run) => run.usage?.output_tokens ?? null)),
    median_first_turn_input_tokens: median(runs.map((run) => run.checks?.first_turn_input_tokens ?? null)),
    total_wall_minutes: round(sum(runs.map((run) => run.wall_ms)) / 60_000, 1),
    total_cost_usd_reported: round(sum(runs.map((run) => run.cost_usd))),
    tasks,
  };
}

/** Summary of one or more rounds of the same task set, model and catalog. */
export function summarize(files) {
  if (files.length === 0) throw new Error("Give at least one results file");
  const first = files[0].results;
  for (const { results, file } of files.slice(1)) {
    if (results.model !== first.model || results.catalog?.sha256 !== first.catalog?.sha256 || results.harness?.effort !== first.harness?.effort) {
      throw new Error(`${file} was not run with the same model, effort and catalog as the first file`);
    }
  }
  const modelReported = assertReportedModels(files);
  const rounds = files.map(({ results, file }) => summarizeRound(results, file));
  const summary = {
    format: SUMMARY_FORMAT,
    model: first.model,
    model_reported: modelReported,
    effort: first.harness?.effort ?? null,
    claude_version: first.harness?.claude_version ?? null,
    system_prompt_sha256: first.harness?.system_prompt_sha256 ?? null,
    today: first.today,
    runs_per_task: first.runs_per_task,
    catalog: {
      commit: first.catalog?.commit ?? null,
      profile: first.catalog?.profile ?? null,
      sha256: first.catalog?.sha256 ?? null,
      tools: first.catalog?.tools ?? null,
      definition_tokens: first.catalog?.definition_tokens ?? null,
      instructions_tokens: first.catalog?.instructions_tokens ?? null,
    },
    rounds,
    ...(rounds.length >= 2 ? { repeat_difference_in_passes: rounds[1].passes - rounds[0].passes } : {}),
  };
  validateSummary(summary);
  return summary;
}

async function main(argv) {
  const outIndex = argv.indexOf("--out");
  const inputs = argv.filter((arg, index) => !arg.startsWith("--") && argv[index - 1] !== "--out");
  const summary = summarize(inputs.map((file) => ({ file: file.split(/[\\/]/).pop(), results: JSON.parse(readFileSync(resolve(file), "utf8")) })));
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  if (outIndex >= 0) writeFileSync(resolve(argv[outIndex + 1]), text);
  else process.stdout.write(text);
  summary.rounds.forEach((round, index) => {
    console.error(`eval summary: round ${index + 1}: ${round.passes} of ${round.runs} runs pass, ${round.errors} errors, ${round.param_errors} parameter errors`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
