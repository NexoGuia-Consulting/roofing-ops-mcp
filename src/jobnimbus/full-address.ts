/**
 * Reads a US address and compares each part with its own field, so a city
 * cannot match a street and a state cannot match a loose word.
 */

import {
  STREET_TYPES, canonical, isHouseNumber, leadingHouseNumber, wordMatcher, words,
  type SplitWords,
} from "./text-match.js";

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
const STATE = new RegExp(
  `(?:${[...STATE_NAMES].sort((a, b) => b[0].length - a[0].length).map(([name]) => name.replace(/ /g, "\\s+")).join("|")}|[A-Za-z]\\.[A-Za-z]\\.?|[A-Za-z]{2})$`,
  "i",
);
const COUNTRY = /(?:united states of america|united states|u\.s\.a\.?|usa|u\.s\.?|us)\.?$/i;
const ZIP = /(\d{5})(?:\s*[-\u2013]\s*(\d{4}))?$/;
const UNIT = new Set(["unit", "apt", "suite", "ste"]);
const CITY_FORM: Record<string, string> = { fort: "ft" };
const DIRECTION = new Set(["north", "south", "east", "west", "mount", "saint"]);

export type FullAddress = {
  plain: string;
  before: string;
  city: string | null;
  zip: string | null;
  state: string | null;
  stateWords: string[];
  comma: boolean;
};

export type AddressRow = { street: string[]; city: string; state: string; zip: string; haystack: string[] };

/** Code of a record state written as "OH", "Ohio", "O.H." or "New York", or null. */
function stateCode(value: string): string | null {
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

function takeZip(text: string, plain: string): { text: string; plain: string; zip: string | null; zip4: boolean } {
  const zip = peel(text, ZIP);
  if (!zip) return { text, plain, zip: null, zip4: false };
  const parts = ZIP.exec(zip.matched);
  const zip5 = parts?.[1] ?? null;
  const zip4 = Boolean(parts?.[2]);
  return {
    text: zip.head,
    plain: zip4 && zip5 ? plain.replace(new RegExp(`${zip5}\\s*[-\\u2013]\\s*\\d{4}`), zip5) : plain,
    zip: zip5, zip4,
  };
}

function readCity(before: string): string | null {
  const comma = before.lastIndexOf(",");
  if (comma < 0) return null;
  const text = before.slice(comma + 1).trim();
  const list = words(text);
  if (!list.length || list.some((word) => /\d/.test(word)) || UNIT.has(list[0]!)) return null;
  return text;
}

function withoutCityText(before: string, city: string | null): string {
  if (!city) return before;
  const comma = before.lastIndexOf(",");
  return comma < 0 ? before : before.slice(0, comma).trim();
}

function looksLikeAddress(text: string): boolean {
  const list = words(text);
  if (list.length < 2) return false;
  if (leadingHouseNumber(text) !== null) return true;
  if (list.some((word, i) => i > 0 && /\d/.test(word))) return true;
  return list.some((word, i) => i > 0 && STREET_TYPES.has(word));
}

/**
 * Null when the query is not a US address ending in a state, a ZIP+4 or a
 * country. `plain` drops the ZIP+4 extra digits and the country. `before`
 * never contains the ZIP.
 */
export function readFullAddress(query: string): FullAddress | null {
  let text = dropTrail(query);
  let plain = text;
  const country = peel(text, COUNTRY);
  if (country) plain = text = country.head;

  let taken = takeZip(text, plain);
  text = taken.text; plain = taken.plain;
  let zip = taken.zip;
  let zip4 = taken.zip4;

  const peeled = peel(text, STATE);
  const code = peeled ? stateCode(peeled.matched) : null;
  if (peeled && code) {
    text = peeled.head;
    taken = takeZip(text, plain);
    text = taken.text; plain = taken.plain;
    zip = taken.zip ?? zip;
    zip4 = zip4 || taken.zip4;
  }
  if (!code && !zip4 && !country) return null;

  const before = text;
  const city = readCity(before);
  if (!looksLikeAddress(withoutCityText(before, city))) return null;
  return {
    plain, before, city, zip,
    state: code, stateWords: !code || !peeled ? [] : peeled.matched.includes(".") ? [code.toLowerCase()] : words(peeled.matched),
    comma: Boolean(code && peeled?.comma),
  };
}

const cityKey = (value: string) => words(value).map((word) => CITY_FORM[word] ?? canonical(word)).join("");

/** Saint/St, Mount/Mt, North/N and Fort/Ft count as the same city. */
function sameCity(a: string, b: string): boolean {
  const left = cityKey(a);
  return Boolean(left) && left === cityKey(b);
}

function endsWithCity(before: string, city: string): boolean {
  const cityWords = words(city);
  const beforeWords = words(before);
  if (!cityWords.length || beforeWords.length < cityWords.length) return false;
  return sameCity(beforeWords.slice(-cityWords.length).join(" "), city);
}

/** "5 Main St, Port Washington": the words read as a state are the end of the row's city. */
export function stateIsCity(address: FullAddress, row: AddressRow): boolean {
  return Boolean(address.state && row.city.trim()
    && endsWithCity(`${address.before} ${address.stateWords.join(" ")}`, row.city)
    && !endsWithCity(address.before, row.city)
    && !(address.city && sameCity(address.city, row.city)));
}

function cityNamed(address: FullAddress, row: AddressRow): boolean {
  if (address.city) {
    return sameCity(address.city, row.city) || Boolean(address.state && sameCity(`${address.city} ${address.stateWords.join(" ")}`, row.city));
  }
  return endsWithCity(address.before, row.city) || stateIsCity(address, row);
}

function dropCityWords(before: string, city: string): string {
  const count = words(city).length;
  const list = words(before);
  return list.slice(0, Math.max(0, list.length - count)).join(" ");
}

function streetAndPeople(address: FullAddress, row: AddressRow): { people: string[]; street: string } {
  let text = address.before;
  if (cityNamed(address, row)) {
    text = stateIsCity(address, row)
      ? dropCityWords(`${address.before} ${address.stateWords.join(" ")}`, row.city)
      : address.city ? withoutCityText(address.before, address.city) : dropCityWords(address.before, row.city);
  }
  if (leadingHouseNumber(text)) return { people: [], street: text };
  const list = words(text);
  const digit = list.findIndex((word) => /\d/.test(word));
  if (digit < 0) return { people: [], street: text };
  return { people: list.slice(0, digit), street: list.slice(digit).join(" ") };
}

function stateAgrees(address: FullAddress, row: AddressRow): boolean {
  if (!address.state || stateIsCity(address, row)) return true;
  const recorded = row.state.trim();
  if (!recorded) return true;
  return stateCode(recorded) === address.state;
}

function wordOn(fields: string[], word: string, split: SplitWords): boolean {
  return Boolean(wordMatcher(word, split)?.(fields));
}

function lastCityWord(address: FullAddress, row: AddressRow): boolean {
  const last = words(address.before).at(-1);
  if (!last || !words(row.city).includes(last)) return false;
  return !row.street.some((line) => words(line).includes(last));
}

function cityOnStreet(row: AddressRow, split: SplitWords): boolean {
  const street = new Set(row.street.flatMap((line) => split(line).all));
  return words(row.city).every((word) => street.has(word) || split(word).all.some((form) => street.has(form)));
}

/** The query named this row's state, and those words are not the end of its city ("Port Washington") or street ("Old Savannah Ct"). */
export function stated(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (!address.state) return false;
  const named = cityNamed(address, row);
  if (!address.comma && !address.city && !named && !lastCityWord(address, row)) return false;
  if (stateIsCity(address, row)) return false;
  if (named && (address.comma || address.city || !cityOnStreet(row, split))) return true;
  const street = new Set(row.street.flatMap((line) => split(line).all));
  const prior = new Set(split(address.before).all);
  const inStreet = address.stateWords.every((word) => street.has(word) || split(word).all.some((form) => street.has(form)));
  const inBefore = address.stateWords.every((word) => prior.has(word) || split(word).all.some((form) => prior.has(form)));
  return !(inStreet && !inBefore);
}

function zipAgrees(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (!address.zip) return true;
  return split(row.zip).raw.includes(address.zip) || row.street.some((line) => split(line).raw.includes(address.zip!));
}

function cityAgrees(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (!address.city) return true;
  if (row.city.trim()) return cityNamed(address, row);
  return words(address.city).every((word) => wordOn(row.haystack, word, split));
}

function peopleAgree(people: string[], row: AddressRow, split: SplitWords): boolean {
  return people.every((word) => wordOn(row.haystack, word, split));
}

/** Street text after the named city and any leading person words. */
export function streetText(address: FullAddress, row: AddressRow): string {
  return streetAndPeople(address, row).street;
}

export function streetOnRow(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  return words(streetText(address, row)).some((word) => !/^\d+$/.test(word) && row.street.some((line) => wordOn([line], word, split)));
}

/** State, ZIP, city and people for the approximate step; the street is compared apart. */
export function partsForStreet(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (!stateAgrees(address, row) || !zipAgrees(address, row, split) || !cityAgrees(address, row, split)) return false;
  return peopleAgree(streetAndPeople(address, row).people, row, split);
}

/** State, ZIP, city, people and street, each against its own field. */
export function partsMatch(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (!partsForStreet(address, row, split)) return false;
  const street = streetAndPeople(address, row).street;
  const list = words(street);
  if (!list.some((word) => !/^\d+$/.test(word))) return false;
  if (!list.every((word) => row.street.some((line) => wordOn([line], word, split)))) return false;
  const house = leadingHouseNumber(street);
  return !house || isHouseNumber(row.street, house, split);
}

/** "West" at the end of "5 Heron Point Road West Chester PA" is the city, not the street. */
export function hangingDirection(address: FullAddress, row: AddressRow, split: SplitWords): boolean {
  if (address.city) return false;
  const last = words(streetText(address, row)).at(-1);
  return Boolean(last && DIRECTION.has(last) && !row.street.some((line) => wordOn([line], last, split)));
}
