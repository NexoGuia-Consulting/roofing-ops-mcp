/**
 * Note text compared the way JobNimbus stores it: CRLF read as LF and
 * trailing whitespace dropped. Shared by the work order create read-back and
 * the work order notes on finance reads, so both compare text the same way.
 */

/** Normalized note text; "" when the value is not a string or is blank. */
export function normalizedNote(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n/g, "\n").replace(/\s+$/, "") : "";
}

/** True when both values are strings holding the same normalized text. */
export function sameText(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && normalizedNote(a) === normalizedNote(b);
}
