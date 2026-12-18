import type { Row } from "../state.js";
import { authored, DEMO_ACCOUNT, salesRep, sourceOf, statusOf, type BuildContext } from "./shared.js";

/**
 * The people of the demo account: the Summit Roofing Co. staff (JobNimbus
 * users) and its customers (contacts). Phones are (555) 555-01NN only;
 * staff email at summit-roofing.example, customers at example.com/.net/.org.
 */

const STAFF_DOMAIN = "summit-roofing.example";

/** [key, id, first name, last name, mailbox, active]. */
const USERS: Array<[string, string, string, string, string, boolean]> = [
  ["alex", "user-alex", "Alex", "Mercer", "owner", true],
  ["jordan", "user-jordan-r", "Jordan", "Rivera", "jordan", true],
  ["jblake", "user-jordan-b", "Jordan", "Blake", "jblake", true],
  ["riley", "user-riley", "Riley", "Chen", "riley", true],
  ["morgan", "user-morgan", "Morgan", "Lee", "office", true],
  ["taylor", "user-taylor", "Taylor", "Brooks", "taylor", true],
  ["avery", "user-avery", "Avery", "Stone", "avery", true],
  ["sam", "user-sam", "Sam", "Okafor", "sam", true],
  ["quinn", "user-quinn", "Quinn", "Harper", "quinn", true],
  ["drew", "user-drew", "Drew", "Palmer", "drew", false],
  ["assistant", "user-demo-assistant", "Demo", "Assistant", "assistant", true],
];

/** The user the demo's API key belongs to: notes created through the API are theirs. */
export const API_USER_KEY = "assistant";

export const TOWNS = {
  maple: { city: "Maple Hollow", zip: "00110" },
  cedar: { city: "Cedar Ridge", zip: "00128" },
} as const;
export type Town = keyof typeof TOWNS;

export function address(street: string, town: Town): Row {
  return { address_line1: street, address_line2: "", city: TOWNS[town].city, state_text: "OH", zip: TOWNS[town].zip, country_name: "United States" };
}

interface ContactSpec {
  key: string;
  /** "First Last", or a company name when `company` is set. */
  name: string;
  company?: true;
  phone: number;
  email: string;
  street: string;
  town: Town;
  source: string;
  rep: string;
  created: number;
  /** Office time of that day: the customer's first job, when it is from the same day. */
  time: string;
  inactive?: true;
  neighborhood?: string;
}

const CONTACTS: ContactSpec[] = [
  { key: "hartley", name: "Ellen Hartley", phone: 110, email: "ellen.hartley@example.com", street: "418 Birch Ln", town: "maple", source: "Website", rep: "riley", created: -402, time: "10:15", neighborhood: "Stonegate" },
  { key: "webb", name: "Marcus Webb", phone: 111, email: "marcus.webb@example.net", street: "12 Aspen Ct", town: "maple", source: "Referral", rep: "jordan", created: -20, time: "10:20" },
  { key: "natarajan", name: "Priya Natarajan", phone: 112, email: "priya.natarajan@example.com", street: "305 Hickory St", town: "cedar", source: "Online Ads", rep: "jblake", created: -16, time: "08:50" },
  { key: "pruitt", name: "Graham Pruitt", phone: 113, email: "gpruitt@example.org", street: "88 Sycamore Dr", town: "maple", source: "Yard Sign", rep: "riley", created: -8, time: "11:35" },
  { key: "ashford", name: "Colleen Ashford", phone: 114, email: "colleen.ashford@example.com", street: "61 Chestnut Way", town: "maple", source: "Website", rep: "jordan", created: -30, time: "09:10" },
  { key: "price", name: "Devon Price", phone: 115, email: "devon.price@example.net", street: "140 Poplar St", town: "cedar", source: "Door Knocking", rep: "jblake", created: -50, time: "17:30" },
  { key: "feldman", name: "Hannah Feldman", phone: 116, email: "hannah.feldman@example.com", street: "9 Alder Ct", town: "maple", source: "Referral", rep: "riley", created: -75, time: "13:00", neighborhood: "Stonegate" },
  { key: "lindgren", name: "Victor Lindgren", phone: 117, email: "victor.lindgren@example.org", street: "230 Beech Rd", town: "maple", source: "Home Show", rep: "jordan", created: -120, time: "12:00" },
  { key: "tate", name: "Rosalind Tate", phone: 118, email: "rtate@example.com", street: "77 Spruce St", town: "cedar", source: "Online Ads", rep: "jblake", created: -40, time: "19:05" },
  { key: "laurent", name: "Simone Laurent", phone: 119, email: "simone.laurent@example.net", street: "15 Hawthorn Ln", town: "maple", source: "Website", rep: "riley", created: -2, time: "20:15" },
  { key: "ritter", name: "Calvin Ritter", phone: 120, email: "calvin.ritter@example.com", street: "402 Elmwood Ave", town: "cedar", source: "Online Ads", rep: "jordan", created: -1, time: "15:35" },
  { key: "ferris", name: "Ferris Property Group", company: true, phone: 121, email: "pferris@example.org", street: "500 Quarry Rd", town: "maple", source: "Referral", rep: "alex", created: -405, time: "09:00" },
  { key: "park", name: "George Park", phone: 122, email: "george.park@example.com", street: "56 Mulberry Ct", town: "maple", source: "Repeat Customer", rep: "jblake", created: -95, time: "09:15" },
  { key: "gallagher", name: "Owen Gallagher", phone: 123, email: "owen.gallagher@example.net", street: "19 Dogwood Trl", town: "maple", source: "Door Knocking", rep: "riley", created: -18, time: "16:20" },
  { key: "novak", name: "Bridget Novak", phone: 124, email: "bridget.novak@example.com", street: "300 Laurel St", town: "cedar", source: "Referral", rep: "jordan", created: -26, time: "11:40" },
  { key: "ortiz", name: "Nathan Ortiz", phone: 125, email: "nathan.ortiz@example.org", street: "44 Buckeye Ct", town: "maple", source: "Website", rep: "jblake", created: -60, time: "08:55" },
  { key: "duvall", name: "Claire Duvall", phone: 126, email: "claire.duvall@example.com", street: "71 Cardinal Dr", town: "cedar", source: "Online Ads", rep: "riley", created: -70, time: "10:10" },
  { key: "brennan", name: "Isaac Brennan", phone: 127, email: "isaac.brennan@example.net", street: "5 Fox Run Rd", town: "maple", source: "Yard Sign", rep: "jordan", created: -90, time: "15:45" },
  { key: "thorne", name: "Megan Thorne", phone: 128, email: "megan.thorne@example.com", street: "131 Willow Bend Dr", town: "cedar", source: "Website", rep: "jblake", created: -3, time: "08:25" },
  { key: "kessler", name: "Raymond Kessler", phone: 129, email: "ray.kessler@example.com", street: "8 Millstone Ct", town: "maple", source: "Website", rep: "jordan", created: -22, time: "13:10" },
  { key: "albright", name: "Wendy Albright", phone: 130, email: "wendy.albright@example.org", street: "92 Larkspur Ln", town: "maple", source: "Online Ads", rep: "riley", created: -14, time: "09:00" },
  { key: "fisk", name: "Leonard Fisk", phone: 131, email: "leonard.fisk@example.net", street: "17 Kestrel Way", town: "cedar", source: "Online Ads", rep: "jblake", created: 0, time: "07:50" },
  { key: "hale", name: "Dorothy Hale", phone: 132, email: "dorothy.hale@example.com", street: "250 Bramble Rd", town: "maple", source: "Website", rep: "jordan", created: -12, time: "10:30" },
  { key: "lakeview", name: "Lakeview Dental Group", company: true, phone: 133, email: "frontdesk@example.org", street: "1 Commerce Pkwy", town: "maple", source: "Referral", rep: "alex", created: -200, time: "10:00" },
  { key: "vaughn", name: "Theresa Vaughn", phone: 134, email: "theresa.vaughn@example.com", street: "39 Sparrow Ln", town: "cedar", source: "Website", rep: "riley", created: -170, time: "14:00" },
  { key: "ames", name: "Wendell Ames", phone: 135, email: "wendell.ames@example.net", street: "610 Prairie Rd", town: "maple", source: "Home Show", rep: "jordan", created: -300, time: "12:20" },
  { key: "penn", name: "Harold Penn", phone: 136, email: "harold.penn@example.com", street: "14 Tanager Ct", town: "maple", source: "Old Mailer", rep: "drew", created: -500, time: "10:00", inactive: true },
];

export const phoneDigits = (n: number) => `5555550${n}`;

export function buildUsers(context: BuildContext): Row[] {
  return USERS.map(([key, id, first, last, mailbox, active]) => {
    const user: Row = { id, first_name: first, last_name: last, email: `${mailbox}@${STAFF_DOMAIN}`, is_active: active };
    context.users.set(key, user);
    return user;
  });
}

export function buildContacts(context: BuildContext): Row[] {
  return CONTACTS.map((spec, index) => {
    const time = context.clock.at(spec.created, spec.time);
    const [first, ...rest] = spec.name.split(" ");
    const names = spec.company ? { first_name: "", last_name: "", company: spec.name } : { first_name: first, last_name: rest.join(" "), company: "" };
    const contact: Row = {
      jnid: `contact-${spec.key}`,
      number: String(8101 + index),
      type: "contact",
      customer: DEMO_ACCOUNT,
      display_name: spec.name,
      ...names,
      ...statusOf(context, "contact", spec.company ? "Commercial" : "Customer", spec.inactive ? "Inactive" : "Active"),
      email: spec.email,
      [spec.company ? "work_phone" : "mobile_phone"]: phoneDigits(spec.phone),
      ...address(spec.street, spec.town),
      ...sourceOf(context, spec.source),
      ...salesRep(context, spec.rep),
      owners: [{ id: context.users.get(spec.rep)!.id }],
      is_active: !spec.inactive,
      location: { id: 1 },
      ...(spec.neighborhood ? { cf_string_1: spec.neighborhood } : {}),
      ...authored(context, "morgan", time),
    };
    context.contacts.set(spec.key, contact);
    return contact;
  });
}

export function buildApiUser(context: BuildContext): { id: string; name: string } {
  const user = context.users.get(API_USER_KEY)!;
  return { id: user.id as string, name: `${user.first_name} ${user.last_name}` };
}
