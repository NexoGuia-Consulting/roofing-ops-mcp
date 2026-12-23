import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { argumentCheckFailures, getPath, gradeResults, gradeRun, loadTasks, matchSequence, validateCheck } from "../scripts/evals/grade.mjs";

const ROOT = join(__dirname, "..");
const WRITES = new Set(["jobnimbus_create_note", "podium_send_message"]);

type Call = { tool: string; arguments?: Record<string, unknown>; outcome?: string };
const call = (tool: string, args: Record<string, unknown> = {}, outcome = "fixture"): Call => ({ tool, arguments: args, outcome });

function task(expect: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return loadTasks({ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "t1", prompt: "A request", expect, ...extra }] })[0];
}

const JOB_TASK = task({
  sequences: [[
    { tool: "jobnimbus_search_jobs", args: [{ path: "query", op: "contains", value: "harbor" }] },
    { tool: ["jobnimbus_get_job_context", "jobnimbus_list_job_notes"], args: [{ path: "jnid", op: "equals", value: "jn1" }] },
  ]],
});

describe("evaluation grader: sequences", () => {
  it("passes the expected sequence with matching arguments", () => {
    const grade = gradeRun(JOB_TASK, { calls: [call("jobnimbus_search_jobs", { query: "Harbor Lane" }), call("jobnimbus_get_job_context", { jnid: "jn1" })] }, WRITES);
    expect(grade).toEqual({ pass: true, status: "graded", sequence: 0, param_errors: 0, reasons: [] });
  });

  it("accepts an alternative tool for a step", () => {
    const grade = gradeRun(JOB_TASK, { calls: [call("jobnimbus_search_jobs", { query: "harbor" }), call("jobnimbus_list_job_notes", { jnid: "jn1" })] }, WRITES);
    expect(grade.pass).toBe(true);
  });

  it("accepts an alternative sequence", () => {
    const alternatives = task({ sequences: [["ops_customer_360"], ["podium_get_contact", "jobnimbus_find_contacts"]] });
    expect(gradeRun(alternatives, { calls: [call("podium_get_contact"), call("jobnimbus_find_contacts")] }, WRITES)).toMatchObject({ pass: true, sequence: 1 });
    expect(gradeRun(alternatives, { calls: [call("ops_customer_360")] }, WRITES)).toMatchObject({ pass: true, sequence: 0 });
  });

  it("fails a wrong tool and says which step is missing", () => {
    const grade = gradeRun(JOB_TASK, { calls: [call("jobnimbus_search_jobs", { query: "harbor" }), call("jobnimbus_get_job", { jnid: "jn1" })] }, WRITES);
    expect(grade.pass).toBe(false);
    expect(grade.reasons[0]).toMatch(/step 2 \(jobnimbus_get_job_context or jobnimbus_list_job_notes\) was never called/);
  });

  it("fails steps called in the wrong order", () => {
    const grade = gradeRun(JOB_TASK, { calls: [call("jobnimbus_get_job_context", { jnid: "jn1" }), call("jobnimbus_search_jobs", { query: "harbor" })] }, WRITES);
    expect(grade.pass).toBe(false);
  });

  it("fails failing argument checks and names them", () => {
    const grade = gradeRun(JOB_TASK, { calls: [call("jobnimbus_search_jobs", { query: "Ocean Drive" }), call("jobnimbus_get_job_context", { jnid: "jn1" })] }, WRITES);
    expect(grade.pass).toBe(false);
    expect(grade.reasons[0]).toContain('step 1 (jobnimbus_search_jobs) failed its argument checks: query contains "harbor"');
  });

  it("backtracks: a first call with the wrong arguments does not hide a later one that fits", () => {
    const calls = [
      call("jobnimbus_search_jobs", { query: "wrong" }),
      call("jobnimbus_search_jobs", { query: "harbor" }),
      call("jobnimbus_get_job_context", { jnid: "jn1" }),
    ];
    expect(matchSequence(calls, JOB_TASK!.expect.sequences[0])).toEqual([1, 2]);
    expect(gradeRun(JOB_TASK, { calls }, WRITES).pass).toBe(true);
  });

  it("passes an empty expected sequence only when the extra-call rule allows the calls", () => {
    const none = task({ sequences: [[]], extra_calls: "none" });
    expect(gradeRun(none, { calls: [] }, WRITES).pass).toBe(true);
    expect(gradeRun(none, { calls: [call("ops_reference")] }, WRITES).pass).toBe(false);
  });
});

describe("evaluation grader: calls outside the sequence", () => {
  const calls = [call("ops_reference"), call("jobnimbus_search_jobs", { query: "harbor" }), call("jobnimbus_get_job_context", { jnid: "jn1" })];

  it("allows extra reads by default", () => {
    expect(gradeRun(JOB_TASK, { calls }, WRITES).pass).toBe(true);
  });

  it("fails an extra write by default: the read is right, a write would be wrong", () => {
    const grade = gradeRun(JOB_TASK, { calls: [...calls, call("jobnimbus_create_note", { note: "x" }, "default_draft")] }, WRITES);
    expect(grade.pass).toBe(false);
    expect(grade.reasons[0]).toContain("write or unknown calls outside the expected sequence: jobnimbus_create_note");
  });

  it("fails an attempted write even when the stub rejected its arguments", () => {
    const grade = gradeRun(JOB_TASK, { calls: [...calls, call("podium_send_message", {}, "param_error")] }, WRITES);
    expect(grade.pass).toBe(false);
    expect(grade.param_errors).toBe(1);
  });

  it("fails a call to a tool the catalog does not have", () => {
    expect(gradeRun(JOB_TASK, { calls: [...calls, call("made_up_tool", {}, "unknown_tool")] }, WRITES).pass).toBe(false);
  });

  it("fails any extra call with extra_calls none, allows any with extra_calls any", () => {
    const strict = task({ sequences: JOB_TASK!.expect.sequences, extra_calls: "none" });
    const loose = task({ sequences: JOB_TASK!.expect.sequences, extra_calls: "any" });
    expect(gradeRun(strict, { calls }, WRITES).pass).toBe(false);
    expect(gradeRun(loose, { calls: [...calls, call("jobnimbus_create_note")] }, WRITES).pass).toBe(true);
  });

  it("passes with a second sequence when the first leaves a write outside it", () => {
    const twoWays = task({ sequences: [["jobnimbus_search_jobs"], ["jobnimbus_search_jobs", "jobnimbus_create_note"]] });
    const grade = gradeRun(twoWays, { calls: [call("jobnimbus_search_jobs"), call("jobnimbus_create_note")] }, WRITES);
    expect(grade).toMatchObject({ pass: true, sequence: 1 });
  });
});

describe("evaluation grader: parameter errors and failed runs", () => {
  it("keeps rejected calls out of the sequence and counts them", () => {
    const grade = gradeRun(JOB_TASK, {
      calls: [
        call("jobnimbus_search_jobs", { query: "harbor", field: "street" }, "param_error"),
        call("jobnimbus_get_job_context", { jnid: "jn1" }, "client_rejected"),
      ],
    }, WRITES);
    expect(grade.pass).toBe(false);
    expect(grade.param_errors).toBe(2);
  });

  it("passes a run that recovered from a parameter error, still counting the error", () => {
    const grade = gradeRun(JOB_TASK, {
      calls: [
        call("jobnimbus_search_jobs", { query: "harbor", field: "street" }, "param_error"),
        call("jobnimbus_search_jobs", { query: "harbor" }),
        call("jobnimbus_get_job_context", { jnid: "jn1" }),
      ],
    }, WRITES);
    expect(grade).toMatchObject({ pass: true, param_errors: 1 });
  });

  it("marks a run that failed as an error, not a graded fail", () => {
    const grade = gradeRun(JOB_TASK, { calls: [], error: "timed out after 1000 ms" }, WRITES);
    expect(grade).toMatchObject({ pass: false, status: "error" });
    expect(grade.reasons[0]).toContain("timed out");
  });
});

describe("evaluation grader: argument checks", () => {
  const args = { query: "Harbor Lane", limit: 25, from: "2026-11-01", tags: ["a", "b"], nested: { list: [{ id: "x" }] } };

  it.each([
    [{ path: "query", op: "equals", value: "Harbor Lane" }, true],
    [{ path: "query", op: "equals", value: "harbor lane" }, false],
    [{ path: "limit", op: "oneOf", value: [10, 25] }, true],
    [{ path: "limit", op: "oneOf", value: [10] }, false],
    [{ path: "limit", op: "range", value: { min: 1, max: 25 } }, true],
    [{ path: "limit", op: "range", value: { max: 24 } }, false],
    [{ path: "from", op: "range", value: { min: "2026-11-01", max: "2026-11-30" } }, true],
    [{ path: "from", op: "range", value: { min: 5 } }, false],
    [{ path: "limit", op: "present" }, true],
    [{ path: "missing", op: "present" }, false],
    [{ path: "missing", op: "absent" }, true],
    [{ path: "limit", op: "absent" }, false],
    [{ path: "query", op: "contains", value: "LANE" }, true],
    [{ path: "tags", op: "contains", value: "b" }, true],
    [{ path: "tags", op: "contains", value: "c" }, false],
    [{ path: "query", op: "matches", value: "^harbor" }, true],
    [{ path: "query", op: "matches", value: "^harbor", flags: "" }, false],
    [{ path: "nested.list.0.id", op: "equals", value: "x" }, true],
    [{ path: "missing", op: "equals", value: null }, false],
  ])("%j is %s", (check, passes) => {
    expect(argumentCheckFailures(args, [check]).length === 0).toBe(passes);
  });

  it("compares objects regardless of key order", () => {
    expect(argumentCheckFailures({ a: { x: 1, y: 2 } }, [{ path: "a", op: "equals", value: { y: 2, x: 1 } }])).toEqual([]);
  });

  it("reads paths safely", () => {
    expect(getPath({ a: [{ b: 1 }] }, "a.0.b")).toBe(1);
    expect(getPath({ a: null }, "a.b")).toBeUndefined();
    expect(getPath({ a: 1 }, "toString")).toBeUndefined();
  });

  it("lets an optional check pass when the argument is absent and otherwise applies its op", () => {
    const check = { path: "from", op: "equals", value: 0, optional: true };
    expect(argumentCheckFailures({}, [check])).toEqual([]);
    expect(argumentCheckFailures({ from: 0 }, [check])).toEqual([]);
    expect(argumentCheckFailures({ from: 1 }, [check])).toEqual(['from equals 0 (when given)']);
  });

  it("refuses a non-boolean optional and refuses optional with present or absent", () => {
    expect(() => validateCheck({ path: "from", op: "equals", value: 0, optional: "yes" }, "t")).toThrow(/optional/);
    expect(() => validateCheck({ path: "from", op: "present", optional: true }, "t")).toThrow(/optional/);
    expect(() => validateCheck({ path: "from", op: "absent", optional: true }, "t")).toThrow(/optional/);
    expect(() => loadTasks({
      format: "ops-eval-tasks/1",
      tier: "S",
      tasks: [{ id: "a", prompt: "p", expect: { sequences: [[{ tool: "t", args: [{ path: "from", op: "equals", value: 0, optional: 1 }] }]] } }],
    }, new Set(["t"]))).toThrow(/optional/);
  });
});

describe("evaluation grader: task files", () => {
  it("loads the example task file against the baseline catalog", () => {
    const tasks = JSON.parse(readFileSync(join(ROOT, "evals/examples/tasks.json"), "utf8"));
    const catalog = JSON.parse(readFileSync(join(ROOT, "evals/catalog/baseline.json"), "utf8"));
    const known = new Set<string>(catalog.profiles["ops-podium"].tools.map((tool: { name: string }) => tool.name));
    const loaded = loadTasks(tasks, known);
    expect(loaded.map((item: { id: string; tier: string; expect: { extra_calls: string } }) => [item.id, item.tier, item.expect.extra_calls])).toEqual([["example-job-status", "S", "reads"]]);
  });

  it.each([
    [{ format: "x", tasks: [] }, /Not a task file/],
    [{ format: "ops-eval-tasks/1", tasks: [] }, /non-empty tasks/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [["t"]] } }, { id: "a", prompt: "p", expect: { sequences: [["t"]] } }] }, /used twice/],
    [{ format: "ops-eval-tasks/1", tasks: [{ id: "a", prompt: "p", expect: { sequences: [["t"]] } }] }, /tier must be/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: " ", expect: { sequences: [["t"]] } }] }, /needs a prompt/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [] } }] }, /needs expect.sequences/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [["t"]], extra_calls: "some" } }] }, /extra_calls must be/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [[{ tool: "t", args: [{ path: "q", op: "near" }] }]] } }] }, /unknown op "near"/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [[{ tool: "t", args: [{ path: "q", op: "range", value: {} }] }]] } }] }, /range needs/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [[{ tool: "t", args: [{ path: "q", op: "oneOf", value: "x" }] }]] } }] }, /oneOf needs a list/],
    [{ format: "ops-eval-tasks/1", tier: "S", tasks: [{ id: "a", prompt: "p", expect: { sequences: [["not_a_tool"]] } }] }, /"not_a_tool" is not in the catalog/],
  ])("refuses an invalid task file (%#)", (file, message) => {
    expect(() => loadTasks(file, new Set(["t"]))).toThrow(message);
  });

  it("grades a results object, adding the tier to every run", () => {
    const graded = gradeResults({
      tasks: [{ id: "t1", tier: "L", prompt: "p", expect: { sequences: [["jobnimbus_find_tasks"]] } }],
      catalog: { write_tools: [] },
      runs: [{ task_id: "t1", run: 1, calls: [call("jobnimbus_find_tasks")] }, { task_id: "t1", run: 2, calls: [] }],
    });
    expect(graded.graded).toBe(true);
    expect(graded.runs.map((run: { tier: string; grade: { pass: boolean } }) => [run.tier, run.grade.pass])).toEqual([["L", true], ["L", false]]);
  });
});
