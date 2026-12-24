/**
 * Loose word matching for names and addresses, used where JobNimbus only
 * matches whole values: lower case, accents and punctuation ignored, common
 * street abbreviations normalized (Road = Rd, Point = Pt...). Each query word
 * must be the start of some word in the record (numbers must match exactly).
 * `streetMatchers` is the looser comparison for misspelled streets.
 */

const CANONICAL: Record<string, string> = {
  road: "rd", street: "st", str: "st", drive: "dr", drv: "dr", lane: "ln", court: "ct", crt: "ct",
  avenue: "ave", av: "ave", boulevard: "blvd", highway: "hwy", circle: "cir", place: "pl",
  parkway: "pkwy", terrace: "ter", trail: "trl", point: "pt", landing: "lndg", square: "sq",
  north: "n", south: "s", east: "e", west: "w", mount: "mt", saint: "st", island: "is",
};

/** Lower-case words without accents or punctuation. */
export function words(value: string): string[] {
  const lower = value.toLowerCase();
  // Plain ASCII, nearly every record, has nothing to decompose.
  const plain = /^[\x00-\x7f]*$/.test(lower) ? lower : lower.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return plain.replace(/['’`]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
}
export const canonical = (word: string) => CANONICAL[word] ?? word;

/** True when both addresses have the same canonical words in order. An address with no words keeps an exact comparison. */
export function sameWords(a: string, b: string): boolean {
  const left = words(a).map(canonical);
  const right = words(b).map(canonical);
  if (!left.length || !right.length) return a.trim().toLowerCase() === b.trim().toLowerCase();
  return left.length === right.length && left.every((word, i) => word === right[i]);
}

/** Street types, directions and unit words: they do not say which street it is. */
export const STREET_TYPES = new Set([...Object.keys(CANONICAL), ...Object.values(CANONICAL), "way", "loop", "run", "unit", "apt"]);

/** For `.refine()`: the check stays on the server without publishing a pattern in the tool's schema. */
export const noControlCharacters = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);
export const NO_CONTROL_CHARACTERS = "Control characters are not allowed";

/** Every way to write a street type: "pt" and "point" both give both. */
const SPELLINGS = new Map<string, string[]>();
for (const type of STREET_TYPES) SPELLINGS.set(type, [...STREET_TYPES].filter((other) => canonical(other) === canonical(type)));

/**
 * JobNimbus compares address_line1 as one whole value (case ignored), so each
 * word of a searched address becomes one wildcard value. Street types are left
 * out (Road would miss Rd): the caller re-checks every row with wordMatcher.
 * Words hold only a-z0-9; an apostrophe, an accented letter or another
 * character that stands for letters or digits (like a fraction) becomes `*`,
 * because the record may have it or not. Empty when nothing but street types
 * was given.
 */
export function addressWildcards(address: string): string[] {
  const parts = address.replace(/\*/g, " ").normalize("NFC").toLowerCase().replace(/['’`]/g, "*")
    .replace(/[^\x00-\x7f]/gu, (char) => (/[a-z0-9]/i.test(char.normalize("NFKD")) ? "*" : " "))
    .split(/[^a-z0-9*]+/)
    .map((part) => part.replace(/\*+/g, "*").replace(/^\*|\*$/g, ""))
    .filter((part) => part && !STREET_TYPES.has(part));
  return [...new Set(parts)].map((part) => `*${part}*`);
}

/**
 * Wildcard values for a duplicate-job address lookup. addressWildcards drops
 * street types, so each type in the address also adds its first letter (`*r*`
 * for rd/road): every spelling of a type shares that letter. A record with an
 * apostrophe or accent that the given address lacks is not returned.
 */
export function duplicateAddressWildcards(address: string): string[] {
  const types = words(address).filter((word) => STREET_TYPES.has(word)).map((word) => `*${word[0]}*`);
  return [...new Set([...addressWildcards(address), ...types])];
}

/** The words of a text in order (`raw`), and the same ones plus their normalized street abbreviations (`all`). */
export type SplitWords = (value: string) => { raw: string[]; all: string[] };
const splitWords: SplitWords = (value) => {
  const raw = words(value);
  const all = [...raw];
  for (const word of raw) if (canonical(word) !== word) all.push(canonical(word));
  return { raw, all };
};
/** Splits each text once, for several comparisons of one list. Keep it for that list only: it remembers every text. */
export function rememberingSplit(): SplitWords {
  const known = new Map<string, ReturnType<SplitWords>>();
  return (value) => {
    let list = known.get(value);
    if (!list) known.set(value, (list = splitWords(value)));
    return list;
  };
}
/** Start of some word (numbers: the whole word), or the same street abbreviation. */
const hasWord = (have: string[], word: string) => /^\d+$/.test(word)
  ? have.includes(word)
  : have.some((candidate) => candidate.startsWith(word)) || have.includes(canonical(word));

/** Returns a matcher, or null when the query has no searchable words. */
export function wordMatcher(query: string, split: SplitWords = splitWords): ((fields: string[]) => boolean) | null {
  const wanted = words(query);
  if (!wanted.length) return null;
  return (fields) => {
    const have = fields.map(split);
    return wanted.every((word) => have.some(({ all }) => hasWord(all, word)));
  };
}

/** Never more edits than this, whatever the length of the word. */
const MAX_EDITS = 2;

/** Letters added, removed, changed or swapped with their neighbor; `limit + 1` when there are more than `limit`. */
function editDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  let beforeLast: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, beforeLast[j - 2]! + 1);
      row.push(cost);
    }
    if (Math.min(...row) > limit) return limit + 1;
    beforeLast = last;
    last = row;
  }
  return Math.min(last[b.length]!, limit + 1);
}

/** Short words resemble each other, so they allow fewer edits; an exact house number allows more. */
function editsAllowed(letters: number, withHouseNumber: boolean): number {
  if (letters < 4) return 0;
  if (letters === 4) return withHouseNumber ? 1 : 0;
  if (letters === 5) return 1;
  if (letters < 8) return withHouseNumber ? 2 : 1;
  return MAX_EDITS;
}

const HAS_DIGIT = /\d/;
const HOUSE_NUMBER = /^\d+[a-z]?$/;

export interface StreetRecord { street: string[]; zip: string; other: string[] }
export interface StreetMatch {
  /** Total edits; lower is closer. */
  edits: number;
  /** Street types of the query that the record does not have. */
  missingTypes: string[];
  /** Query words that match only a street word spelled alike, or joined or split. */
  approximate: { searched: string; found: string }[];
}

type Compare = (record: StreetRecord) => StreetMatch | null;
/** A longer query is a sentence, not an address. */
const MAX_STREET_QUERY_WORDS = 12;
const spellings = (word: string) => SPELLINGS.get(word) ?? [word];

/** The first numbers of a street: "25-27 Stanford Rd" has two. The number of a unit comes later, so it is not one. */
function houseNumbers(lines: string[][]): string[] {
  const line = lines.find((words) => words.some((word) => HAS_DIGIT.test(word))) ?? [];
  const rest = line.slice(line.findIndex((word) => HAS_DIGIT.test(word)));
  const end = rest.findIndex((word) => !HAS_DIGIT.test(word));
  return end < 0 ? rest : rest.slice(0, end);
}

/** The house number a query starts with ("12 Oak", "12b Oak", "#12 Oak"), or null. */
export function leadingHouseNumber(query: string): string | null {
  const first = words(query)[0];
  return first !== undefined && HOUSE_NUMBER.test(first) ? first : null;
}

/** True when `number` is a house number of the street written in these lines, not only a unit ("Apt 12"). */
export function isHouseNumber(lines: string[], number: string, split: SplitWords = splitWords): boolean {
  return houseNumbers(lines.map((line) => split(line).raw)).includes(number);
}

/**
 * Compares a query with the street of a record when no record has its words as
 * written. Numbers must be in the street or be its ZIP, and a query that starts
 * with one needs it as the house number. Street types are ignored; every other
 * word must match as in `wordMatcher` or be close to a street word, and at
 * least one must match the street name itself. `joined` also counts two
 * neighboring words as one ("Stam Ford" for "Stanford", "Stonewren" for "Stone
 * Wren"); a pair with a street type must then be the same word exactly. Null
 * when the query is only numbers and street types, or too long for an address.
 */
export function streetMatchers(query: string, split: SplitWords = rememberingSplit()): { separate: Compare; joined: Compare } | null {
  const wanted = words(query).map((word) => ({ word, digit: HAS_DIGIT.test(word), type: STREET_TYPES.has(word) }));
  if (wanted.length > MAX_STREET_QUERY_WORDS || !wanted.some(({ digit, type }) => !digit && !type)) return null;
  const numbers = wanted.filter(({ digit }) => digit).map(({ word }) => word);
  const houseNumber = HOUSE_NUMBER.test(wanted[0]!.word) ? wanted[0]!.word : null;

  // The same street names repeat across jobs, so each pair of words is compared once.
  // `next` joins the candidate with the word after it. A street type counts in any spelling.
  type Distance = { edits: number; type: boolean };
  const distances = new Map<string, Map<string, Distance>>();
  const distance = (word: string, candidate: string, next: string): Distance => {
    let known = distances.get(word);
    if (!known) distances.set(word, (known = new Map()));
    const name = next ? `${candidate} ${next}` : candidate;
    let result = known.get(name);
    if (!result) {
      result = { edits: MAX_EDITS + 1, type: STREET_TYPES.has(candidate) || STREET_TYPES.has(next) };
      if (!HAS_DIGIT.test(name)) {
        for (const first of spellings(candidate)) for (const second of spellings(next)) {
          const compared = first + second;
          if (Math.abs(word.length - compared.length) <= MAX_EDITS) result.edits = Math.min(result.edits, editDistance(word, compared, MAX_EDITS));
        }
      }
      known.set(name, result);
    }
    return result;
  };

  type Found = { edits: number; found: string; type: boolean } | null;
  type Step = StreetMatch & { onStreet: boolean };
  const closer = (a: Step, b: Step) => a.edits - b.edits || a.missingTypes.length - b.missingTypes.length;
  const compare = (record: StreetRecord, joinWords: boolean): StreetMatch | null => {
    const street = record.street.map(split);
    const inStreet = (word: string) => street.some(({ all }) => hasWord(all, word));
    const zip = split(record.zip).all;
    if (!numbers.every((number) => zip.includes(number) || street.some(({ raw }) => raw.includes(number)))) return null;
    const house = numbers.length ? houseNumbers(street.map(({ raw }) => raw)) : [];
    if (houseNumber && !house.includes(houseNumber) && !zip.includes(houseNumber)) return null;
    const withHouseNumber = house.some((number) => HOUSE_NUMBER.test(number) && numbers.includes(number));
    const closest = (word: string, limit: number, typeLimit: number, pairs = false): Found => {
      let best: Found = null;
      for (const { raw } of street) {
        for (let i = 0; i < (pairs ? raw.length - 1 : raw.length); i++) {
          const { edits, type } = distance(word, raw[i]!, pairs ? raw[i + 1]! : "");
          if (edits <= (type ? typeLimit : limit) && (!best || edits < best.edits)) best = { edits, found: pairs ? `${raw[i]} ${raw[i + 1]}` : raw[i]!, type };
        }
      }
      return best;
    };

    // From the first word on: how each word can match, leaving at the first one that cannot.
    const options: { onStreet: boolean; asWritten: boolean; alone: Found; withNext: Found }[] = [];
    for (let i = 0; i < wanted.length; i++) {
      const { word, digit, type } = wanted[i]!;
      const next = wanted[i + 1];
      const option = { onStreet: false, asWritten: digit, alone: null as Found, withNext: null as Found };
      options.push(option);
      if (digit) continue;
      option.onStreet = inStreet(word);
      option.asWritten = option.onStreet || hasWord(zip, word) || record.other.some((value) => hasWord(split(value).all, word));
      if (!option.onStreet && !type) {
        const limit = editsAllowed(word.length, withHouseNumber);
        option.alone = closest(word, limit, limit);
        const double = joinWords ? closest(word, limit, 0, true) : null;
        // Two joined words are part of the street name even when one of them is a type.
        if (double && (!option.alone || double.edits < option.alone.edits)) option.alone = { ...double, type: false };
      }
      if (joinWords && next && !next.digit) {
        const limit = type || next.type ? 0 : editsAllowed(word.length + next.word.length, withHouseNumber);
        option.withNext = closest(word + next.word, limit, 0);
      }
      if (!type && !option.asWritten && !option.alone && !option.withNext && !options[i - 1]?.withNext) return null;
    }

    // From the last word back: the closest ways to match the words from i on, at most
    // one that already matches the street name and one that does not.
    const best: Step[][] = Array.from({ length: wanted.length + 1 }, () => []);
    best[wanted.length] = [{ edits: 0, missingTypes: [], approximate: [], onStreet: false }];
    for (let i = wanted.length - 1; i >= 0; i--) {
      const { word, digit, type } = wanted[i]!;
      const { onStreet, asWritten, alone, withNext } = options[i]!;
      const steps: Step[] = [];
      const add = (after: Step[], searched: string, match: Found) => {
        if (match) steps.push(...after.map((step) => ({
          ...step, edits: step.edits + match.edits, approximate: [{ searched, found: match.found }, ...step.approximate], onStreet: step.onStreet || !match.type,
        })));
      };
      for (const step of best[i + 1]!) {
        if (digit) steps.push(step);
        else if (type) steps.push(asWritten ? step : { ...step, missingTypes: [word, ...step.missingTypes] });
        else if (asWritten) steps.push({ ...step, onStreet: step.onStreet || onStreet });
      }
      add(best[i + 1]!, word, alone);
      add(best[i + 2] ?? [], `${word} ${wanted[i + 1]?.word}`, withNext);
      steps.sort(closer);
      best[i] = [true, false].flatMap((named) => steps.find((step) => step.onStreet === named) ?? []);
    }
    const match = best[0]!.find((step) => step.onStreet);
    return match ? { edits: match.edits, missingTypes: match.missingTypes, approximate: match.approximate } : null;
  };
  return { separate: (record) => compare(record, false), joined: (record) => compare(record, true) };
}

/** Extra provider filters for a one-word person name: first or last name, any common capitalization. */
export function nameTerms(query: string): Record<string, unknown>[] {
  const word = query.trim();
  if (!word || /\s/.test(word)) return [];
  const lower = word.toLowerCase();
  const variants = [...new Set([word, lower, lower.charAt(0).toUpperCase() + lower.slice(1), word.toUpperCase()])];
  return [{ terms: { first_name: variants } }, { terms: { last_name: variants } }];
}
