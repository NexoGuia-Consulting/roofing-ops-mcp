import type { DemoClock } from "../clock.js";
import type { Row } from "../state.js";
import type { DemoSettings } from "./settings.js";

/** The demo account id: the `customer` of every record, as in JobNimbus. */
export const DEMO_ACCOUNT = "acct-summit";
/** The work order PDF template the demo account's work orders use. */
export const DEMO_TEMPLATE_ID = "tpl-summit-wo";

export const round2 = (value: number) => Math.round(value * 100) / 100;
export const sum = (values: number[]) => round2(values.reduce((total, value) => total + value, 0));

/** A day relative to today: a number of calendar days, or { bd: n } for business day n (see DemoClock.businessDay). */
export type When = number | { bd: number };

/** What the builders share: the clock, the settings and the records built so far, by story key. */
export interface BuildContext {
  clock: DemoClock;
  settings: DemoSettings;
  users: Map<string, Row>;
  contacts: Map<string, Row>;
  jobs: Map<string, Row>;
}

export function dayOf(context: BuildContext, when: When): number {
  return typeof when === "number" ? when : context.clock.businessDay(when.bd);
}

export function at(context: BuildContext, when: When, time = "09:00"): number {
  return context.clock.at(dayOf(context, when), time);
}

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Demo dataset: unknown ${what}.`);
  return value;
}

export const userOf = (context: BuildContext, key: string) => found(context.users.get(key), `user "${key}"`);
export const contactOf = (context: BuildContext, key: string) => found(context.contacts.get(key), `contact "${key}"`);
export const jobOf = (context: BuildContext, key: string) => found(context.jobs.get(key), `job "${key}"`);

export const fullName = (user: Row) => `${user.first_name} ${user.last_name}`;

/** created_by and the create and update dates of a record written by a user at a time. */
export function authored(context: BuildContext, userKey: string, time: number): Row {
  const user = userOf(context, userKey);
  return { created_by: user.id, created_by_name: fullName(user), date_created: time, date_updated: time };
}

export function salesRep(context: BuildContext, userKey: string): Row {
  const user = userOf(context, userKey);
  return { sales_rep: user.id, sales_rep_name: fullName(user) };
}

export const owners = (context: BuildContext, keys: readonly string[]) => keys.map((key) => ({ id: userOf(context, key).id }));

export const jobRef = (job: Row): Row => ({ id: job.jnid, type: "job", number: job.number, name: job.name });
export const contactRef = (contact: Row): Row => ({ id: contact.jnid, type: "contact", number: contact.number, name: contact.display_name });

/** The job and its contact, the way JobNimbus links a record to both. */
export function jobAndContact(context: BuildContext, jobKey: string): Row[] {
  const job = jobOf(context, jobKey);
  const contactId = (job.primary as Row).id;
  const contact = found([...context.contacts.values()].find((row) => row.jnid === contactId), `contact of job "${jobKey}"`);
  return [jobRef(job), contactRef(contact)];
}

/** A workflow status of the settings by name, with ids; an unknown name stops the build. */
export function statusOf(context: BuildContext, objectType: "job" | "contact" | "workorder", workflowName: string, statusName: string) {
  const workflow = found(context.settings.workflows.find((w) => w.object_type === objectType && w.name === workflowName), `${objectType} workflow "${workflowName}"`);
  const status = found(workflow.status.find((s) => s.name === statusName), `status "${statusName}" of ${workflowName}`);
  return { record_type: workflow.id, record_type_name: workflow.name, status: status.id, status_name: status.name };
}

export function sourceOf(context: BuildContext, name: string): Row {
  const source = found(context.settings.sources.find((s) => s.SourceName === name), `lead source "${name}"`);
  return { source: source.JobSourceId, source_name: source.SourceName };
}

export function taskTypeOf(context: BuildContext, name: string): Row {
  const type = found(context.settings.taskTypes.find((t) => t.TypeName === name && t.IsActive), `active task type "${name}"`);
  return { record_type: type.TaskTypeId, record_type_name: type.TypeName };
}

/** A custom field key (cf_...) of jobs by its label. */
export function jobField(context: BuildContext, label: string): string {
  return found(context.settings.custom_fields_job.find((f) => f.title.trim() === label), `job custom field "${label}"`).field;
}
