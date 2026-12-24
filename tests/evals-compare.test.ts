import { describe, expect, it, vi } from "vitest";
import { EXIT_CODES, compareResults } from "../scripts/evals/compare.mjs";

/**
 * Builds a results file in run.mjs's format. `passes` gives, per tier S task
 * id, how many of its runs pass, `passesL` the same for tier L (both tiers by
 * default, as the adoption rule needs); `paramErrors` adds rejected calls to
 * the first runs.
 */
function results(options: {
  passes: Record<string, number>;
  passesL?: Record<string, number>;
  runs?: number;
  model?: string;
  startedAt?: string;
  paramErrors?: Record<string, number>;
  errored?: string[];
  tokens?: number;
  expectTool?: string;
  harness?: Record<string, unknown>;
  catalogSha?: string;
  profile?: string;
  prompt?: string;
  fixturesSha?: string | null;
}) {
  const {
    passes, passesL = { l1: 3, l2: 3 }, runs = 3, model = "sonnet", startedAt = "2026-12-08T15:00:00Z", paramErrors = {}, errored = [], tokens = 20_000,
    expectTool = "jobnimbus_find_tasks", harness = { claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: "abc", effort: "default" },
    catalogSha = "sha-catalog", profile = "ops-podium", prompt = "p", fixturesSha = null,
  } = options;
  const tiers: Array<["S" | "L", Record<string, number>]> = [["S", passes], ["L", passesL]];
  const tasks = tiers.flatMap(([tier, map]) => Object.keys(map).map((id) => ({ id, tier, prompt, fixtures_sha256: fixturesSha, expect: { sequences: [[expectTool]], extra_calls: "reads" } })));
  const allRuns = tiers.flatMap(([tier, map]) => Object.entries(map).flatMap(([id, count]) => Array.from({ length: runs }, (_, index) => ({
    task_id: id,
    tier,
    run: index + 1,
    wall_ms: 1000 + index,
    usage: { total_input_tokens: 30_000 + index, output_tokens: 500 },
    calls: [
      ...(index < (paramErrors[id] ?? 0) ? [{ tool: expectTool, arguments: { bad: true }, outcome: "param_error" }] : []),
      ...(index < count ? [{ tool: expectTool, arguments: {}, outcome: "fixture" }] : [{ tool: "jobnimbus_get_task", arguments: {}, outcome: "fixture" }]),
    ],
    error: errored.includes(`${id}:${index + 1}`) ? "timed out" : null,
    checks: { model_reported: "claude-sonnet-5-6" },
  }))));
  return { format: "ops-eval-results/1", started_at: startedAt, model, harness, catalog: { profile, sha256: catalogSha, write_tools: [], definition_tokens: tokens }, tasks, runs: allRuns };
}

const S3 = { a: 3, b: 3, c: 2 };

describe("evaluation compare: the adoption rule", () => {
  it("adopts when the candidate passes as often, with no more parameter errors", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, tokens: 17_000, catalogSha: "sha-candidate" })] });
    expect(outcome.decision).toBe("adopt");
    expect(outcome.warnings).toEqual([]);
    expect(outcome.tiers[0]).toMatchObject({ tier: "S", decision: "adopt", tasks: 3, runs_per_task: 3 });
    expect(outcome.tiers[0]!.baseline).toMatchObject({ passes: 8, runs: 9, param_errors: 0, definition_tokens: 20_000, median_input_tokens: 30_001, median_output_tokens: 500 });
    expect(outcome.tiers[0]!.candidate).toMatchObject({ definition_tokens: 17_000 });
  });

  it("adopts a candidate that passes more", () => {
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: { a: 3, b: 3, c: 3 } })] }).decision).toBe("adopt");
  });

  it("rejects a candidate short by two passes", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: { a: 2, b: 2, c: 2 } })] });
    expect(outcome.decision).toBe("reject");
    expect(outcome.tiers[0]!.reasons).toContain("candidate passes 6, baseline 8");
  });

  it("asks for a tie-break when a tier is short by exactly one pass in 3 runs", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: { a: 3, b: 2, c: 2 } })] });
    expect(outcome.decision).toBe("tie-break");
    expect(outcome.tiers[0]!.reasons.join(" ")).toContain("run 3 more of each");
  });

  it("decides the tie-break on the 6-run totals with the same rule (files merged per side)", () => {
    const secondRound = (passes: Record<string, number>, catalogSha = "sha-catalog") => results({ passes, startedAt: "2026-12-08T18:00:00Z", catalogSha });
    const stillShort = compareResults({
      baseline: [results({ passes: S3 }), secondRound(S3)],
      candidate: [results({ passes: { a: 3, b: 2, c: 2 }, catalogSha: "sha-candidate" }), secondRound(S3, "sha-candidate")],
    });
    expect(stillShort.tiers[0]!.runs_per_task).toBe(6);
    expect(stillShort.decision).toBe("reject");
    const caughtUp = compareResults({
      baseline: [results({ passes: S3 }), secondRound(S3)],
      candidate: [results({ passes: { a: 3, b: 2, c: 2 } }), secondRound({ a: 3, b: 3, c: 3 })],
    });
    expect(caughtUp.decision).toBe("adopt");
  });

  it("rejects when one task loses 2 passes even if the totals hold", () => {
    const outcome = compareResults({ baseline: [results({ passes: { a: 3, b: 1, c: 1 } })], candidate: [results({ passes: { a: 1, b: 2, c: 2 } })] });
    expect(outcome.decision).toBe("reject");
    expect(outcome.tiers[0]!.dropped_tasks).toEqual([{ task: "a", baseline: 3, candidate: 1 }]);
    expect(outcome.tiers[0]!.reasons).toContain("task a lost 2 passes (3 to 1)");
  });

  it("does not offer a tie-break when a task dropped 2 passes", () => {
    const outcome = compareResults({ baseline: [results({ passes: { a: 3, b: 1, c: 1 } })], candidate: [results({ passes: { a: 1, b: 2, c: 1 } })] });
    expect(outcome.decision).toBe("reject");
  });

  it("rejects more parameter errors, even with equal passes", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, paramErrors: { a: 1 } })] });
    expect(outcome.decision).toBe("reject");
    expect(outcome.tiers[0]!.reasons).toContain("candidate parameter errors 1, baseline 0");
  });

  it("does not offer a tie-break when parameter errors also grew", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: { a: 3, b: 2, c: 2 }, paramErrors: { b: 1 } })] });
    expect(outcome.decision).toBe("reject");
  });

  it("accepts fewer parameter errors", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3, paramErrors: { a: 2 } })], candidate: [results({ passes: S3, paramErrors: { a: 1 } })] });
    expect(outcome.decision).toBe("adopt");
  });

  it("needs every tier to hold: tier L rejecting rejects the batch", () => {
    const outcome = compareResults({
      baseline: [results({ passes: S3 })],
      candidate: [results({ passes: S3, passesL: { l1: 1, l2: 3 } })],
    });
    expect(outcome.decision).toBe("reject");
    expect(outcome.tiers.map((tier: { tier: string; decision: string }) => [tier.tier, tier.decision])).toEqual([["S", "adopt"], ["L", "reject"]]);
    expect(outcome.warnings).toEqual([]);
  });

  it("rejects when one tier rejects and the other only needs a tie-break", () => {
    const outcome = compareResults({
      baseline: [results({ passes: S3 })],
      candidate: [results({ passes: { a: 3, b: 3, c: 1 }, passesL: { l1: 1, l2: 3 } })],
    });
    expect(outcome.decision).toBe("reject");
  });

  it("refuses to decide when a tier was not measured: the rule needs both tiers", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3, passesL: {} })], candidate: [results({ passes: S3, passesL: {} })] });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems).toContain("tier L was not measured; the adoption rule needs both tiers before a change is adopted");
  });
});

describe("evaluation compare: inputs that cannot be compared", () => {
  it("refuses runs that ended in an error", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, errored: ["a:1"] })] });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.tiers[0]!.reasons[0]).toContain("1 run(s) ended in an error");
  });

  it("refuses different models", () => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, model: "opus" })] });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems[0]).toContain("different models");
  });

  it("refuses different office days unless allowed, then notes it", () => {
    const late = results({ passes: S3, startedAt: "2026-12-09T15:00:00Z" });
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [late] }).decision).toBe("invalid");
    const allowed = compareResults({ baseline: [results({ passes: S3 })], candidate: [late], allowDifferentDays: true });
    expect(allowed.decision).toBe("adopt");
    expect(allowed.warnings[0]).toContain("different days");
  });

  it("uses office time for the day: 11 pm in New York is still the same day", () => {
    const evening = results({ passes: S3, startedAt: "2026-12-09T04:00:00Z" });
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [evening] }).decision).toBe("adopt");
  });

  it("refuses different tasks, different expectations and unequal run counts", () => {
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: { a: 3, b: 3 } })] }).decision).toBe("invalid");
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, expectTool: "jobnimbus_get_task" })] }).decision).toBe("invalid");
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, runs: 4 })] }).decision).toBe("invalid");
  });

  it("refuses an empty comparison", () => {
    expect(() => compareResults({ baseline: [], candidate: [results({ passes: S3 })] })).toThrow(/No baseline results/);
  });

  it("maps decisions to exit codes", () => {
    expect(EXIT_CODES).toEqual({ adopt: 0, reject: 1, "tie-break": 2, invalid: 3 });
  });
});

describe("evaluation compare: edge cases", () => {
  it("refuses run counts other than 3 per task (or 6 after a tie-break)", () => {
    const one = compareResults({ baseline: [results({ passes: { a: 1 }, passesL: { l1: 1 }, runs: 1 })], candidate: [results({ passes: { a: 1 }, passesL: { l1: 1 }, runs: 1 })] });
    expect(one.decision).toBe("invalid");
    expect(one.tiers[0]!.reasons[0]).toContain("needs 3 runs per task (6 after a tie-break); found 1");
  });

  it.each([
    ["Claude Code versions", { harness: { claude_version: "2.1.341 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: "abc", effort: "default" } }],
    ["efforts", { harness: { claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: "abc", effort: "high" } }],
    ["system prompts", { harness: { claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: "other", effort: "default" } }],
    ["profiles", { profile: "ops" }],
  ])("refuses runs made with different %s", (_label, change) => {
    const outcome = compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, ...change })] });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems.join(" ")).toMatch(/different (harness|catalog profiles)/);
  });

  it("accepts tier S and tier L files whose system prompts differ by tier (each task set pins its own today)", () => {
    const harness = (sha: string) => ({ claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: sha, effort: "default" });
    const side = (catalogSha: string, lSha = "prompt-L") => [
      results({ passes: S3, passesL: {}, harness: harness("prompt-S"), catalogSha }),
      results({ passes: {}, passesL: { l1: 3, l2: 3 }, harness: harness(lSha), catalogSha }),
    ];
    const outcome = compareResults({ baseline: side("sha-base"), candidate: side("sha-candidate") });
    expect(outcome.problems).toEqual([]);
    expect(outcome.decision).toBe("adopt");
    expect(outcome.tiers.map((tier) => tier.tier)).toEqual(["S", "L"]);
    // Within one tier the two sides must still match.
    const mismatch = compareResults({ baseline: side("sha-base"), candidate: side("sha-candidate", "prompt-L-other") });
    expect(mismatch.decision).toBe("invalid");
    expect(mismatch.problems).toEqual(["tier L: the runs used different harness settings (system prompt); a comparison needs the same harness"]);
  });

  it("refuses a task whose prompt or fixtures changed between the sides", () => {
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, prompt: "reworded" })] }).decision).toBe("invalid");
    expect(compareResults({ baseline: [results({ passes: S3 })], candidate: [results({ passes: S3, fixturesSha: "changed" })] }).decision).toBe("invalid");
  });

  it("refuses one side merged from files of different catalogs", () => {
    const outcome = compareResults({
      baseline: [results({ passes: S3 }), results({ passes: S3, catalogSha: "sha-candidate" })],
      candidate: [results({ passes: S3, catalogSha: "sha-candidate" }), results({ passes: S3, catalogSha: "sha-candidate" })],
    });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems).toContain("baseline: the merged files were run on different catalogs");
  });

  it("is invalid with the harness-settings problem when one side's env has CLAUDE_CODE_DISABLE_CURRENT_DATE and the other does not", () => {
    const withDateOff = { claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: { CLAUDE_CODE_DISABLE_CURRENT_DATE: "1" }, system_prompt_sha256: "abc", effort: "default" };
    const without = { claude_version: "2.1.340 (Claude Code)", args: ["-p"], env: {}, system_prompt_sha256: "abc", effort: "default" };
    const outcome = compareResults({
      baseline: [results({ passes: S3, harness: without })],
      candidate: [results({ passes: S3, harness: withDateOff })],
    });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems.join(" ")).toMatch(/different harness settings/);
  });
});

function withReported(file: ReturnType<typeof results>, reported: string | null, errored: string[] = []) {
  return {
    ...file,
    runs: file.runs.map((run: { task_id: string; run: number; error: string | null; checks?: object }) => ({
      ...run,
      error: errored.includes(`${run.task_id}:${run.run}`) ? "timed out" : run.error,
      checks: reported === null ? {} : { model_reported: reported },
    })),
  };
}

describe("evaluation compare: reported models", () => {
  it("accepts a requested alias that differs from the reported name", () => {
    const outcome = compareResults({
      baseline: [withReported(results({ passes: S3, model: "sonnet" }), "claude-sonnet-5-6")],
      candidate: [withReported(results({ passes: S3, model: "sonnet" }), "claude-sonnet-5-6")],
    });
    expect(outcome.decision).toBe("adopt");
    expect(outcome.problems).toEqual([]);
  });

  it("refuses different reported models within one file", () => {
    const mixed = withReported(results({ passes: S3 }), "claude-sonnet-5-6");
    mixed.runs[0] = { ...mixed.runs[0]!, checks: { model_reported: "claude-opus-5-6" } };
    const outcome = compareResults({
      baseline: [mixed],
      candidate: [withReported(results({ passes: S3 }), "claude-sonnet-5-6")],
    });
    expect(outcome.decision).toBe("invalid");
    expect(outcome.problems.join(" ")).toMatch(/reported model/);
  });

  it("refuses different reported models across files and across sides", () => {
    const acrossFiles = compareResults({
      baseline: [
        withReported(results({ passes: S3 }), "claude-sonnet-5-6"),
        withReported(results({ passes: S3, startedAt: "2026-12-08T18:00:00Z" }), "claude-opus-5-6"),
      ],
      candidate: [
        withReported(results({ passes: S3 }), "claude-sonnet-5-6"),
        withReported(results({ passes: S3, startedAt: "2026-12-08T18:00:00Z" }), "claude-sonnet-5-6"),
      ],
    });
    expect(acrossFiles.decision).toBe("invalid");
    expect(acrossFiles.problems.join(" ")).toMatch(/reported model/);

    const acrossSides = compareResults({
      baseline: [withReported(results({ passes: S3 }), "claude-sonnet-5-6")],
      candidate: [withReported(results({ passes: S3 }), "claude-opus-5-6")],
    });
    expect(acrossSides.decision).toBe("invalid");
    expect(acrossSides.problems.join(" ")).toMatch(/reported model/);
  });

  it("refuses a run without an error that has no reported model, and allows an errored run to lack it", () => {
    const missing = compareResults({
      baseline: [withReported(results({ passes: S3 }), null)],
      candidate: [withReported(results({ passes: S3 }), "claude-sonnet-5-6")],
    });
    expect(missing.decision).toBe("invalid");
    expect(missing.problems.join(" ")).toMatch(/reported model/);

    const errored = withReported(results({ passes: S3, errored: ["a:1"] }), "claude-sonnet-5-6", ["a:1"]);
    errored.runs[0] = { ...errored.runs[0]!, checks: {} };
    const allowedMissing = compareResults({
      baseline: [errored],
      candidate: [withReported(results({ passes: S3 }), "claude-sonnet-5-6")],
    });
    expect(allowedMissing.problems.join(" ")).not.toMatch(/no reported model/);
  });
});

describe("evaluation compare: business profile time zone", () => {
  it("uses the mocked office time zone for the comparison day", async () => {
    vi.resetModules();
    vi.doMock("../src/business/profile.ts", () => ({
      COMPANY: { name: "Example Roofing LLC", serverDisplayName: "Example Roofing", adminContact: "the Example Roofing administrator" },
      OFFICE_TIME_ZONE: "Asia/Tokyo",
    }));
    const { compareResults: compare } = await import("../scripts/evals/compare.mjs");
    const baseline = withReported(results({ passes: S3, startedAt: "2026-12-09T04:00:00Z" }), "claude-sonnet-5-6");
    const candidate = withReported(results({ passes: S3, startedAt: "2026-12-09T06:00:00Z" }), "claude-sonnet-5-6");
    const outcome = compare({ baseline: [baseline], candidate: [candidate] });
    expect(outcome.days).toEqual(["2026-12-09"]);
    expect(outcome.decision).toBe("adopt");
    vi.doUnmock("../src/business/profile.ts");
    vi.resetModules();
  });
});
