import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SNAPSHOT_FORMAT,
  UPDATE_COMMAND,
  buildSnapshot,
  changedPaths,
  describeDifferences,
  diffSnapshots,
  isCanonicalText,
  normalize,
  SNAPSHOT_PATH,
  readSnapshot,
  serializeSnapshot,
} from "../scripts/evals/snapshot.mjs";

/**
 * What clients see in `tools/list` (and the server instructions) is committed
 * in evals/catalog/snapshot.json. A change to a tool's name, description,
 * schema or annotations fails here until the snapshot is updated on purpose:
 * `pnpm snapshot:update`, committed in the same pull request.
 */

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  title: `Title of ${name}`,
  description: `Answers ${name}.`,
  inputSchema: { type: "object", properties: { limit: { type: "integer", maximum: 50 } }, required: ["limit"] },
  annotations: { readOnlyHint: true },
  ...extra,
});

const snapshotOf = (profiles: Record<string, { instructions: string; tools: Array<Record<string, unknown>> }>) =>
  normalize({ format: SNAPSHOT_FORMAT, profiles });

describe("tools/list snapshot", () => {
  it("matches the code for readonly, ops and ops with Podium", async () => {
    const committed = readSnapshot();
    const built = await buildSnapshot();
    const differences = diffSnapshots(committed, built);
    expect(differences, describeDifferences(differences)).toEqual([]);
    // The file's raw text is exactly what the update command writes (normalized, stable text).
    expect(isCanonicalText(readFileSync(SNAPSHOT_PATH, "utf8"), built), `evals/catalog/snapshot.json is not in the form the update command writes; run \`${UPDATE_COMMAND}\``).toBe(true);
    expect(Object.keys(built.profiles).sort()).toEqual(["ops", "ops-podium", "readonly"]);
  }, 30_000);

  it("refuses a file with the same content but other formatting or key order", () => {
    const snapshot = snapshotOf({ ops: { instructions: "I", tools: [tool("a")] } });
    expect(isCanonicalText(serializeSnapshot(snapshot), snapshot)).toBe(true);
    expect(isCanonicalText(`${JSON.stringify(snapshot, null, 4)}\n`, snapshot)).toBe(false);
    expect(isCanonicalText(JSON.stringify(snapshot, null, 2), snapshot)).toBe(false);
    const reordered = { profiles: snapshot.profiles, format: snapshot.format };
    expect(isCanonicalText(`${JSON.stringify(reordered, null, 2)}\n`, snapshot)).toBe(false);
  });

  it("normalizes key order at every level and keeps array order", () => {
    const a = normalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 2 } });
    expect(JSON.stringify(a)).toBe('{"a":{"c":2,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(normalize({ x: undefined, y: null })).toEqual({ y: null });
  });

  it("names the field paths that changed in a tool", () => {
    const before = tool("a");
    const after = tool("a", {
      description: "Changed.",
      inputSchema: { type: "object", properties: { limit: { type: "integer", maximum: 100 }, from: { type: "integer" } }, required: ["limit"] },
      annotations: {},
    });
    expect(changedPaths(before, after)).toEqual([
      "annotations.readOnlyHint (removed)",
      "description",
      "inputSchema.properties.from (added)",
      "inputSchema.properties.limit.maximum",
    ]);
    expect(changedPaths(before, tool("a"))).toEqual([]);
    expect(changedPaths({ required: ["a", "b"] }, { required: ["b", "a"] })).toEqual(["required"]);
  });

  it("reports a changed description with the tool, the profile and the update command", () => {
    const expected = snapshotOf({ ops: { instructions: "I", tools: [tool("a"), tool("b")] } });
    const actual = snapshotOf({ ops: { instructions: "I", tools: [tool("a"), tool("b", { description: "New text." })] } });
    const lines = diffSnapshots(expected, actual);
    expect(lines).toEqual(["ops: b changed: description"]);
    const message = describeDifferences(lines);
    expect(message).toContain("ops: b changed: description");
    expect(message).toContain(UPDATE_COMMAND);
  });

  it("reports added, removed and reordered tools, instructions and profiles", () => {
    const expected = snapshotOf({
      readonly: { instructions: "R", tools: [tool("a")] },
      ops: { instructions: "I", tools: [tool("a"), tool("b"), tool("c")] },
    });
    const actual = snapshotOf({
      ops: { instructions: "I2", tools: [tool("c"), tool("a"), tool("d")] },
      "ops-podium": { instructions: "P", tools: [tool("a")] },
    });
    expect(diffSnapshots(expected, actual)).toEqual([
      "ops: server instructions changed",
      "ops: tool added: d",
      "ops: tool removed: b",
      "ops: tool order changed",
      "readonly: profile removed",
      "ops-podium: profile added",
    ]);
  });

  it("finds no difference between equal snapshots and refuses a duplicated tool", () => {
    const one = snapshotOf({ ops: { instructions: "I", tools: [tool("a"), tool("b")] } });
    expect(diffSnapshots(one, structuredClone(one))).toEqual([]);
    const duplicated = snapshotOf({ ops: { instructions: "I", tools: [tool("a"), tool("a")] } });
    expect(() => diffSnapshots(one, duplicated)).toThrow(/twice/);
  });
});
