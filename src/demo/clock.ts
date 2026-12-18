import { OFFICE_TIME_ZONE } from "../business/profile.js";
import { cutoffToUnix } from "../jobnimbus/operational-reads.js";

/**
 * The demo's calendar. Every date in the demo data is relative to the office
 * day the server started on, so the same start gives the same data and a
 * later start gives the same records with their dates moved. The day is fixed
 * at the start: a demo recorded across midnight keeps the earlier day.
 */

const DAY_MS = 86_400_000;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface DemoClock {
  /** The start, in milliseconds. */
  readonly startedAt: number;
  /** The office day of the start, YYYY-MM-DD. */
  readonly today: string;
  /** The office day `offset` days from today, YYYY-MM-DD. */
  iso(offset: number): string;
  /** The same day as MM/DD/YYYY, the form JobNimbus returns all-day dates in. */
  usDate(offset: number): string;
  /** Unix seconds of office time `time` (HH:mm, default midnight) on the day `offset` days from today. */
  at(offset: number, time?: string): number;
  /**
   * The day offset of business day `n` (Monday to Friday): 0 is today when it
   * is a weekday, else the next Monday; 1 is the business day after that;
   * -1 is the last business day before today.
   */
  businessDay(n: number): number;
}

export function createDemoClock(startedAt: number, timeZone: string = OFFICE_TIME_ZONE): DemoClock {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(startedAt));
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  const base = Date.UTC(year, month - 1, day);
  const dateOf = (offset: number) => new Date(base + offset * DAY_MS);
  const iso = (offset: number) => dateOf(offset).toISOString().slice(0, 10);
  const weekend = (offset: number) => [0, 6].includes(dateOf(offset).getUTCDay());

  return {
    startedAt,
    today,
    iso,
    usDate(offset) {
      const [y, m, d] = iso(offset).split("-");
      return `${m}/${d}/${y}`;
    },
    at(offset, time = "00:00") {
      if (!TIME.test(time)) throw new Error(`Demo time "${time}" is not HH:mm.`);
      return cutoffToUnix(`${iso(offset)}T${time}`, timeZone);
    },
    businessDay(n) {
      let offset = 0;
      if (n >= 0) {
        while (weekend(offset)) offset += 1;
        for (let left = n; left > 0; left -= 1) {
          offset += 1;
          while (weekend(offset)) offset += 1;
        }
      } else {
        for (let left = -n; left > 0; left -= 1) {
          offset -= 1;
          while (weekend(offset)) offset -= 1;
        }
      }
      return offset;
    },
  };
}
