import { z } from "zod";
import { JobNimbusApiError } from "./errors.js";
import { CUTOFF_DATE, cutoffToUnix } from "./operational-reads.js";
import { OFFICE_TIME_ZONE } from "../business/profile.js";

/** Largest Unix second accepted anywhere (9999-12-31T23:59:59Z); millisecond values are above it. */
export const MAX_UNIX_SECONDS = 253402300799;

/**
 * A task date as a coworker or an assistant writes it: YYYY-MM-DD (start of
 * that day, office time), YYYY-MM-DDTHH:mm (office time), an ISO date-time
 * with Z or an offset, or Unix seconds.
 */
export const taskDateSchema = z.union([
  z.number().int().min(0).max(MAX_UNIX_SECONDS),
  z.string().trim().regex(CUTOFF_DATE),
]);

export type TaskDate = z.infer<typeof taskDateSchema>;

const wallClock = new Intl.DateTimeFormat("en-US", {
  timeZone: OFFICE_TIME_ZONE, hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
});

function parts(seconds: number) {
  return Object.fromEntries(wallClock.formatToParts(new Date(seconds * 1000)).map((p) => [p.type, p.value]));
}

/** Unix seconds as "YYYY-MM-DD HH:mm EST|EDT" in office time; null for missing or zero. */
export function officeDateTime(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_UNIX_SECONDS) return null;
  const p = parts(seconds);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

/**
 * Converts a task date to Unix seconds. An office-time date-time that does not
 * exist (the hour skipped when daylight saving starts in March) is rejected;
 * one that happens twice (November) is read as the first, daylight-time one.
 */
export function taskDateToUnix(value: TaskDate, field: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UNIX_SECONDS) {
      throw new JobNimbusApiError(`Invalid ${field}: Unix seconds out of range (milliseconds are not accepted).`);
    }
    return value;
  }
  const text = value.trim();
  const match = CUTOFF_DATE.exec(text);
  if (!match) throw new JobNimbusApiError(`Invalid ${field}: use YYYY-MM-DD, YYYY-MM-DDTHH:mm (office time), an ISO date-time with offset, or Unix seconds.`);
  let seconds: number;
  try {
    seconds = cutoffToUnix(text);
  } catch {
    throw new JobNimbusApiError(`Invalid ${field}: that calendar date or time does not exist.`);
  }
  if (!match[7]) {
    // Offset-less input is office wall-clock time; it must read back the same.
    const p = parts(seconds);
    if (p.year !== match[1] || p.month !== match[2] || p.day !== match[3] || p.hour !== (match[4] ?? "00") || p.minute !== (match[5] ?? "00")) {
      throw new JobNimbusApiError(`Invalid ${field}: that office time does not exist (clocks skip that hour when daylight saving time starts). Pick another time.`);
    }
  }
  return seconds;
}

/** JobNimbus all-day dates are MM/DD/YYYY strings; returns YYYY-MM-DD or null. */
export function allDayDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const iso = `${m[3]}-${m[1]!.padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== iso ? null : iso;
}

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

/** The all-day fields of a task or work order, so its answer can show the right day; nothing for a timed one. */
export function allDayFields(row: Row) {
  if (row.all_day !== true) return {};
  const text = (value: unknown) => (allDayDate(value) ? (value as string) : null);
  return { all_day: true as const, all_day_start_date: text(row.all_day_start_date), all_day_end_date: text(row.all_day_end_date) };
}

/**
 * Adds a readable office-time sibling next to every Unix-seconds `date_*`
 * field (`date_start` gets `date_start_local`), at any depth. Existing keys
 * are never overwritten; values that are not Unix seconds are left alone.
 * An all-day record is stored at midnight UTC, the evening before in office
 * time, so its start and end show the all-day date instead of a time.
 */
export function withLocalDates<T>(value: T, depth = 0): T {
  if (depth > 8) return value;
  if (Array.isArray(value)) return value.map((item) => withLocalDates(item, depth + 1)) as T;
  if (!isRow(value)) return value;
  const out: Row = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = withLocalDates(child, depth + 1);
    const sibling = `${key}_local`;
    if (key.startsWith("date_") && !key.endsWith("_local") && !Object.hasOwn(value, sibling)
      && (child === null || (typeof child === "number" && Number.isFinite(child) && child >= 0 && child <= MAX_UNIX_SECONDS))) {
      const day = value.all_day === true && (key === "date_start" || key === "date_end") ? allDayDate(value[`all_day_${key.slice(5)}_date`]) : null;
      out[sibling] = day ?? officeDateTime(child);
    }
  }
  return out as T;
}
