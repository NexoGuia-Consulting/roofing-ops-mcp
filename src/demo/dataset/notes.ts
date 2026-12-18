import type { Row } from "../state.js";
import { authored, DEMO_ACCOUNT, jobAndContact, userOf, type BuildContext } from "./shared.js";

/**
 * Notes and emails on the demo jobs, written the way a roofing office writes
 * them. Emails use the JobNimbus Email activity format: the subject in <b>,
 * the text, then "Email received from: Name (address)" or "Email sent to:".
 */

/** [story key, day, office time, author, text]. */
const NOTES: Array<[string, number, string, string, string]> = [
  ["hartley-birch", -41, "10:05", "morgan", "Ellen texted us about her own house this time (we fixed the rental leak last year). Wants a full reroof quote."],
  ["hartley-birch", -38, "12:40", "riley", "Measured the roof: 30 squares, two layers, 6/12 pitch. Decking soft near the back chimney, plan on a few sheets."],
  ["hartley-birch", -35, "16:30", "riley", "Estimate sent with the Charcoal color she picked from the sample board. Financing paperwork included."],
  ["hartley-birch", -27, "13:20", "riley", "Contract signed. She asked for the detached garage to be done the same week."],
  ["hartley-birch", -20, "09:15", "morgan", "HOA approval came back for Stonegate. Saved the letter to the job files."],
  ["hartley-birch", -9, "11:00", "morgan", "Permit issued by Maple Hollow building department. Copy is in the files."],
  ["hartley-birch", -6, "10:10", "taylor", "Materials ordered from Example Supply Co., delivery to the driveway. @SamOkafor please check the chimney flashing before tear-off."],
  ["hartley-birch", -2, "15:45", "riley", "Ellen asked to start after 7:30, so the crew starts at 8; the dog stays inside. Lockbox code is in the access field."],
  ["hartley-linden", -401, "14:00", "jordan", "Tenant reports a drip in the kitchen during storms. Likely the vent pipe boot."],
  ["hartley-linden", -388, "16:30", "jordan", "Replaced the pipe boot and resealed the flashing. Tested with a hose, no leak."],
  ["webb-aspen", -17, "15:30", "jordan", "Inspection done: hail bruising on the south slope, granule loss in the gutters. Took 24 photos."],
  ["webb-aspen", -12, "17:20", "jordan", "Estimate sent. Marcus is getting two other quotes."],
  ["webb-aspen", -3, "12:10", "jordan", "Left a voicemail about the estimate. No answer yet."],
  ["natarajan-hickory", -14, "14:00", "jblake", "Original roof from the late nineties. Some curling on the west side, no active leaks."],
  ["natarajan-hickory", -9, "16:00", "jblake", "Estimate sent with two color options. She wants to see a house nearby with the darker shingle."],
  ["pruitt-sycamore", -6, "10:30", "riley", "Measured 22 squares. Front gutters are sagging; added new gutters to the quote."],
  ["pruitt-sycamore", -3, "16:15", "riley", "Estimate sent. He prefers texts over calls."],
  ["ashford-chestnut", -26, "11:30", "jordan", "Inspection done; ridge vent is cracked in two places."],
  ["ashford-chestnut", -4, "18:15", "jordan", "Contract signed tonight. Customer asked for a Friday start; told her we will confirm after the permit."],
  ["price-poplar", -47, "11:00", "jblake", "Steep back slope, crew needs the harness kit and roof jacks."],
  ["price-poplar", -33, "12:00", "jblake", "Contract signed, financing approved."],
  ["price-poplar", -12, "09:40", "taylor", "Materials ordered. Delivery set for the day before the install."],
  ["price-poplar", -5, "15:40", "taylor", "Install scheduled. Crew lead is me."],
  ["feldman-alder", -72, "10:15", "riley", "Skylight flashing is the main leak point. Recommend reflash with the reroof."],
  ["feldman-alder", -60, "10:30", "riley", "Contract signed. Neighbor referral from Stonegate."],
  ["feldman-alder", -20, "14:15", "taylor", "Install scheduled; HOA notified."],
  ["feldman-alder", -3, "17:30", "taylor", "Install done. Cleaned the yard with the magnet sweep twice. Final walkthrough booked."],
  ["feldman-alder", -1, "14:30", "morgan", "First payment received by check and logged. Balance due on the invoice."],
  ["lindgren-beech", -112, "15:45", "jordan", "Estimate sent. He met us at the home show in the spring."],
  ["lindgren-beech", -62, "17:15", "avery", "Install finished. Added ice barrier at both valleys as agreed."],
  ["lindgren-beech", -45, "10:20", "morgan", "Paid in full. Sent the warranty certificate."],
  ["lindgren-shed", -28, "16:00", "jordan", "Victor asked us to look at the workshop roof next door too. Small repair quote sent."],
  ["lindgren-shed", -20, "16:30", "sam", "Replaced the torn underlayment and two pipe boots on the workshop."],
  ["tate-spruce", -33, "15:00", "jblake", "Estimate sent. She mentioned another bid that came in lower."],
  ["tate-spruce", -15, "11:00", "jblake", "She went with the other bid. Marked as lost on price."],
  ["laurent-hawthorn", -1, "09:20", "riley", "Called back, inspection booked. Shingles are blowing off over the back porch."],
  ["ritter-elmwood", -1, "15:50", "jordan", "Roof is about 20 years old. Estimate appointment booked."],
  ["ferris-orchard-212", -21, "09:30", "alex", "Duplex for Ferris Property Group. Both units have tenants; property manager wants two days notice."],
  ["ferris-orchard-212", -1, "16:50", "alex", "Contract signed by the property manager. HOA form still needed before we schedule."],
  ["park-mulberry", -86, "16:20", "jblake", "Estimate sent. We did his garage two years ago."],
  ["park-mulberry", -30, "17:50", "avery", "Install done, all clean. George was happy with the crew."],
  ["park-mulberry", -10, "13:00", "jblake", "Asked George for a review; he said he would post one this week."],
  ["gallagher-dogwood", -15, "11:30", "riley", "Hail hits on every slope and dents in the gutters. Photos uploaded."],
  ["gallagher-dogwood", -11, "14:30", "riley", "Claim filed with Example Mutual Insurance. Waiting for the adjuster to call."],
  ["novak-laurel", -23, "10:00", "jordan", "Wind damage, about a dozen shingles missing on the north slope. Tarped the worst spot."],
  ["novak-laurel", -7, "10:45", "jordan", "Adjuster meeting set for a week from today at 2 PM on site."],
  ["ortiz-buckeye", -44, "11:30", "jblake", "Met the adjuster; he agreed on a full replacement."],
  ["ortiz-buckeye", -30, "14:50", "jblake", "Claim approved. Customer wants to upgrade the ridge vent and pay the difference."],
  ["ortiz-buckeye", -2, "09:50", "avery", "Materials ordered; waiting on a date from the customer."],
  ["duvall-cardinal", -48, "13:15", "riley", "Adjuster called it wear and tear. Customer disappointed."],
  ["duvall-cardinal", -34, "12:00", "riley", "Claim denied in writing. Offered a retail quote; she will think about it."],
  ["brennan-fox-run", -70, "10:00", "jordan", "Adjuster meeting went well; gutters added to the claim."],
  ["brennan-fox-run", -3, "15:00", "avery", "Install scheduled. Permit packet with the drainage plan is in the files."],
  ["thorne-willow", -3, "08:40", "morgan", "Water stain on the upstairs bedroom ceiling after the heavy rain. Booked a leak inspection with Sam."],
  ["kessler-millstone", -16, "11:00", "jordan", "Estimate sent for the chimney flashing and cricket. He is comparing quotes."],
  ["albright-larkspur", -12, "13:45", "sam", "Found the leak at the dormer valley. Needs new membrane and shingles in that valley."],
  ["albright-larkspur", -1, "11:55", "morgan", "Service visit scheduled. Key is under the planter by the side door."],
  ["ferris-orchard-210", -6, "16:10", "sam", "Replaced the damaged shingles on the porch roof and resealed the wall flashing. Tenant signed off."],
  ["hale-bramble", -9, "14:40", "jordan", "No roof leak: condensation from the bath fan venting into the attic. Recommended a vent kit, no charge."],
  ["lakeview-commerce", -60, "11:30", "sam", "Second plan visit done. Gutters cleaned, two loose shingles fixed over the entrance."],
  ["vaughn-sparrow", -80, "10:50", "sam", "First plan visit done. Roof in good shape; gutters were full of seeds."],
  ["ferris-quarry", -5, "15:30", "alex", "Plan renewed for another year. Same visit schedule."],
  ["fisk-kestrel", 0, "08:00", "morgan", "New lead from the online ad: gutter pulling away from the fascia over the garage."],
];

/** [story key, day, office time, staff user, received, subject, text]. */
const EMAILS: Array<[string, number, string, string, boolean, string, string]> = [
  ["hartley-birch", -36, "08:30", "riley", true, "Shingle samples", "Thanks for leaving the sample board. We like the Charcoal best."],
  ["hartley-birch", -26, "09:10", "riley", false, "Your signed contract", "Attached is a copy of your signed contract. Next we apply for the permit and HOA approval."],
  ["hartley-birch", -3, "19:20", "riley", true, "Start time", "Could the crew start after 7:30? We leave for work around then."],
  ["webb-aspen", -11, "21:05", "jordan", true, "Question on the estimate", "Does the price include hauling away the old shingles?"],
  ["natarajan-hickory", -8, "12:40", "jblake", false, "Nearby house with the darker shingle", "Here is an address in Cedar Ridge where we installed the darker color last spring."],
  ["feldman-alder", -2, "10:40", "morgan", false, "Your invoice", "Thank you for choosing Summit Roofing Co. Your invoice is attached; the balance is due in 30 days."],
  ["gallagher-dogwood", -10, "16:15", "riley", true, "Claim number", "The carrier sent the claim number today. The adjuster should call within a week."],
  ["ferris-orchard-212", -2, "11:25", "alex", true, "Duplex contract", "Approved on our side. Please send the HOA form so we can schedule."],
];

export function buildNotes(context: BuildContext): { notes: Row[]; emails: Row[] } {
  const notes = NOTES.map(([job, day, time, author, text], index) => {
    const [jobLink, contactLink] = jobAndContact(context, job);
    return {
      jnid: `note-${String(index + 1).padStart(3, "0")}`,
      type: "activity",
      customer: DEMO_ACCOUNT,
      record_type_name: "Note",
      note: text,
      is_editable: true,
      is_active: true,
      is_private: false,
      is_status_change: false,
      primary: jobLink,
      related: [contactLink],
      owners: [{ id: userOf(context, author).id }],
      ...authored(context, author, context.clock.at(day, time)),
    };
  });
  const emails = EMAILS.map(([job, day, time, staff, received, subject, text], index) => {
    const [jobLink, contactLink] = jobAndContact(context, job);
    const contact = [...context.contacts.values()].find((row) => row.jnid === contactLink!.id)!;
    const person = `${contact.display_name} (${contact.email})`;
    return {
      jnid: `email-${String(index + 1).padStart(3, "0")}`,
      type: "activity",
      customer: DEMO_ACCOUNT,
      record_type_name: "Email",
      note: `<b>${subject}</b>\n${text}\n${received ? "Email received from" : "Email sent to"}: ${person}`,
      email_status: received ? "received" : "sent",
      is_editable: false,
      is_active: true,
      is_private: false,
      is_status_change: false,
      primary: jobLink,
      related: [contactLink],
      ...authored(context, staff, context.clock.at(day, time)),
    };
  });
  return { notes, emails };
}
