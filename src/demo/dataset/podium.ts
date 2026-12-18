import { createDemoClock, type DemoClock } from "../clock.js";
import { podiumUid, type PodiumDataset } from "../podium.js";
import type { DemoDataset, Row } from "../state.js";
import { BUSINESS_PROFILE } from "../../business/profile.js";

/**
 * The demo's Podium account: two locations, the office team, the customers
 * of the JobNimbus data (name, phone and email come from their JobNimbus
 * contact, linked by the JNID attribute), two people only Podium knows, their
 * text and email conversations and the phone calls.
 *
 * Times are office times on a day relative to today. Today's are all before
 * 10:00 and never in the future (see `timeOf`).
 */

/** [location key, name, address, phone, archived]. */
const LOCATIONS: Array<[string, string, string, string, boolean]> = [
  ["office", "Summit Roofing - Maple Hollow", "100 Summit Way, Maple Hollow, OH 00100", "+15555550100", false],
  ["storm", "Summit Roofing - Storm Line", "100 Summit Way, Maple Hollow, OH 00100", "+15555550101", true],
];

/** [JobNimbus user id, role]. */
const USERS: Array<[string, string]> = [
  ["user-alex", "Admin"], ["user-morgan", "Admin"], ["user-riley", "Member"], ["user-jordan-r", "Member"], ["user-jordan-b", "Member"], ["user-taylor", "Member"],
];

/** Customers of the JobNimbus data with a Podium contact: [contact key, day added, tag]. */
const CUSTOMERS: Array<[string, number, string?]> = [
  ["hartley", -402, "Reroof"], ["webb", -20, "Estimate"], ["natarajan", -16, "Estimate"], ["pruitt", -8, "Estimate"], ["ashford", -30, "Reroof"],
  ["price", -50, "Reroof"], ["feldman", -75, "Reroof"], ["lindgren", -120], ["tate", -40], ["laurent", -2, "New lead"], ["ritter", -1, "New lead"],
  ["ferris", -405, "Property manager"], ["park", -95], ["gallagher", -18, "Insurance"], ["novak", -26, "Insurance"], ["thorne", -3, "Service"],
  ["kessler", -22, "Service"], ["albright", -14, "Service"], ["fisk", 0, "New lead"], ["hale", -12], ["lakeview", -200, "Service plan"],
  ["vaughn", -170, "Service plan"],
  // Inactive in JobNimbus, so the link on this contact is out of date.
  ["penn", -500],
];

/** People who wrote or called and are not in JobNimbus: no JNID. [key, name, phone, day added]. */
const PODIUM_ONLY: Array<[string, string, string, number]> = [
  ["marlow", "Tessa Marlow", "+15555550137", -3],
  ["quade", "Peter Quade", "+15555550138", 0],
];

/** Replied STOP: no text can be sent to this phone any more. */
const OPTED_OUT = { contact: "tate", day: -14, time: "12:31" };

/** Who wrote a message: the customer, a JobNimbus user id, or "auto" (an automatic reply, which names no sender). */
type Author = "customer" | "auto" | `user-${string}`;
type Message = [day: number, time: string, from: Author, text: string];

interface Conversation {
  contact: string;
  channel: "phone" | "email";
  closed?: true;
  assigned?: string;
  messages: Message[];
  /** The last message did not reach the customer. */
  failed?: string;
}

const AUTO_REPLY = "Thanks for contacting Summit Roofing Co. Someone from the office will get back to you soon.";

const CONVERSATIONS: Conversation[] = [
  // ---- Waiting on a reply ----
  {
    contact: "laurent", channel: "phone", assigned: "user-riley", messages: [
      [-2, "20:20", "customer", "Hi, I just filled in the form on your website. Shingles are blowing off over my back porch."],
      [-2, "20:20", "auto", AUTO_REPLY],
      [-1, "09:02", "user-riley", "Good morning Simone, this is Riley with Summit Roofing. I am going to call you now to book an inspection."],
      [-1, "09:03", "customer", "Great, talk to you in a minute."],
      [0, "08:40", "customer", "Two more shingles came down last night. Can you put a tarp on it before the inspection?"],
      [0, "08:41", "customer", "I can send photos if that helps."],
    ],
  },
  {
    contact: "pruitt", channel: "phone", assigned: "user-riley", messages: [
      [-8, "11:30", "customer", "Saw your sign on my street. How much for a new roof?"],
      [-8, "11:42", "user-riley", "Hi Graham, this is Riley with Summit Roofing. I would need to measure first. Can I stop by this week?"],
      [-8, "11:55", "customer", "Yes. Please text me, I do not pick up at work."],
      [-6, "09:20", "user-riley", "On my way, about 20 minutes out."],
      [-3, "16:10", "user-riley", "Graham, the estimate is in your email. It covers the roof and new front gutters."],
      [0, "08:15", "customer", "Got it, thanks. Does the price include taking away the old gutters? And how long does the work take?"],
    ],
  },
  {
    contact: "webb", channel: "phone", assigned: "user-jordan-r", messages: [
      [-20, "10:15", "customer", "A friend gave me your number. We had hail and I think the roof took a beating."],
      [-20, "10:30", "user-jordan-r", "Hi Marcus, this is Jordan with Summit Roofing. Sorry to hear that. I can come look at it in three days, around 2:30 PM. Does that work?"],
      [-17, "14:05", "user-jordan-r", "I am on the way, see you at 2:30."],
      [-12, "17:15", "user-jordan-r", "Your estimate is in your email. Call or text me with any questions."],
      [-1, "17:40", "customer", "Sorry I missed your call. One of the other quotes came in lower. Can you do anything on the price?"],
    ],
  },
  {
    contact: "marlow", channel: "phone", messages: [
      [-3, "18:05", "customer", "Hi, do you install metal roofs?"],
      [-3, "18:05", "auto", AUTO_REPLY],
      [-3, "18:12", "customer", "It is for a horse barn, about 40 by 60 feet. Looking for a quote this month."],
    ],
  },
  {
    contact: "kessler", channel: "email", assigned: "user-jordan-r", messages: [
      [-16, "10:50", "user-jordan-r", "Hi Raymond, attached is the estimate for the chimney flashing and the new cricket. Let me know if you have questions."],
      [-6, "19:25", "customer", "Hello Jordan, I compared the quotes. Yours is the only one with the cricket. Is it really needed, and could you do the work before the holidays?"],
    ],
  },
  // Older than the default 7 days.
  {
    contact: "hale", channel: "phone", messages: [
      [-12, "10:25", "customer", "There is a damp spot on my ceiling. Can someone take a look?"],
      [-12, "10:40", "user-morgan", "Hi Dorothy, this is Morgan at Summit Roofing. Jordan can come by in three days, at 2 PM. Does that work?"],
      [-12, "10:52", "customer", "Yes, thank you."],
      [-8, "10:10", "customer", "Jordan was very helpful. Which vent kit did he recommend for the bath fan?"],
    ],
  },
  // ---- The team wrote last ----
  {
    contact: "vaughn", channel: "phone", assigned: "user-riley", failed: "The carrier could not deliver the message.", messages: [
      [-80, "09:30", "user-riley", "Hi Theresa, Sam is on the way for your first plan visit."],
      [-80, "09:34", "customer", "Thank you, the back gate is open."],
      [-2, "13:20", "user-riley", "Hi Theresa, this is Riley with Summit Roofing. Your second plan visit is coming up. What is a good time to call you about access?"],
    ],
  },
  {
    contact: "hartley", channel: "phone", assigned: "user-riley", messages: [
      [-402, "10:05", "customer", "Hi, my tenant says the kitchen drips when it rains. The house is on Linden Ave."],
      [-402, "10:05", "auto", AUTO_REPLY],
      [-402, "10:30", "user-morgan", "Hi Ellen, this is Morgan at Summit Roofing. Jordan can look at it tomorrow at 1 PM. Is the tenant home?"],
      [-402, "10:36", "customer", "Yes, she works from home."],
      [-398, "15:05", "user-jordan-r", "Ellen, the leak is at the vent pipe. The estimate is in your email."],
      [-395, "12:20", "customer", "Looks fair. I just signed it."],
      [-390, "09:10", "user-jordan-r", "Thanks! We are on the schedule for the repair in two days."],
      [-388, "16:50", "user-jordan-r", "All done. We tested it with a hose and it is dry."],
      [-388, "17:15", "customer", "Wonderful, my tenant is happy. Thank you!"],
      [-41, "09:45", "customer", "Hi Morgan, Ellen Hartley here. You fixed my rental last year. Now my own house needs a whole new roof."],
      [-41, "09:58", "user-morgan", "Hi Ellen, good to hear from you! Is that the house on Birch Ln?"],
      [-41, "10:01", "customer", "Yes, 418 Birch. It is the original roof with a second layer on top."],
      [-41, "10:12", "user-morgan", "Riley can measure it in three days at 10 AM. Does that work for you?"],
      [-41, "10:14", "customer", "Perfect."],
      [-38, "09:35", "user-riley", "Good morning Ellen, this is Riley with Summit Roofing. I will be there at 10."],
      [-38, "09:37", "customer", "Great. The ladder spot is easiest on the garage side."],
      [-38, "12:45", "user-riley", "All measured. I left a board with shingle samples on the porch."],
      [-38, "18:20", "customer", "Thank you! We will look at the colors tonight."],
      [-37, "19:02", "customer", "How long do the shingles last?"],
      [-36, "08:15", "user-riley", "The ones on the board carry a limited lifetime warranty from the maker, and we cover our work for 10 years."],
      [-36, "08:31", "customer", "Good to know. We like the Charcoal."],
      [-36, "08:40", "user-riley", "Nice choice, it goes well with your brick."],
      [-35, "16:25", "user-riley", "Ellen, the estimate is in your email. I added the financing option you asked about."],
      [-35, "17:40", "customer", "Got it. Does it include the detached garage?"],
      [-35, "17:48", "user-riley", "Yes, the house and the garage, with the old shingles hauled away."],
      [-34, "12:10", "customer", "What happens if you find rotten wood?"],
      [-34, "12:25", "user-riley", "We show you photos and a price for each sheet first, and nothing is replaced without your OK."],
      [-34, "12:27", "customer", "That is fair."],
      [-31, "10:05", "user-riley", "Hi Ellen, any other questions on the estimate?"],
      [-31, "20:15", "customer", "My husband wants to see the ridge vent you mentioned. Do you have a picture?"],
      [-30, "08:20", "user-riley", "Sure, I just sent one to your email."],
      [-30, "12:40", "customer", "Thanks, he likes it."],
      [-28, "18:30", "customer", "We are ready to go ahead. How do we sign?"],
      [-28, "18:42", "user-riley", "Great news! I will send the contract tomorrow by noon. You can sign it on your phone."],
      [-27, "11:50", "user-riley", "The contract is in your email."],
      [-27, "13:08", "customer", "Signed!"],
      [-27, "13:12", "user-riley", "Thank you, Ellen. Morgan will take care of the HOA approval and the permit."],
      [-27, "13:20", "customer", "Can the garage be done the same week as the house?"],
      [-27, "13:26", "user-riley", "Yes, same crew, right after the house."],
      [-25, "09:30", "user-morgan", "Hi Ellen, I sent the color sample to the Stonegate HOA today."],
      [-25, "09:41", "customer", "Thank you. They usually take a few days."],
      [-20, "09:20", "user-morgan", "The HOA approved the Charcoal. Next is the town permit."],
      [-20, "09:44", "customer", "That was quick!"],
      [-16, "15:10", "customer", "Any news on the permit?"],
      [-16, "15:30", "user-morgan", "Not yet, the building department says next week."],
      [-16, "15:32", "customer", "OK, thanks."],
      [-9, "11:05", "user-morgan", "Good news, the permit came through. Taylor orders the materials next."],
      [-9, "11:20", "customer", "Yay! Do I need to be home for the delivery?"],
      [-9, "11:28", "user-morgan", "No, but please keep the driveway clear that morning."],
      [-6, "10:15", "user-taylor", "Hi Ellen, this is Taylor, the project manager. Your materials are ordered and go on the driveway."],
      [-6, "10:22", "customer", "Nice to meet you, Taylor. We can park on the street."],
      [-6, "10:25", "user-taylor", "Perfect. I will text you the day before the truck comes."],
      [-5, "17:50", "customer", "Should we take the pictures off the walls upstairs?"],
      [-5, "18:05", "user-taylor", "Good idea. The tear-off shakes the house a little, so move anything fragile."],
      [-5, "18:07", "customer", "Will do."],
      [-4, "12:30", "customer", "One more thing, our dog gets nervous around strangers."],
      [-4, "12:41", "user-taylor", "Thanks for telling me. Please keep the dog inside and the crew will keep the back yard gate closed."],
      [-2, "15:20", "customer", "Did Riley get my email about starting after 7:30?"],
      [-2, "15:38", "user-riley", "I did. We will start at 8, so you have time to leave for work."],
      [-2, "15:40", "customer", "Thank you!"],
      [-1, "11:10", "customer", "Is the lockbox code in your system? It is on the garage door."],
      [-1, "11:18", "user-riley", "Yes, the crew has it. I will text you as soon as the install day is set."],
    ],
  },
  {
    contact: "ashford", channel: "phone", assigned: "user-jordan-r", messages: [
      [-26, "10:20", "user-jordan-r", "Hi Colleen, this is Jordan with Summit Roofing. I will be there in 20 minutes."],
      [-4, "18:10", "customer", "Contract is signed. Any chance you could start on a Friday?"],
      [-4, "18:25", "user-jordan-r", "Thank you, Colleen! I will check with the crew as soon as the permit is in."],
      [-1, "09:50", "customer", "Any word on the permit?"],
      [-1, "10:20", "user-morgan", "Hi Colleen, this is Morgan. We are applying for it in the next few days and I will text you when it is issued."],
    ],
  },
  {
    contact: "ferris", channel: "email", assigned: "user-alex", messages: [
      [-18, "13:40", "user-alex", "Hello, the estimate for the duplex at 212 Orchard St is attached. It covers both units."],
      [-2, "11:20", "customer", "Approved on our side. Our tenants need two days of notice before the crew arrives."],
      [-1, "16:45", "user-alex", "Thank you for the signed contract. We will give your tenants two days of notice. The HOA form follows next."],
    ],
  },
  {
    contact: "albright", channel: "phone", assigned: "user-morgan", messages: [
      [-12, "13:50", "customer", "Sam just left. He found the leak!"],
      [-6, "12:05", "user-riley", "Thanks for signing, Wendy. Morgan will text you the visit day."],
      [-1, "11:35", "user-morgan", "Hi Wendy, this is Morgan at Summit Roofing. Sam is booked for your repair. I will text you the evening before."],
      [-1, "11:50", "customer", "Great. I leave at 7, so the key is under the planter by the side door."],
      [-1, "11:52", "user-morgan", "Got it, thank you. Sam will lock up and put it back."],
    ],
  },
  {
    contact: "novak", channel: "phone", assigned: "user-jordan-r", messages: [
      [-7, "10:40", "user-jordan-r", "Hi Bridget, the adjuster will be at your house a week from today at 2 PM. I will be there with you."],
      [-7, "11:05", "customer", "Thank you, I was nervous about talking to them alone."],
      [0, "07:55", "customer", "Good morning, is the adjuster still coming at 2 today?"],
      [0, "08:05", "user-jordan-r", "Good morning Bridget, yes. Avery and I will be there at 1:45 with the photos."],
    ],
  },
  // ---- Closed ----
  {
    contact: "feldman", channel: "phone", closed: true, assigned: "user-riley", messages: [
      [-5, "07:10", "user-taylor", "Good morning Hannah, the crew is on the way."],
      [-3, "17:35", "user-taylor", "All done! I will stop by for the final walkthrough."],
      [-3, "18:20", "customer", "It looks beautiful. Thank you all!"],
    ],
  },
  {
    contact: "lindgren", channel: "phone", closed: true, messages: [
      [-28, "15:50", "user-jordan-r", "Victor, the quote for the workshop roof is in your email."],
      [-20, "16:40", "user-jordan-r", "The workshop is done. Two new pipe boots and new underlayment."],
      [-20, "17:05", "customer", "Thanks Jordan, good work as always."],
    ],
  },
  {
    contact: "park", channel: "phone", closed: true, assigned: "user-jordan-b", messages: [
      [-10, "10:25", "user-jordan-b", "Hi George, this is Jordan Blake with Summit Roofing. If you have a minute, a review would help us a lot."],
      [-10, "12:50", "customer", "Happy to. I will post one this week."],
    ],
  },
  {
    contact: "tate", channel: "phone", closed: true, messages: [
      [-33, "14:50", "user-jordan-b", "Hi Rosalind, your estimate is in your email."],
      [-15, "10:40", "customer", "Thanks, but we went with another company."],
      [-14, "12:30", "user-jordan-b", "Thank you for letting us know. If anything changes, we are here to help."],
      [-14, "12:31", "customer", "STOP"],
    ],
  },
];

interface Call {
  contact: string;
  day: number;
  time: string;
  direction: "inbound" | "outbound";
  /** Who answered or made the call; absent when nobody on the team did. */
  user?: string;
  /** 0 for a missed call. */
  seconds: number;
  /** The voicemail: its length and transcript (null while Podium transcribes it). */
  voicemail?: { seconds: number; transcript: string | null };
}

const CALLS: Call[] = [
  { contact: "quade", day: 0, time: "07:35", direction: "inbound", seconds: 0, voicemail: { seconds: 27,
    transcript: "Hi, this is Peter Quade. A big branch came down on my garage last night and there is a hole in the roof. I covered it from the inside but more rain is coming. Please call me back at 555-555-0138. Thank you." } },
  { contact: "fisk", day: 0, time: "07:48", direction: "inbound", user: "user-morgan", seconds: 214 },
  { contact: "thorne", day: 0, time: "08:02", direction: "inbound", seconds: 0, voicemail: { seconds: 19, transcript: null } },
  { contact: "novak", day: 0, time: "08:10", direction: "outbound", user: "user-jordan-r", seconds: 96 },
  { contact: "ritter", day: -1, time: "15:30", direction: "inbound", user: "user-jordan-r", seconds: 342 },
  { contact: "laurent", day: -1, time: "09:05", direction: "outbound", user: "user-riley", seconds: 405 },
  { contact: "ferris", day: -1, time: "16:20", direction: "outbound", user: "user-alex", seconds: 188 },
  { contact: "gallagher", day: -2, time: "12:15", direction: "inbound", seconds: 0, voicemail: { seconds: 22,
    transcript: "Hello, Owen Gallagher here. The adjuster finally called and gave me a date. I would like Riley to be there. Can somebody call me back?" } },
  { contact: "lakeview", day: -2, time: "16:35", direction: "inbound", seconds: 0 },
  { contact: "webb", day: -3, time: "12:05", direction: "outbound", user: "user-jordan-r", seconds: 0 },
  { contact: "natarajan", day: -4, time: "18:40", direction: "inbound", seconds: 0, voicemail: { seconds: 31,
    transcript: "Hi, this is Priya Natarajan. We drove past the house you told us about and we like the darker color. Do you offer monthly payments? Please call me after five. Thanks." } },
  { contact: "price", day: -5, time: "15:20", direction: "outbound", user: "user-taylor", seconds: 251 },
  { contact: "hale", day: -12, time: "11:10", direction: "inbound", user: "user-morgan", seconds: 133 },
];

/** Today's records are written as if it were at least this late; an earlier start moves them earlier in the day. */
const TODAY_UNTIL_MINUTES = 10 * 60;

/** Unix milliseconds of an office time on a day relative to today, never later than the start. */
function timeOf(clock: DemoClock, day: number, time: string): number {
  const at = clock.at(day, time) * 1000;
  if (day !== 0) return at;
  const midnight = clock.at(0) * 1000;
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const scaled = ((clock.startedAt - midnight) * (hours * 60 + minutes)) / TODAY_UNTIL_MINUTES;
  return Math.min(at, midnight + Math.floor(scaled / 60_000) * 60_000);
}

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Demo Podium data: unknown ${what}.`);
  return value;
}

/** The Podium account of the JobNimbus data, for the same `now`. */
export function buildPodiumDataset(now: number, jobnimbus: Pick<DemoDataset, "users" | "tables">): PodiumDataset {
  const clock = createDemoClock(now);
  const iso = (day: number, time: string) => new Date(timeOf(clock, day, time)).toISOString();

  const locations = LOCATIONS.map(([, name, address, phone, archived], index): Row => ({
    uid: podiumUid("location", index + 1), name, displayName: name, address, phoneNumber: phone, podiumPhoneNumber: phone,
    organizationUid: podiumUid("location", 900), archived,
  }));
  const office = locations[0]!.uid;

  const userUids = new Map<string, string>();
  const users = USERS.map(([id, role], index): Row => {
    const user = found(jobnimbus.users.find((row) => row.id === id), `user "${id}"`);
    const uid = podiumUid("user", index + 1);
    userUids.set(id, uid);
    return { uid, firstName: user.first_name, lastName: user.last_name, email: user.email, role, isAgent: false, archived: false, locations: [{ uid: office }] };
  });
  users.push({ uid: podiumUid("user", USERS.length + 1), firstName: "Summit", lastName: "Assistant", email: null, role: "Agent", isAgent: true, archived: false, locations: [{ uid: office }] });
  const userUid = (id: string) => found(userUids.get(id), `Podium user "${id}"`);

  const channel = (type: "phone" | "email", identifier: string, optedOutAt: string | null = null): Row =>
    ({ type, identifier, label: type === "phone" ? "mobile" : "personal", marketingOptedInLocationUids: [], transactionalOptedOutAt: optedOutAt });

  const contacts = new Map<string, Row>();
  const addContact = (key: string, fields: Row) => {
    contacts.set(key, { uid: podiumUid("contact", contacts.size + 1), ...fields });
  };
  /** When a contact was added: at their first message or call of that day, if there is one. */
  const firstContactAt = (key: string, day: number): string | undefined => {
    const messageTimes = CONVERSATIONS.filter((spec) => spec.contact === key).flatMap((spec) => spec.messages).filter(([on]) => on === day).map(([, time]) => time);
    const callTimes = CALLS.filter((spec) => spec.contact === key && spec.day === day).map((spec) => spec.time);
    const first = [...messageTimes, ...callTimes].sort()[0];
    return first === undefined ? undefined : iso(day, first);
  };
  for (const [key, day, tag] of CUSTOMERS) {
    const row = found(jobnimbus.tables.contacts.find((contact) => contact.jnid === `contact-${key}`), `contact "${key}"`);
    const at = firstContactAt(key, day) ?? new Date((row.date_created as number) * 1000).toISOString();
    addContact(key, {
      name: row.display_name,
      channels: [
        channel("phone", `+1${row.mobile_phone ?? row.work_phone}`, OPTED_OUT.contact === key ? iso(OPTED_OUT.day, OPTED_OUT.time) : null),
        channel("email", row.email as string),
      ],
      address: { addressLine1: row.address_line1, addressLine2: null, city: row.city, state: row.state_text, postalCode: row.zip, country: "US" },
      locations: [{ uid: office }],
      tags: tag === undefined ? [] : [{ label: tag }],
      attributes: [{ label: BUSINESS_PROFILE.podium.jobNimbusIdAttribute, value: row.jnid }],
      createdAt: at, updatedAt: at,
    });
  }
  for (const [key, name, phone, day] of PODIUM_ONLY) {
    const at = firstContactAt(key, day) ?? iso(day, "09:00");
    addContact(key, { name, channels: [channel("phone", phone)], address: null, locations: [{ uid: office }], tags: [{ label: "New lead" }], attributes: [], createdAt: at, updatedAt: at });
  }
  const contactOf = (key: string) => found(contacts.get(key), `Podium contact "${key}"`);
  const identifierOf = (key: string, type: "phone" | "email") =>
    found((contactOf(key).channels as Row[]).find((entry) => entry.type === type)?.identifier as string | undefined, `${type} of "${key}"`);

  const messages: Record<string, Row[]> = {};
  let messageCount = 0;
  const conversations = CONVERSATIONS.map((spec, index): Row => {
    const uid = podiumUid("conversation", index + 1);
    const contact = contactOf(spec.contact);
    const rows = spec.messages.map(([day, time, from, body], position): Row => {
      const createdAt = iso(day, time);
      const failed = position === spec.messages.length - 1 ? spec.failed ?? null : null;
      const inbound = from === "customer";
      messageCount += 1;
      return {
        uid: podiumUid("message", messageCount), conversation: { uid }, createdAt, contactName: contact.name,
        senderUid: inbound || from === "auto" ? null : userUid(from), body, failureReason: failed,
        items: [{ type: "message", sourceType: inbound ? "inbound" : "outbound", deliveryStatus: failed ? "failed" : inbound ? "received" : "delivered", createdAt }],
      };
    });
    messages[uid] = rows;
    const last = rows.at(-1)!.createdAt as string;
    if (last > (contact.updatedAt as string)) contact.updatedAt = last;
    return {
      uid, contactName: contact.name, channel: { type: spec.channel, identifier: identifierOf(spec.contact, spec.channel) }, closed: spec.closed === true,
      assignedUserUid: spec.assigned ? userUid(spec.assigned) : null, assigneeUids: spec.assigned ? [userUid(spec.assigned)] : [],
      locationUid: office, lastItemAt: last, createdAt: rows[0]!.createdAt, updatedAt: last,
    };
  });

  const voicemails: Record<string, Row> = {};
  const calls = CALLS.map((spec, index): Row => {
    const uid = podiumUid("call", index + 1);
    const customerPhone = identifierOf(spec.contact, "phone");
    const startedAt = iso(spec.day, spec.time);
    const endedAt = new Date(Math.min(clock.startedAt, Date.parse(startedAt) + (spec.seconds || spec.voicemail?.seconds || 0) * 1000)).toISOString();
    if (spec.voicemail) voicemails[uid] = { uid: podiumUid("voicemail", index + 1), durationSeconds: spec.voicemail.seconds, transcript: spec.voicemail.transcript };
    return {
      uid, status: spec.seconds > 0 ? "answered" : "missed", eventType: "call", direction: spec.direction,
      customerPhoneNumber: customerPhone, locationPhoneNumber: locations[0]!.podiumPhoneNumber, locationUid: office,
      userUid: spec.user ? userUid(spec.user) : null, contact: { uid: contactOf(spec.contact).uid },
      conversationUid: conversations.find((row) => (row.channel as Row).identifier === customerPhone)?.uid ?? null,
      durationSeconds: spec.seconds, hasVoicemail: spec.voicemail !== undefined, voicemail: spec.voicemail ? { durationSeconds: spec.voicemail.seconds } : null,
      handledByAi: false, isPrivate: false, createdAt: startedAt, startedAt, endedAt, updatedAt: endedAt,
    };
  });

  return { locations, users, contacts: [...contacts.values()], conversations, messages, calls, voicemails };
}
