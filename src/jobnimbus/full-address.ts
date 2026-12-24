/**
 * Reads a US state, ZIP+4 or country from the end of a pasted address, so a
 * job search can compare the state as a state and ignore the extra ZIP digits.
 */

import { leadingHouseNumber, STREET_TYPES, words } from "./text-match.js";

const STATE_NAMES: [string, string][] = [
  ["alabama", "AL"], ["alaska", "AK"], ["arizona", "AZ"], ["arkansas", "AR"], ["california", "CA"],
  ["colorado", "CO"], ["connecticut", "CT"], ["delaware", "DE"], ["florida", "FL"], ["georgia", "GA"],
  ["hawaii", "HI"], ["idaho", "ID"], ["illinois", "IL"], ["indiana", "IN"], ["iowa", "IA"],
  ["kansas", "KS"], ["kentucky", "KY"], ["louisiana", "LA"], ["maine", "ME"], ["maryland", "MD"],
  ["massachusetts", "MA"], ["michigan", "MI"], ["minnesota", "MN"], ["mississippi", "MS"], ["missouri", "MO"],
  ["montana", "MT"], ["nebraska", "NE"], ["nevada", "NV"], ["ohio", "OH"], ["oklahoma", "OK"],
  ["oregon", "OR"], ["pennsylvania", "PA"], ["tennessee", "TN"], ["texas", "TX"], ["utah", "UT"],
  ["vermont", "VT"], ["virginia", "VA"], ["washington", "WA"], ["wisconsin", "WI"], ["wyoming", "WY"],
  ["new hampshire", "NH"], ["new jersey", "NJ"], ["new mexico", "NM"], ["new york", "NY"],
  ["north carolina", "NC"], ["north dakota", "ND"], ["rhode island", "RI"], ["south carolina", "SC"],
  ["south dakota", "SD"], ["west virginia", "WV"], ["district of columbia", "DC"], ["puerto rico", "PR"],
];
const BY_JOINED = new Map<string, string>();
for (const [name, code] of STATE_NAMES) {
  BY_JOINED.set(name.replace(/ /g, ""), code);
  BY_JOINED.set(code.toLowerCase(), code);
}
// Longer names first so "West Virginia" wins over "Virginia".
const STATE = new RegExp(
  `(?:${[...STATE_NAMES].sort((a, b) => b[0].length - a[0].length).map(([name]) => name.replace(/ /g, "\\s+")).join("|")}|[A-Za-z]\\.[A-Za-z]\\.?|[A-Za-z]{2})$`,
  "i",
);
const COUNTRY = /(?:united states of america|united states|u\.s\.a\.?|usa|u\.s\.?|us)\.?$/i;
const ZIP = /(\d{5})(?:\s*[-\u2013]\s*(\d{4}))?$/;

export type FullAddress = {
  plain: string;
  rest: string;
  before: string;
  state: string | null;
  stateWords: string[];
  comma: boolean;
};

/** Code of a record state written as "OH", "Ohio", "O.H." or "New York", or null. */
export function stateCode(value: string): string | null {
  const joined = words(value).join("");
  return joined ? BY_JOINED.get(joined) ?? null : null;
}

function dropTrail(value: string): string {
  let text = value.trim();
  for (;;) {
    const stripped = text.replace(/[\s,;]+$/g, "");
    if (stripped !== text) { text = stripped; continue; }
    if (text.endsWith(".") && !/(?:^|[\s,])(?:[A-Za-z]\.){1,3}$/.test(text)) {
      text = text.slice(0, -1).trimEnd();
      continue;
    }
    break;
  }
  return text;
}

function peel(text: string, pattern: RegExp): { head: string; matched: string; comma: boolean } | null {
  const match = pattern.exec(text);
  if (!match || match.index === 0) return null;
  const before = text.slice(0, match.index);
  const sep = before.match(/[\s,]+$/);
  if (!sep) return null;
  const head = dropTrail(before.slice(0, before.length - sep[0].length));
  if (!head) return null;
  return { head, matched: match[0].trim(), comma: sep[0].includes(",") };
}

function looksLikeAddress(before: string): boolean {
  const list = words(before);
  if (list.length < 2) return false;
  if (leadingHouseNumber(before) !== null) return true;
  // A single letter such as "E" is a direction, not evidence of a street.
  return list.some((word) => word.length > 1 && STREET_TYPES.has(word));
}

/**
 * Null when the query is not a US address ending in a state, a ZIP+4 or a
 * country. `plain` drops the ZIP+4 extra digits and the country. `rest` is the
 * text before the state, plus the five-digit ZIP when one was read.
 */
export function readFullAddress(query: string): FullAddress | null {
  let text = dropTrail(query);
  let plain = text;
  const country = peel(text, COUNTRY);
  if (country) plain = text = country.head;

  let zip5: string | null = null;
  let zip4 = false;
  const zip = peel(text, ZIP);
  if (zip) {
    const parts = ZIP.exec(zip.matched);
    zip5 = parts?.[1] ?? null;
    zip4 = Boolean(parts?.[2]);
    text = zip.head;
    if (zip4 && zip5) plain = plain.replace(new RegExp(`${zip5}\\s*[-\\u2013]\\s*\\d{4}$`), zip5);
  }

  const peeled = peel(text, STATE);
  const code = peeled ? stateCode(peeled.matched) : null;
  if (peeled && code) text = peeled.head;
  if (!code && !zip4 && !country) return null;

  const before = text;
  if (!looksLikeAddress(before)) return null;
  return {
    plain, rest: zip5 ? `${before} ${zip5}` : before, before,
    state: code, stateWords: !code || !peeled ? [] : peeled.matched.includes(".") ? [code.toLowerCase()] : words(peeled.matched),
    comma: Boolean(code && peeled?.comma),
  };
}
