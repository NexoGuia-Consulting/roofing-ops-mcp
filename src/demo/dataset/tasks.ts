import type { Row } from "../state.js";
import { at, authored, dayOf, DEMO_ACCOUNT, jobAndContact, jobOf, owners, taskTypeOf, type BuildContext, type When } from "./shared.js";

/**
 * Tasks of the demo account around today: five overdue, five today, the rest
 * of this week and next week, some completed (each with its Task Completed
 * activity) and one deactivated. Dates are business days, like a crew's week.
 */

interface TaskSpec {
  job: string;
  type: string;
  title: string;
  owners: string[];
  when: When;
  time: string;
  /** Minutes the task takes; default 60. */
  minutes?: number;
  description?: string;
  done?: true;
  inactive?: true;
  author?: string;
}

const TASKS: TaskSpec[] = [
  // Overdue, still open.
  { job: "webb-aspen", type: "Follow-Up Call", title: "Call about the estimate", owners: ["jordan"], when: { bd: -2 }, time: "10:00", description: "Ask if he has questions on the shingle options." },
  { job: "natarajan-hickory", type: "Follow-Up Call", title: "Follow up on the estimate", owners: ["jblake"], when: { bd: -1 }, time: "15:00" },
  { job: "kessler-millstone", type: "Follow-Up Call", title: "Check that the estimate was received", owners: ["jordan"], when: { bd: -4 }, time: "11:00" },
  { job: "ferris-orchard-210", type: "Task", title: "Send the invoice reminder", owners: ["morgan"], when: { bd: -1 }, time: "09:00", minutes: 30 },
  { job: "gallagher-dogwood", type: "Task", title: "Upload claim photos to the carrier portal", owners: ["riley"], when: { bd: -3 }, time: "13:00" },
  // Today.
  { job: "feldman-alder", type: "Site Visit", title: "Final walkthrough with the homeowner", owners: ["taylor"], when: 0, time: "08:00", description: "Check the skylight flashing and pick up the yard magnets." },
  { job: "thorne-willow", type: "Inspection", title: "Leak inspection", owners: ["sam"], when: 0, time: "10:30", minutes: 90, description: "Stain over the upstairs bedroom. Bring the moisture meter." },
  { job: "fisk-kestrel", type: "Follow-Up Call", title: "Call the new lead back", owners: ["jblake"], when: 0, time: "11:30", minutes: 15 },
  { job: "novak-laurel", type: "Appointment", title: "Adjuster meeting on site", owners: ["jordan", "avery"], when: 0, time: "14:00", minutes: 90, description: "Meet the adjuster from the carrier; bring the inspection photos." },
  { job: "pruitt-sycamore", type: "Follow-Up Call", title: "Answer questions about the estimate", owners: ["riley"], when: 0, time: "16:00", minutes: 30 },
  // Rest of this week.
  { job: "albright-larkspur", type: "Task", title: "Confirm the arrival window with the customer", owners: ["morgan"], when: { bd: 1 }, time: "07:30", minutes: 15 },
  { job: "laurent-hawthorn", type: "Inspection", title: "Roof inspection and measurements", owners: ["riley"], when: { bd: 1 }, time: "09:00", minutes: 90 },
  { job: "price-poplar", type: "Task", title: "Check the material delivery", owners: ["taylor"], when: { bd: 1 }, time: "13:00", minutes: 30 },
  { job: "ortiz-buckeye", type: "Follow-Up Call", title: "Confirm the install date with the homeowner", owners: ["jblake"], when: { bd: 2 }, time: "10:00", minutes: 15 },
  { job: "hartley-birch", type: "Task", title: "Book the dumpster for the tear-off", owners: ["taylor"], when: { bd: 2 }, time: "11:00", minutes: 15 },
  { job: "ashford-chestnut", type: "Task", title: "Apply for the building permit", owners: ["morgan"], when: { bd: 2 }, time: "09:00" },
  { job: "vaughn-sparrow", type: "Appointment", title: "Plan visit: confirm access with the homeowner", owners: ["sam"], when: { bd: 2 }, time: "15:00", minutes: 15 },
  { job: "brennan-fox-run", type: "Site Visit", title: "Pre-install site check", owners: ["avery"], when: { bd: 3 }, time: "09:30" },
  { job: "ferris-orchard-212", type: "Follow-Up Call", title: "Send the HOA approval form to the property manager", owners: ["alex"], when: { bd: 3 }, time: "14:00", minutes: 15 },
  { job: "ritter-elmwood", type: "Appointment", title: "Estimate appointment", owners: ["jordan"], when: { bd: 4 }, time: "16:00" },
  // Next week.
  { job: "webb-aspen", type: "Follow-Up Call", title: "Second follow-up if no answer", owners: ["jordan"], when: { bd: 5 }, time: "10:00", minutes: 15 },
  { job: "park-mulberry", type: "Follow-Up Call", title: "Check that the review was posted", owners: ["jblake"], when: { bd: 5 }, time: "12:00", minutes: 15 },
  { job: "gallagher-dogwood", type: "Appointment", title: "Adjuster meeting", owners: ["riley"], when: { bd: 6 }, time: "11:00", minutes: 90 },
  { job: "ashford-chestnut", type: "Task", title: "Order materials", owners: ["taylor"], when: { bd: 6 }, time: "10:00", minutes: 30 },
  { job: "lakeview-commerce", type: "Site Visit", title: "Walk the roof with the office manager", owners: ["sam"], when: { bd: 7 }, time: "09:00" },
  { job: "ortiz-buckeye", type: "Task", title: "Book the dumpster", owners: ["avery"], when: { bd: 8 }, time: "08:30", minutes: 15 },
  // Completed.
  { job: "hartley-birch", type: "Inspection", title: "Roof inspection and measurements", owners: ["riley"], when: -38, time: "10:00", minutes: 90, done: true },
  { job: "hartley-birch", type: "Task", title: "Order materials", owners: ["taylor"], when: -6, time: "09:00", minutes: 30, done: true },
  { job: "webb-aspen", type: "Inspection", title: "Roof inspection", owners: ["jordan"], when: -17, time: "14:30", done: true },
  { job: "feldman-alder", type: "Task", title: "Send the final invoice", owners: ["morgan"], when: -2, time: "10:00", minutes: 30, done: true },
  { job: "albright-larkspur", type: "Inspection", title: "Leak inspection", owners: ["sam"], when: -12, time: "13:00", done: true },
  { job: "novak-laurel", type: "Task", title: "File the claim with the carrier", owners: ["jordan"], when: -19, time: "15:00", done: true },
  { job: "price-poplar", type: "Task", title: "Order materials", owners: ["taylor"], when: -12, time: "09:00", minutes: 30, done: true },
  // Deactivated.
  { job: "tate-spruce", type: "Follow-Up Call", title: "Last call before closing the job", owners: ["jblake"], when: -16, time: "11:00", minutes: 15, inactive: true },
];

/** The tasks, and a Task Completed activity for each completed one. */
export function buildTasks(context: BuildContext): { tasks: Row[]; taskEvents: Row[] } {
  const tasks: Row[] = [];
  const taskEvents: Row[] = [];
  TASKS.forEach((spec, index) => {
    const start = at(context, spec.when, spec.time);
    const id = `task-${String(index + 1).padStart(3, "0")}`;
    const related = jobAndContact(context, spec.job);
    // Three days before its date, but never in the future nor before its job.
    const created = Math.max(Number(jobOf(context, spec.job).date_created), context.clock.at(Math.min(dayOf(context, spec.when) - 3, -1), "16:00"));
    const doneAt = start + (spec.minutes ?? 60) * 60;
    const task: Row = {
      jnid: id,
      number: String(index + 1),
      type: "task",
      customer: DEMO_ACCOUNT,
      title: spec.title,
      description: spec.description ?? "",
      ...taskTypeOf(context, spec.type),
      date_start: start,
      date_end: start + (spec.minutes ?? 60) * 60,
      all_day: false,
      priority: 0,
      related,
      owners: owners(context, spec.owners),
      is_active: !spec.inactive,
      is_completed: spec.done === true,
      ...authored(context, spec.author ?? "morgan", created),
      date_updated: spec.done ? doneAt : created,
    };
    tasks.push(task);
    if (spec.done) {
      taskEvents.push({
        jnid: `task-done-${String(index + 1).padStart(3, "0")}`,
        type: "activity",
        customer: DEMO_ACCOUNT,
        record_type_name: "Task Completed",
        is_status_change: false,
        is_active: true,
        is_editable: false,
        is_private: false,
        primary: { id, type: "task", name: spec.title },
        related: structuredClone(related),
        ...authored(context, spec.owners[0]!, doneAt),
      });
    }
  });
  return { tasks, taskEvents };
}
