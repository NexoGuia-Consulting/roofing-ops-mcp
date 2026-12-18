import { createDemoClock } from "../clock.js";
import { emptyTables, type DemoDataset } from "../state.js";
import { buildFiles } from "./files.js";
import { buildFinance, buildProducts } from "./finance.js";
import { buildJobs } from "./jobs.js";
import { buildNotes } from "./notes.js";
import { buildApiUser, buildContacts, buildUsers } from "./people.js";
import { demoSettings } from "./settings.js";
import { DEMO_ACCOUNT, type BuildContext } from "./shared.js";
import { buildTasks } from "./tasks.js";

export { DEMO_ACCOUNT, DEMO_TEMPLATE_ID } from "./shared.js";

/**
 * The fictional Summit Roofing Co. JobNimbus account, anchored to the office
 * day of `now`: every date is relative to that day, and the same `now` always
 * gives the same dataset (ids never depend on it).
 */
export function buildDemoDataset(now: number): DemoDataset {
  const clock = createDemoClock(now);
  const context: BuildContext = { clock, settings: demoSettings(), users: new Map(), contacts: new Map(), jobs: new Map() };
  const users = buildUsers(context);
  const tables = emptyTables();
  tables.contacts = buildContacts(context);
  const { jobs, statusChanges } = buildJobs(context);
  tables.jobs = jobs;
  tables.products = buildProducts(context);
  const finance = buildFinance(context);
  tables.estimates = finance.estimates;
  tables.invoices = finance.invoices;
  tables.payments = finance.payments;
  tables.budgets = finance.budgets;
  tables.materialorders = finance.materialorders;
  tables.workorders = finance.workorders;
  const { tasks, taskEvents } = buildTasks(context);
  tables.tasks = tasks;
  const { notes, emails } = buildNotes(context);
  const { files, bytes } = buildFiles(context);
  tables.files = files;
  tables.activities = [...statusChanges, ...finance.invoiceEvents, ...taskEvents, ...notes, ...emails]
    .sort((a, b) => (a.date_created as number) - (b.date_created as number) || String(a.jnid).localeCompare(String(b.jnid)));
  return {
    account: DEMO_ACCOUNT,
    apiUser: buildApiUser(context),
    settings: context.settings,
    users,
    usersUpdated: clock.at(-30, "08:00"),
    tables,
    files: bytes,
  };
}
