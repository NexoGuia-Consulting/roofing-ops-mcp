// Strict schema for a summary that may be committed. summary.mjs checks what
// it generates; tests/evals-live.test.ts checks the files in evals/results/.
// Unknown keys are refused at every depth. An error names the path and the
// problem, never a value or an unknown key's name.
import { z } from "zod";

export const SUMMARY_FORMAT = "ops-eval-summary/1";

const TEXT = {
  format: /^ops-eval-summary\/1$/,
  model: /^[a-z0-9.-]+(\[1m\])?$/,
  model_reported: /^claude-[a-z0-9-]+(\[1m\])?$/,
  effort: /^(low|medium|high|xhigh|max|default)$/,
  claude_version: /^\d+\.\d+\.\d+ \(Claude Code\)$/,
  sha256: /^[0-9a-f]{64}$/,
  today: /^\d{4}-\d{2}-\d{2}$/,
  commit: /^(unknown|[0-9a-f]{7,40})$/,
  profile: /^(readonly|ops|ops-podium)$/,
  started_at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
  finished_at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/,
  id: /^[a-z][a-z0-9-]{1,63}$/,
  tier: /^(S|L)$/,
};

const text = (pattern) => z.string().regex(pattern);
const textOrNull = (pattern) => text(pattern).nullable();
const finite = z.number().finite();
const finiteOrNull = finite.nullable();
const count = z.number().int().nonnegative();
const countOrNull = count.nullable();

const taskSchema = z.strictObject({
  id: text(TEXT.id),
  tier: text(TEXT.tier),
  runs: count,
  passes: count,
  errors: count,
  param_errors: count,
  median_calls: finiteOrNull,
  median_total_input_tokens: finiteOrNull,
  median_output_tokens: finiteOrNull,
  median_wall_ms: finiteOrNull,
});

const roundSchema = z.strictObject({
  started_at: text(TEXT.started_at),
  finished_at: textOrNull(TEXT.finished_at),
  runs: count,
  passes: count,
  errors: count,
  param_errors: count,
  median_calls_per_run: finiteOrNull,
  median_total_input_tokens_per_run: finiteOrNull,
  median_output_tokens_per_run: finiteOrNull,
  median_first_turn_input_tokens: finiteOrNull,
  total_wall_minutes: finiteOrNull,
  total_cost_usd_reported: finiteOrNull,
  tasks: z.array(taskSchema),
});

const summarySchema = z.strictObject({
  format: text(TEXT.format),
  model: text(TEXT.model),
  model_reported: textOrNull(TEXT.model_reported),
  effort: textOrNull(TEXT.effort),
  claude_version: textOrNull(TEXT.claude_version),
  system_prompt_sha256: textOrNull(TEXT.sha256),
  today: text(TEXT.today),
  runs_per_task: count,
  catalog: z.strictObject({
    commit: textOrNull(TEXT.commit),
    profile: textOrNull(TEXT.profile),
    sha256: textOrNull(TEXT.sha256),
    tools: countOrNull,
    definition_tokens: countOrNull,
    instructions_tokens: countOrNull,
  }),
  rounds: z.array(roundSchema),
  repeat_difference_in_passes: z.number().int().optional(),
  notes: z.array(z.string()).optional(),
}).superRefine((summary, ctx) => {
  if (summary.notes === undefined) return;
  const tasks = summary.rounds.flatMap((round) => round.tasks);
  if (tasks.length === 0 || tasks.some((task) => task.tier !== "S")) {
    ctx.addIssue({ code: "custom", path: ["notes"], message: "notes are allowed only when every task is tier S" });
  }
});

function issuePath(path) {
  if (!path.length) return "(summary)";
  return path.map((part, index) => (typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${part}`)).join("");
}

function issueProblem(issue) {
  if (issue.code === "unrecognized_keys") return "unknown key";
  if (issue.code === "invalid_type") return "invalid type";
  if (issue.code === "too_small" || issue.code === "too_big") return "out of range";
  if (issue.code === "invalid_format" || issue.code === "invalid_string") return "invalid text";
  return "invalid";
}

/** Throws if `value` is not a summary that may be committed. */
export function validateSummary(value) {
  const result = summarySchema.safeParse(value);
  if (result.success) return result.data;
  const messages = result.error.issues.map((issue) => `${issuePath(issue.path)}: ${issueProblem(issue)}`);
  throw new Error(`Invalid summary: ${messages.join("; ")}`);
}
