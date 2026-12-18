import { describe, expect, it } from "vitest";
import { DRAFT_ID_PATTERN, draftHash } from "../src/draft-id.js";

describe("draftHash", () => {
  it("gives fixed ids for fixed input", () => {
    // Fixed values: draftHash's output must never change, or drafts already shown would stop matching.
    expect(draftHash(["job-1", { sales_rep: "u1" }, { description: "New roof" }])).toBe("da68d7d34");
    expect(draftHash([{ type: "wo", items: [1, 2] }, ["a", "b"], ["wo-1"]])).toBe("d336dfab9");
    expect(draftHash([])).toBe("d741638a5");
  });

  it("matches the draft_id pattern and changes when any part changes", () => {
    const id = draftHash(["loc", "phone", "+15555550100", "Hello", null]);
    expect(id).toMatch(DRAFT_ID_PATTERN);
    expect(draftHash(["loc", "phone", "+15555550100", "Hello!", null])).not.toBe(id);
    expect(draftHash(["loc", "phone", "+15555550100", "Hello", null])).toBe(id);
  });
});
