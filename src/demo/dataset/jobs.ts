import type { Row } from "../state.js";
import { address, type Town } from "./people.js";
import {
  at, authored, contactOf, contactRef, DEMO_ACCOUNT, jobField, jobRef, owners, salesRep, sourceOf, statusOf, type BuildContext, type When,
} from "./shared.js";

/**
 * The jobs of the demo account, each written as a story: who the customer
 * is, which workflow it runs in, and the day (relative to today) it entered
 * each status. The job record and its Status Changed activities come from
 * the story, so the history always ends in the job's current status. Finance
 * records, tasks, notes and files refer to these jobs by story key.
 */

export interface JobStory {
  key: string;
  contact: string;
  workflow: "Retail" | "Insurance" | "Service" | "Service Plan";
  rep: string;
  source: string;
  /** The job site when it is not the contact's own address. */
  site?: { street: string; town: Town };
  /** [calendar day, status, office time]: the first entry is when the job was created. */
  timeline: Array<[number, string, string?]>;
  description: string;
  owners?: string[];
  /** Custom field values by label; a date field takes a day relative to today. */
  fields?: Record<string, string | number | boolean | { day: When }>;
  inactive?: true;
}

export const STORIES: JobStory[] = [
  // ---- Retail ----
  {
    key: "hartley-birch", contact: "hartley", workflow: "Retail", rep: "riley", source: "Repeat Customer",
    timeline: [[-41, "Lead", "09:50"], [-38, "Inspection Scheduled", "11:05"], [-35, "Estimate Sent", "16:20"], [-27, "Signed Contract", "13:10"], [-6, "Materials Ordered", "10:00"]],
    description: "Full reroof: tear off two layers, new architectural shingles, ridge vent and drip edge. Detached garage included.",
    owners: ["riley", "taylor"],
    fields: { Subdivision: "Stonegate", "Access Code": "Lockbox 1207", "Lead Channel": "Inbound", "Shingle Color": "Charcoal", "Project Manager": "Taylor Brooks",
      Squares: 30, Financing: "Financed", "Attic Vent?": true, "Trim Colors": "Black" },
  },
  {
    key: "hartley-linden", contact: "hartley", workflow: "Service", rep: "jordan", source: "Website", site: { street: "27 Linden Ave", town: "maple" },
    timeline: [[-402, "Lead", "10:15"], [-398, "Estimate Sent", "15:00"], [-395, "Signed Contract", "12:30"], [-390, "Job Scheduled", "09:00"],
      [-388, "Job Completed", "16:45"], [-387, "Invoiced", "11:00"], [-370, "Paid in Full", "14:20"]],
    description: "Rental property: leak at the kitchen vent pipe. Replace the pipe boot and reseal the flashing.",
    fields: { Subdivision: "Old Town", "Access Code": "Tenant has key", "Lead Channel": "Inbound" },
  },
  {
    key: "webb-aspen", contact: "webb", workflow: "Retail", rep: "jordan", source: "Referral",
    timeline: [[-20, "Lead", "10:20"], [-17, "Inspection Scheduled", "14:30"], [-12, "Estimate Sent", "17:10"]],
    description: "Reroof quote for a ranch house; hail bruising on the south slope, owner paying out of pocket.",
    fields: { Subdivision: "Aspen Court", "Access Code": "None", "Lead Channel": "Partner", Squares: 24 },
  },
  {
    key: "natarajan-hickory", contact: "natarajan", workflow: "Retail", rep: "jblake", source: "Online Ads",
    timeline: [[-16, "Lead", "08:50"], [-14, "Inspection Scheduled", "13:20"], [-9, "Estimate Sent", "15:40"]],
    description: "Two-story colonial, original roof. Customer wants options for a darker shingle.",
    fields: { Subdivision: "Hickory Glen", "Access Code": "Side gate open", "Lead Channel": "Inbound", Squares: 28 },
  },
  {
    key: "pruitt-sycamore", contact: "pruitt", workflow: "Retail", rep: "riley", source: "Yard Sign",
    timeline: [[-8, "Lead", "11:35"], [-6, "Inspection Scheduled", "09:45"], [-3, "Estimate Sent", "16:05"]],
    description: "Saw our yard sign two doors down. Reroof plus new gutters on the front.",
    fields: { Subdivision: "Sycamore Park", "Access Code": "None", "Lead Channel": "Outbound", Squares: 22 },
  },
  {
    key: "ashford-chestnut", contact: "ashford", workflow: "Retail", rep: "jordan", source: "Website",
    timeline: [[-30, "Lead", "09:10"], [-26, "Inspection Scheduled", "10:40"], [-22, "Estimate Sent", "15:15"], [-4, "Signed Contract", "18:05"]],
    description: "Reroof with synthetic underlayment and a new ridge vent. Customer asked for a Friday start if possible.",
    fields: { Subdivision: "Chestnut Hills", "Access Code": "Code 2468", "Lead Channel": "Inbound", "Shingle Color": "Slate Gray", Squares: 26, Financing: "Cash" },
  },
  {
    key: "price-poplar", contact: "price", workflow: "Retail", rep: "jblake", source: "Door Knocking",
    timeline: [[-50, "Lead", "17:30"], [-47, "Inspection Scheduled", "10:00"], [-44, "Estimate Sent", "14:10"], [-33, "Signed Contract", "11:45"],
      [-12, "Materials Ordered", "09:20"], [-5, "Job Scheduled", "15:30"]],
    description: "Reroof, 32 squares, steep back slope. Crew needs the harness kit.",
    owners: ["jblake", "taylor"],
    fields: { Subdivision: "Poplar Grove", "Access Code": "None", "Lead Channel": "Outbound", "Shingle Color": "Driftwood", "Project Manager": "Taylor Brooks",
      "Install Date": { day: { bd: 2 } }, Squares: 32, Financing: "Financed" },
  },
  {
    key: "feldman-alder", contact: "feldman", workflow: "Retail", rep: "riley", source: "Referral",
    timeline: [[-75, "Lead", "13:00"], [-72, "Inspection Scheduled", "09:30"], [-68, "Estimate Sent", "16:50"], [-60, "Signed Contract", "10:20"],
      [-40, "Materials Ordered", "08:45"], [-20, "Job Scheduled", "14:00"], [-3, "Job Completed", "17:15"], [-2, "Invoiced", "10:30"]],
    description: "Reroof and skylight reflash. Neighbor of a past customer in Stonegate.",
    owners: ["riley", "taylor"],
    fields: { Subdivision: "Stonegate", "Access Code": "Garage code 1359", "Lead Channel": "Partner", "Shingle Color": "Charcoal", "Project Manager": "Taylor Brooks",
      "Install Date": { day: -5 }, Squares: 27, Financing: "Cash" },
  },
  {
    key: "lindgren-beech", contact: "lindgren", workflow: "Retail", rep: "jordan", source: "Home Show",
    timeline: [[-120, "Lead", "12:00"], [-116, "Inspection Scheduled", "10:15"], [-112, "Estimate Sent", "15:30"], [-100, "Signed Contract", "13:40"],
      [-85, "Materials Ordered", "09:00"], [-70, "Job Scheduled", "16:20"], [-62, "Job Completed", "17:00"], [-60, "Invoiced", "11:10"], [-45, "Paid in Full", "10:05"]],
    description: "Reroof after the spring wind storm, owner paid directly. Added ice barrier at the valleys.",
    owners: ["jordan", "avery"],
    fields: { Subdivision: "Beech Hill", "Access Code": "None", "Lead Channel": "Inbound", "Shingle Color": "Weathered Gray", "Project Manager": "Avery Stone",
      "Install Date": { day: -66 }, Squares: 35, Financing: "Cash" },
  },
  {
    key: "tate-spruce", contact: "tate", workflow: "Retail", rep: "jblake", source: "Online Ads",
    timeline: [[-40, "Lead", "19:05"], [-37, "Inspection Scheduled", "11:30"], [-33, "Estimate Sent", "14:45"], [-15, "Lost - Price", "10:50"]],
    description: "Reroof quote; customer went with a lower bid.",
    fields: { Subdivision: "Spruce Meadows", "Access Code": "None", "Lead Channel": "Inbound", Squares: 21 },
  },
  {
    key: "laurent-hawthorn", contact: "laurent", workflow: "Retail", rep: "riley", source: "Website",
    timeline: [[-2, "Lead", "20:15"], [-1, "Inspection Scheduled", "09:05"]],
    description: "Web form: shingles blowing off over the back porch. Wants an inspection this week.",
    fields: { Subdivision: "Hawthorn Commons", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "ritter-elmwood", contact: "ritter", workflow: "Retail", rep: "jordan", source: "Online Ads",
    timeline: [[-1, "Lead", "15:35"]],
    description: "Called from the online ad. Roof is about 20 years old; asking for a quote.",
    fields: { Subdivision: "Elmwood", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "ferris-orchard-212", contact: "ferris", workflow: "Retail", rep: "alex", source: "Referral", site: { street: "212 Orchard St", town: "maple" },
    timeline: [[-25, "Lead", "10:00"], [-21, "Inspection Scheduled", "08:30"], [-18, "Estimate Sent", "13:30"], [-1, "Signed Contract", "16:40"]],
    description: "Duplex rental for Ferris Property Group. Reroof both units; tenants to be notified two days ahead.",
    owners: ["alex", "avery"],
    fields: { Subdivision: "Orchard District", "Access Code": "Call the property manager", "Lead Channel": "Partner", "Project Manager": "Avery Stone", Squares: 31, Financing: "Cash" },
  },
  {
    key: "park-mulberry", contact: "park", workflow: "Retail", rep: "jblake", source: "Repeat Customer",
    timeline: [[-95, "Lead", "09:15"], [-90, "Inspection Scheduled", "10:45"], [-86, "Estimate Sent", "16:10"], [-46, "Signed Contract", "12:15"],
      [-40, "Materials Ordered", "08:30"], [-35, "Job Scheduled", "15:00"], [-30, "Job Completed", "17:40"], [-28, "Invoiced", "09:50"],
      [-14, "Paid in Full", "13:25"], [-10, "Review Requested", "10:10"]],
    description: "Second job for this customer: reroof of the main house after we did his garage two years ago.",
    owners: ["jblake", "avery"],
    fields: { Subdivision: "Mulberry Farms", "Access Code": "None", "Lead Channel": "Inbound", "Shingle Color": "Slate Gray", "Project Manager": "Avery Stone",
      "Install Date": { day: -33 }, Squares: 30, Financing: "Cash" },
  },
  // ---- Insurance ----
  {
    key: "gallagher-dogwood", contact: "gallagher", workflow: "Insurance", rep: "riley", source: "Door Knocking",
    timeline: [[-18, "Lead", "16:20"], [-15, "Inspection Scheduled", "10:30"], [-11, "Claim Filed", "14:15"]],
    description: "Hail damage on all slopes and the gutters. Claim filed; waiting for the adjuster to call.",
    fields: { Subdivision: "Dogwood Estates", "Access Code": "None", "Lead Channel": "Outbound", "Insurance Carrier": "Example Mutual Insurance", Squares: 25 },
  },
  {
    key: "novak-laurel", contact: "novak", workflow: "Insurance", rep: "jordan", source: "Referral",
    timeline: [[-26, "Lead", "11:40"], [-23, "Inspection Scheduled", "09:20"], [-19, "Claim Filed", "15:05"], [-7, "Adjuster Meeting", "10:35"]],
    description: "Wind damage, missing shingles on the north slope. Adjuster meeting on site today.",
    fields: { Subdivision: "Laurel Park", "Access Code": "None", "Lead Channel": "Partner", "Insurance Carrier": "Sample Home Insurance", Squares: 23 },
  },
  {
    key: "ortiz-buckeye", contact: "ortiz", workflow: "Insurance", rep: "jblake", source: "Website",
    timeline: [[-60, "Lead", "08:55"], [-57, "Inspection Scheduled", "13:30"], [-52, "Claim Filed", "16:00"], [-44, "Adjuster Meeting", "11:15"],
      [-30, "Claim Approved", "14:40"], [-8, "Signed Contract", "10:25"], [-2, "Materials Ordered", "09:40"]],
    description: "Hail claim approved for a full replacement. Customer paying the deductible and upgrading the ridge vent.",
    owners: ["jblake"],
    fields: { Subdivision: "Buckeye Woods", "Access Code": "None", "Lead Channel": "Inbound", "Insurance Carrier": "Sample Home Insurance",
      "Claim Amount": 11620, Squares: 33, Financing: "Cash" },
  },
  {
    key: "duvall-cardinal", contact: "duvall", workflow: "Insurance", rep: "riley", source: "Online Ads",
    timeline: [[-70, "Lead", "10:10"], [-66, "Inspection Scheduled", "14:20"], [-60, "Claim Filed", "09:35"], [-48, "Adjuster Meeting", "13:00"], [-34, "Lost - Not Covered", "11:50"]],
    description: "Claim denied: the carrier called the damage wear and tear. Offered a retail quote instead.",
    fields: { Subdivision: "Cardinal Point", "Access Code": "None", "Lead Channel": "Inbound", "Insurance Carrier": "Example Mutual Insurance", Squares: 20 },
  },
  {
    key: "brennan-fox-run", contact: "brennan", workflow: "Insurance", rep: "jordan", source: "Yard Sign",
    timeline: [[-90, "Lead", "15:45"], [-86, "Inspection Scheduled", "10:00"], [-80, "Claim Filed", "12:20"], [-70, "Adjuster Meeting", "09:45"],
      [-55, "Claim Approved", "16:30"], [-40, "Signed Contract", "11:00"], [-20, "Materials Ordered", "08:40"], [-3, "Job Scheduled", "14:50"]],
    description: "Storm claim, full replacement and new gutters. Permit packet includes the drainage plan.",
    owners: ["jordan", "avery"],
    fields: { Subdivision: "Fox Run", "Access Code": "Gate opener with the neighbor", "Lead Channel": "Outbound", "Insurance Carrier": "Example Mutual Insurance",
      "Claim Amount": 21300, "Shingle Color": "Charcoal", "Project Manager": "Avery Stone", "Install Date": { day: { bd: 4 } }, Squares: 36, Financing: "Cash" },
  },
  // ---- Service ----
  {
    key: "thorne-willow", contact: "thorne", workflow: "Service", rep: "jblake", source: "Website",
    timeline: [[-3, "Lead", "08:25"]],
    description: "Water stain on the upstairs bedroom ceiling after heavy rain. Leak inspection booked.",
    fields: { Subdivision: "Willow Bend", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "kessler-millstone", contact: "kessler", workflow: "Service", rep: "jordan", source: "Website",
    timeline: [[-22, "Lead", "13:10"], [-16, "Estimate Sent", "10:45"]],
    description: "Chimney flashing repair and new cricket. Estimate sent; customer comparing quotes.",
    fields: { Subdivision: "Millstone", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "albright-larkspur", contact: "albright", workflow: "Service", rep: "riley", source: "Online Ads",
    timeline: [[-14, "Lead", "09:00"], [-11, "Estimate Sent", "15:20"], [-6, "Signed Contract", "12:00"], [-1, "Job Scheduled", "11:30"]],
    description: "Leak repair at the dormer valley. Service visit scheduled with Sam.",
    owners: ["sam"],
    fields: { Subdivision: "Larkspur", "Access Code": "Key under the planter", "Lead Channel": "Inbound", "Install Date": { day: { bd: 1 } } },
  },
  {
    key: "ferris-orchard-210", contact: "ferris", workflow: "Service", rep: "alex", source: "Repeat Customer", site: { street: "210 Orchard St", town: "maple" },
    timeline: [[-21, "Lead", "08:15"], [-19, "Estimate Sent", "14:00"], [-16, "Signed Contract", "09:30"], [-12, "Job Scheduled", "10:45"], [-6, "Job Completed", "15:55"], [-5, "Invoiced", "09:15"]],
    description: "Tenant reported a leak at the porch roof. Replaced damaged shingles and resealed the wall flashing.",
    owners: ["sam"],
    fields: { Subdivision: "Orchard District", "Access Code": "Call the property manager", "Lead Channel": "Partner" },
  },
  {
    key: "fisk-kestrel", contact: "fisk", workflow: "Service", rep: "jblake", source: "Online Ads",
    timeline: [[0, "Lead", "07:50"]],
    description: "New lead from the online ad: gutter pulling away from the fascia.",
    fields: { Subdivision: "Kestrel Woods", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "hale-bramble", contact: "hale", workflow: "Service", rep: "jordan", source: "Website",
    timeline: [[-12, "Lead", "10:30"], [-9, "No Work Needed", "14:30"]],
    description: "Inspection found condensation in the attic, not a roof leak. Recommended a bath fan vent.",
    fields: { Subdivision: "Bramble Woods", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "lindgren-shed", contact: "lindgren", workflow: "Service", rep: "jordan", source: "Repeat Customer", site: { street: "232 Beech Rd", town: "maple" },
    timeline: [[-30, "Lead", "11:00"], [-28, "Estimate Sent", "15:45"], [-27, "Signed Contract", "09:10"], [-24, "Job Scheduled", "10:30"],
      [-20, "Job Completed", "16:10"], [-19, "Invoiced", "08:50"], [-8, "Paid in Full", "12:40"]],
    description: "Workshop roof next to the main house: replace torn underlayment and two pipe boots.",
    owners: ["sam"],
    fields: { Subdivision: "Beech Hill", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  // ---- Service Plan ----
  {
    key: "lakeview-commerce", contact: "lakeview", workflow: "Service Plan", rep: "alex", source: "Referral",
    timeline: [[-200, "Signed Contract", "10:00"], [-150, "1st Visit Complete", "13:30"], [-60, "2nd Visit Complete", "11:15"]],
    description: "Yearly service plan for the dental office: four visits, gutter cleaning and a roof check each time.",
    owners: ["sam"],
    fields: { Subdivision: "Commerce Park", "Access Code": "Front desk has the roof hatch key", "Lead Channel": "Partner" },
  },
  {
    key: "vaughn-sparrow", contact: "vaughn", workflow: "Service Plan", rep: "riley", source: "Website",
    timeline: [[-170, "Signed Contract", "14:00"], [-80, "1st Visit Complete", "10:40"]],
    description: "Service plan for a 12-year-old roof. Second visit coming up.",
    owners: ["sam"],
    fields: { Subdivision: "Sparrow Hill", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  {
    key: "ferris-quarry", contact: "ferris", workflow: "Service Plan", rep: "alex", source: "Referral", site: { street: "600 Quarry Rd", town: "maple" },
    timeline: [[-400, "Signed Contract", "09:00"], [-310, "1st Visit Complete", "10:30"], [-220, "2nd Visit Complete", "11:00"], [-130, "3rd Visit Complete", "13:15"],
      [-40, "4th Visit Complete", "10:50"], [-5, "Plan Renewed", "15:20"]],
    description: "Service plan for the Ferris Property Group office building. Renewed for another year.",
    owners: ["sam"],
    fields: { Subdivision: "Quarry Business Park", "Access Code": "Building manager on site", "Lead Channel": "Partner" },
  },
  {
    key: "ames-prairie", contact: "ames", workflow: "Service Plan", rep: "jordan", source: "Home Show",
    timeline: [[-300, "Signed Contract", "12:20"], [-210, "1st Visit Complete", "09:40"], [-90, "Cancelled", "16:00"]],
    description: "Service plan cancelled after the house was sold.",
    fields: { Subdivision: "Prairie View", "Access Code": "None", "Lead Channel": "Inbound" },
  },
  // ---- Inactive ----
  {
    key: "penn-tanager", contact: "penn", workflow: "Retail", rep: "drew", source: "Old Mailer", inactive: true,
    timeline: [[-500, "Lead", "10:00"], [-495, "Inspection Scheduled", "13:00"], [-480, "Lost - No Response", "09:30"], [-300, "Archived", "17:00"]],
    description: "Old lead from the mailer campaign. No answer after three calls.",
    fields: { Subdivision: "Tanager Woods", "Access Code": "None", "Lead Channel": "Outbound" },
  },
  {
    key: "webb-aspen-duplicate", contact: "webb", workflow: "Retail", rep: "jordan", source: "Referral", inactive: true,
    timeline: [[-20, "Lead", "10:22"]],
    description: "Duplicate of the Aspen Ct job, created twice by mistake. Deactivated.",
    fields: { Subdivision: "Aspen Court", "Access Code": "None", "Lead Channel": "Partner" },
  },
];

export const FIRST_JOB_NUMBER = 4101;

function fieldValues(context: BuildContext, fields: JobStory["fields"] = {}): Row {
  const out: Row = {};
  for (const [label, value] of Object.entries(fields)) {
    out[jobField(context, label)] = typeof value === "object" ? at(context, value.day, "00:00") : value;
  }
  return out;
}

/** The jobs and the Status Changed activities of their history. */
export function buildJobs(context: BuildContext): { jobs: Row[]; statusChanges: Row[] } {
  const jobs: Row[] = [];
  const statusChanges: Row[] = [];
  STORIES.forEach((story, index) => {
    const contact = contactOf(context, story.contact);
    const steps = story.timeline.map(([day, name, time]) => ({ time: context.clock.at(day, time ?? "09:00"), ...statusOf(context, "job", story.workflow, name) }));
    const first = steps[0]!;
    const last = steps.at(-1)!;
    const street = story.site?.street ?? (contact.address_line1 as string);
    const town = story.site?.town ?? (contact.city === "Cedar Ridge" ? "cedar" : "maple");
    const owner = (contact.company as string) || (contact.last_name as string);
    const job: Row = {
      jnid: `job-${story.key}`,
      number: String(FIRST_JOB_NUMBER + index),
      type: "job",
      customer: DEMO_ACCOUNT,
      name: `${owner} - ${street}`,
      description: story.description,
      ...address(street, town),
      record_type: last.record_type, record_type_name: last.record_type_name, status: last.status, status_name: last.status_name,
      primary: { id: contact.jnid, type: "contact", name: contact.display_name, number: contact.number },
      related: [],
      owners: owners(context, story.owners ?? [story.rep]),
      ...salesRep(context, story.rep),
      ...sourceOf(context, story.source),
      location: { id: 1 },
      is_active: !story.inactive,
      approved_estimate_total: 0,
      last_estimate: 0,
      ...fieldValues(context, story.fields),
      ...authored(context, story.rep, first.time),
      date_updated: last.time,
      date_status_change: last.time,
    };
    context.jobs.set(story.key, job);
    jobs.push(job);
    steps.slice(1).forEach((step, n) => {
      const before = steps[n]!;
      statusChanges.push({
        jnid: `status-${story.key}-${n + 1}`,
        type: "activity",
        customer: DEMO_ACCOUNT,
        record_type_name: "Status Changed",
        is_status_change: true,
        is_active: true,
        is_editable: false,
        is_private: false,
        note: `Status changed from ${before.status_name} to ${step.status_name}`,
        primary: { ...jobRef(job), old_status: before.status, new_status: step.status },
        related: [jobRef(job), contactRef(contact)],
        ...authored(context, story.rep, step.time),
      });
    });
  });
  return { jobs, statusChanges };
}
