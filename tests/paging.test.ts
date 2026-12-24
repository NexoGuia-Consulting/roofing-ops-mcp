import { describe, expect, it } from "vitest";
import { cutPageWarning, scanEnd, scanStopWarning } from "../src/jobnimbus/paging.js";

describe("scanEnd", () => {
  it.each([
    ["short with higher count", 10, 0, 3, 10, "cut_page"],
    ["empty with higher count", 10, 0, 0, 5, "cut_page"],
    ["short last page equal to the count", 10, 0, 4, 4, "complete"],
    ["empty page with count 0", 10, 0, 0, 0, "complete"],
    ["no count", 10, 0, 3, null, "complete"],
    ["full page with more", 10, 0, 10, 25, "more"],
    ["full page at the count", 10, 0, 10, 10, "complete"],
    ["full page with no count", 10, 0, 10, null, "more"],
    ["empty last page after a full page at the count", 10, 10, 0, 10, "complete"],
  ] as const)("%s", (_name, size, from, received, total, expected) => {
    expect(scanEnd(size)(from, received, total)).toBe(expected);
  });

  it("uses the last count when a later short page has none of its own", () => {
    const ends = scanEnd(10);
    expect(ends(0, 10, 25)).toBe("more");
    expect(ends(10, 3, null)).toBe("cut_page");
    const empty = scanEnd(10);
    expect(empty(0, 10, 15)).toBe("more");
    expect(empty(10, 0, null)).toBe("cut_page");
  });

  it("keeps a later empty page complete when the last count is already reached", () => {
    const ends = scanEnd(10);
    expect(ends(0, 10, null)).toBe("more");
    expect(ends(10, 0, 10)).toBe("complete");
  });

  it("keeps a later empty page with no count complete", () => {
    const ends = scanEnd(10);
    expect(ends(0, 10, null)).toBe("more");
    expect(ends(10, 0, null)).toBe("complete");
  });
});

describe("cutPageWarning", () => {
  it("names the records and does not say More than", () => {
    const text = cutPageWarning("jobs");
    expect(text).toMatch(/fewer jobs than its own count/);
    expect(text).toMatch(/lower bound/);
    expect(text).toMatch(/Repeat the same call/);
    expect(text).not.toMatch(/More than/);
    expect(text).not.toMatch(/—/);
  });
});

describe("scanStopWarning", () => {
  it("keeps the page-limit text and uses the cut-page wording", () => {
    expect(scanStopWarning(null, "More than 10 jobs", "jobs")).toBeNull();
    expect(scanStopWarning("page_limit", "More than 10 jobs", "jobs")).toBe("More than 10 jobs");
    expect(scanStopWarning("cut_page", "More than 10 jobs", "jobs")).toBe(cutPageWarning("jobs"));
  });
});
