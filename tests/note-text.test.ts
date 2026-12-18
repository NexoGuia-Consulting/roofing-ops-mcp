import { describe, expect, it } from "vitest";
import { normalizedNote, sameText } from "../src/jobnimbus/note-text.js";

describe("shared note text comparison", () => {
  it("ignores CRLF and trailing whitespace on either side", () => {
    expect(sameText("Line one\r\nLine two  \n", "Line one\nLine two")).toBe(true);
    expect(sameText("Line one\nLine two", "Line one\r\nLine two\r\n")).toBe(true);
    expect(sameText("Line one", "Line one more")).toBe(false);
  });

  it("is false when either value is not a string", () => {
    expect(sameText(null, "")).toBe(false);
    expect(sameText("", undefined)).toBe(false);
  });

  it("normalizes a blank or missing note to an empty string", () => {
    expect(normalizedNote("   \r\n\t")).toBe("");
    expect(normalizedNote(undefined)).toBe("");
    expect(normalizedNote(42)).toBe("");
    expect(normalizedNote("  Keep leading\r\n")).toBe("  Keep leading");
  });
});
