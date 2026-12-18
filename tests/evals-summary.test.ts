import { describe, expect, it } from "vitest";
import { median, summarize } from "../scripts/evals/summary.mjs";

const TASK = {
  id: "t1",
  tier: "S",
  prompt: "Where are we with the Harbor Lane job?",
  expect: { sequences: [["jobnimbus_search_jobs"]], extra_calls: "reads" },
};

function results(passes: boolean[], extra: Record<string, unknown> = {}) {
  return {
    format: "ops-eval-results/1",
    started_at: "2026-12-09T15:00:00Z",
    finished_at: "2026-12-09T15:10:00Z",
    model: "sonnet",
    runs_per_task: passes.length,
    today: "2026-12-09",
    catalog: { commit: "abc1234", profile: "ops-podium", sha256: "c".repeat(64), tools: 49, write_tools: [], definition_tokens: 20_000, instructions_tokens: 1_000 },
    harness: { claude_version: "2.1.340", effort: "low", system_prompt_sha256: "s".repeat(64) },
    task_file: "/home/someone/repo/evals/tasks-selection.json",
    tasks: [TASK],
    runs: passes.map((pass, index) => ({
      task_id: "t1",
      tier: "S",
      run: index + 1,
      wall_ms: 30_000,
      calls: pass
        ? [{ tool: "jobnimbus_search_jobs", arguments: { query: "Harbor Lane, a private address" }, outcome: "fixture" }]
        : [{ tool: "jobnimbus_search_jobs", arguments: { query: 5 }, outcome: "param_error" }],
      usage: { total_input_tokens: 40_000 + index * 1_000, output_tokens: 100 + index },
      cost_usd: 0.1,
      checks: { first_turn_input_tokens: 39_000, model_reported: "claude-sonnet-5-5" },
      error: null,
    })),
    ...extra,
  };
}

describe("evaluation summary", () => {
  it("takes the median of the numbers it has", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([null, undefined])).toBeNull();
  });

  it("keeps scores, parameter errors, tokens, calls, time and cost, and drops arguments and paths", () => {
    const summary = summarize([
      { file: "base.json", results: results([true, true, false]) },
      { file: "repeat.json", results: results([true, false, false]) },
    ]);
    expect(summary).toMatchObject({
      format: "ops-eval-summary/1",
      model: "sonnet",
      model_reported: "claude-sonnet-5-5",
      effort: "low",
      task_file: "evals/tasks-selection.json",
      catalog: { commit: "abc1234", tools: 49, definition_tokens: 20_000 },
      repeat_difference_in_passes: -1,
    });
    expect(summary.rounds[0]).toMatchObject({ file: "base.json", runs: 3, passes: 2, errors: 0, param_errors: 1, median_total_input_tokens_per_run: 41_000, total_wall_minutes: 1.5, total_cost_usd_reported: 0.3 });
    expect(summary.rounds[0].tasks).toEqual([
      { id: "t1", tier: "S", runs: 3, passes: 2, errors: 0, param_errors: 1, median_calls: 1, median_total_input_tokens: 41_000, median_output_tokens: 101, median_wall_ms: 30_000 },
    ]);
    const text = JSON.stringify(summary);
    expect(text).not.toContain("Harbor Lane");
    // Only the last two parts of the task file path are kept: no local folder or user name.
    expect(text).not.toContain("/home/");
    expect(text).not.toContain("someone");
  });

  it("refuses rounds run with another model, effort or catalog", () => {
    expect(() => summarize([
      { file: "a.json", results: results([true]) },
      { file: "b.json", results: results([true], { model: "opus" }) },
    ])).toThrow(/same model, effort and catalog/);
    expect(() => summarize([])).toThrow(/at least one/);
  });
});
