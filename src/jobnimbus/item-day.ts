import { localDate } from "./jobs-by-status.js";
import { allDayDate } from "./office-time.js";

/**
 * Calendar days of tasks and work orders. JobNimbus stores an all-day item at
 * midnight UTC, which is the evening before in office time, so its day comes
 * from the all-day date strings and never from the Unix fields.
 */

type Row = Record<string, unknown>;

/** The calendar day an item is on: its all-day start date when all-day, else its scheduled start in office time. */
export function itemDay(row: Row): string | null {
  if (row.all_day === true) { const d = allDayDate(row.all_day_start_date); if (d) return d; }
  return localDate(row.date_start);
}

/** The last calendar day of an item that starts on `start`, or null when it ends that day. An end at midnight belongs to the day before. */
export function itemEndDay(row: Row, start: string): string | null {
  const end = (row.all_day === true ? allDayDate(row.all_day_end_date) : null)
    ?? localDate(typeof row.date_end === "number" && row.date_end > 0 ? row.date_end - 1 : null);
  return end && end > start ? end : null;
}
