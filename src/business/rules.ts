import { key } from "../jobnimbus/settings.js";
import { BUSINESS_PROFILE, type BusinessProfile, type StatusCategory, type StatusCategoryRules } from "./profile.js";

/**
 * Business rules shown by ops_reference, built from the business profile.
 */

export type { StatusCategory } from "./profile.js";

const quoted = (names: readonly string[]) => names.map((value) => `"${value}"`);

/** "a", "a and b", "a, b and c". */
export function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** "a", "a or b", "a, b or c". */
function orList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
}

const WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
/** A small count as an English word ("six"); digits above twelve. */
export function numberWord(count: number): string {
  return Number.isInteger(count) && count >= 0 && count < WORDS.length ? WORDS[count]! : String(count);
}

/**
 * Category of a job status (loose match): lost (a lost prefix or a lost
 * status), closed_won, closed, or open (everything else).
 */
export function statusCategory(statusName: string, rules: StatusCategoryRules = BUSINESS_PROFILE.statusCategories): StatusCategory {
  const k = key(statusName);
  if (rules.lostPrefixes.some((prefix) => k.startsWith(key(prefix))) || rules.lost.some((status) => key(status) === k)) return "lost";
  if (rules.closedWon.some((status) => key(status) === k)) return "closed_won";
  if (rules.closed.some((status) => key(status) === k)) return "closed";
  return "open";
}

/** Which statuses are lost, in words: every status starting with "Lost", plus "Do Not Contact". */
export function lostRuleText(rules: StatusCategoryRules = BUSINESS_PROFILE.statusCategories): string {
  const prefixes = `every status starting with ${orList(quoted(rules.lostPrefixes))}`;
  return rules.lost.length === 0 ? prefixes : `${prefixes}, plus ${andList(quoted(rules.lost))}`;
}

/** Short English rules for assistants, one sentence each. */
export function businessRules(profile: BusinessProfile): string[] {
  const { statusCategories: categories, reports } = profile;
  const rules = [
    `Dates and times are office time (${profile.officeTimeZone}); give task dates as YYYY-MM-DD or YYYY-MM-DDTHH:mm.`,
    `Job status category: ${lostRuleText(categories)}, is lost.`,
  ];
  if (categories.closedWon.length > 0) {
    rules.push(`Job status category: ${andList(quoted(categories.closedWon))} ${categories.closedWon.length === 1 ? "is" : "are"} closed_won.`);
  }
  rules.push(categories.closed.length > 0
    ? `Job status category: ${andList(quoted(categories.closed))} ${categories.closed.length === 1 ? "is" : "are"} closed (not won); every other status is open.`
    : "Job status category: every other status is open.");
  rules.push(
    `An estimate sent ${reports.estimateFollowupDays} or more days ago and not signed is due for follow-up.`,
    "Use the exact workflow, status, task type and lead source names listed here; names are matched ignoring case and punctuation.",
    "A task's scheduled start (date_start) is not a completion deadline.",
    ...profile.instructions.extraRules,
  );
  return rules;
}

/** An estimate sent this many days ago or more, and not signed, is due for follow-up. */
export const ESTIMATE_FOLLOWUP_DAYS = BUSINESS_PROFILE.reports.estimateFollowupDays;

export const BUSINESS_RULES: readonly string[] = Object.freeze(businessRules(BUSINESS_PROFILE));
