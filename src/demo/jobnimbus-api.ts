import { DEMO_API_KEY } from "../config.js";
import { key, taskTypesOf, workflowsOf, type Workflow } from "../jobnimbus/settings.js";
import type { DemoHandler } from "./fetch.js";
import { DemoBadRequest, fieldsParam, listRows, parseListParams, project, type Row } from "./query.js";
import type { DemoState, RecordTable } from "./state.js";

/**
 * The demo's JobNimbus: the /api1 endpoints this server's client calls,
 * answered from the in-memory account with the shapes of the real API (lists
 * as { count, results }, activities under `activity`, files under `files`).
 * A path the client does not call is a 404, a method it does not use a 405,
 * a query or body outside what it sends a 400, and any bearer other than the
 * demo's own a 401. Writes change the account in memory only; a job status
 * change or a task completion is recorded as JobNimbus records it.
 */

export { DEMO_API_KEY };
/** Where a file download is redirected to, like JobNimbus's signed links. */
export const DEMO_FILE_BASE = "https://files.jobnimbus.com/demo/";
const NOT_SUPPORTED = "Not supported by the demo backend";
const ID = /^[A-Za-z0-9_-]{1,64}$/;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

type Create = (state: DemoState, body: Row) => Row;
type Update = (state: DemoState, row: Row, body: Row) => Row;

interface Resource {
  table: RecordTable;
  listKey: "results" | "activity" | "files";
  /** GET /<resource>/<id> returns the record. */
  single?: true;
  /** GET /<resource>/<id> redirects to the file's download link. */
  download?: true;
  create?: Create;
  update?: Update;
}

// ---- Lookups in the account ----

function user(state: DemoState, id: unknown): Row | undefined {
  return state.users.find((row) => row.id === id);
}

function userName(row: Row | undefined): string | null {
  if (!row) return null;
  return [row.first_name, row.last_name].filter((part) => typeof part === "string" && part !== "").join(" ") || null;
}

function contactName(contact: Row): string | null {
  return text(contact.display_name) ?? ([text(contact.first_name), text(contact.last_name)].filter(Boolean).join(" ") || text(contact.company));
}

/** A job or contact as JobNimbus refers to it in `primary` and `related`. */
function refTo(state: DemoState, id: unknown): Row | null {
  if (typeof id !== "string") return null;
  const job = state.tables.jobs.get(id);
  if (job) return { id, type: "job", number: job.number, name: job.name };
  const contact = state.tables.contacts.get(id);
  if (contact) return { id, type: "contact", name: contactName(contact) };
  return null;
}

function activeStatus(workflows: Workflow[], workflow: unknown, status: unknown, what: string) {
  const found = workflows.find((w) => (typeof workflow === "number" ? w.id === workflow : typeof workflow === "string" && key(w.name) === key(workflow)));
  if (!found || !found.is_active) throw new DemoBadRequest(`${what} workflow ${JSON.stringify(workflow)} is not an active workflow of this account.`);
  const match = found.statuses.find((s) => (typeof status === "number" ? s.id === status : typeof status === "string" && key(s.name) === key(status)));
  if (!match || !match.is_active) throw new DemoBadRequest(`${what} status ${JSON.stringify(status)} is not an active status of the ${found.name} workflow.`);
  return { workflow: found, status: match };
}

function leadSource(state: DemoState, name: unknown): { source: number | null; source_name: string } {
  const sources = Array.isArray(state.settings.sources) ? state.settings.sources.filter(isRow) : [];
  const found = sources.find((s) => s.IsActive !== false && typeof s.SourceName === "string" && typeof name === "string" && key(s.SourceName) === key(name));
  if (!found) throw new DemoBadRequest(`source_name ${JSON.stringify(name)} is not an active lead source of this account.`);
  return { source: typeof found.JobSourceId === "number" ? found.JobSourceId : null, source_name: found.SourceName as string };
}

function salesRep(state: DemoState, id: unknown): string | null {
  const rep = user(state, id);
  if (!rep || rep.is_active !== true) throw new DemoBadRequest(`sales_rep ${JSON.stringify(id)} is not an active user of this account.`);
  return userName(rep);
}

function owners(state: DemoState, value: unknown): Row[] {
  if (!Array.isArray(value) || !value.every((owner) => isRow(owner) && user(state, owner.id))) {
    throw new DemoBadRequest("owners must be a list of { id } of users of this account.");
  }
  return value.map((owner) => ({ id: (owner as Row).id }));
}

function relatedRefs(state: DemoState, value: unknown): Row[] {
  if (!Array.isArray(value)) throw new DemoBadRequest("related must be a list of { id }.");
  return value.map((item) => {
    const ref = isRow(item) ? refTo(state, item.id) : null;
    if (!ref) throw new DemoBadRequest(`related id ${JSON.stringify(isRow(item) ? item.id : item)} is not a job or contact of this account.`);
    return ref;
  });
}

const stamp = (state: DemoState) => {
  const at = state.nowSeconds();
  return { date_created: at, date_updated: at, created_by: state.apiUser.id, created_by_name: state.apiUser.name };
};

const usDate = (value: unknown) => {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  return m ? `${m[2]}/${m[3]}/${m[1]}` : value;
};

// ---- Writes ----

const createContact: Create = (state, body) => {
  const display = text(body.display_name) ?? ([text(body.first_name), text(body.last_name)].filter(Boolean).join(" ") || text(body.company));
  if (!display) throw new DemoBadRequest("A contact needs a first name, a last name or a company.");
  const { workflow, status } = activeStatus(workflowsOf(state.settings, "contact"), body.record_type_name, body.status_name, "Contact");
  const contact: Row = {
    ...body,
    jnid: state.newId("contacts"), number: state.nextNumber("contacts"), type: "contact", customer: state.account,
    display_name: display, record_type: workflow.id, record_type_name: workflow.name, status: status.id, status_name: status.name,
    is_active: true, owners: [], location: { id: 1 }, ...stamp(state),
  };
  if (body.source_name !== undefined) Object.assign(contact, leadSource(state, body.source_name));
  return contact;
};

const updateContact: Update = (state, row, body) => ({ ...row, ...body, jnid: row.jnid, date_updated: state.nowSeconds() });

const createJob: Create = (state, body) => {
  const contactId = isRow(body.primary) ? body.primary.id : undefined;
  const contact = typeof contactId === "string" ? state.tables.contacts.get(contactId) : undefined;
  if (!contact) throw new DemoBadRequest("primary.id is not a contact of this account.");
  if (!text(body.name)) throw new DemoBadRequest("A job needs a name.");
  const { workflow, status } = activeStatus(workflowsOf(state.settings, "job"), body.record_type_name, body.status_name, "Job");
  const stamps = stamp(state);
  const job: Row = {
    approved_estimate_total: 0, last_estimate: 0, owners: [],
    ...body,
    jnid: state.newId("jobs"), number: state.nextNumber("jobs"), type: "job", customer: state.account, location: { id: 1 },
    record_type: workflow.id, record_type_name: workflow.name, status: status.id, status_name: status.name,
    primary: { id: contact.jnid, type: "contact", name: contactName(contact), number: contact.number }, related: [],
    is_active: true, ...stamps, date_status_change: stamps.date_created,
  };
  if (body.source_name !== undefined) Object.assign(job, leadSource(state, body.source_name));
  if (body.sales_rep !== undefined) job.sales_rep_name = salesRep(state, body.sales_rep);
  if (body.owners !== undefined) job.owners = owners(state, body.owners);
  state.onJobWrite(undefined, job);
  return job;
};

const updateJob: Update = (state, row, body) => {
  const before = structuredClone(row);
  const after: Row = { ...row, ...body, jnid: row.jnid, date_updated: state.nowSeconds() };
  if (body.status_name !== undefined && body.status_name !== row.status_name) {
    const workflowRef = typeof row.record_type === "number" ? row.record_type : row.record_type_name;
    const { status } = activeStatus(workflowsOf(state.settings, "job"), workflowRef, body.status_name, "Job");
    Object.assign(after, { status: status.id, status_name: status.name, date_status_change: state.nowSeconds() });
  }
  if (body.sales_rep !== undefined) after.sales_rep_name = salesRep(state, body.sales_rep);
  if (body.source_name !== undefined) Object.assign(after, leadSource(state, body.source_name));
  if (body.owners !== undefined) after.owners = owners(state, body.owners);
  state.onJobWrite(before, after);
  return after;
};

function taskType(state: DemoState, name: unknown) {
  const found = taskTypesOf(state.settings).find((t) => t.is_active && typeof name === "string" && key(t.name) === key(name));
  if (!found) throw new DemoBadRequest(`record_type_name ${JSON.stringify(name)} is not an active task type of this account.`);
  return { record_type: found.id, record_type_name: found.name };
}

const createTask: Create = (state, body) => {
  if (!text(body.title)) throw new DemoBadRequest("A task needs a title.");
  if (typeof body.date_start !== "number" || body.date_start < 1) throw new DemoBadRequest("A task needs date_start in Unix seconds.");
  const task: Row = {
    priority: 0, all_day: false, description: "",
    ...body,
    jnid: state.newId("tasks"), number: state.nextNumber("tasks"), type: "task", customer: state.account,
    ...taskType(state, body.record_type_name),
    date_end: typeof body.date_end === "number" ? body.date_end : body.date_start,
    related: body.related === undefined ? [] : relatedRefs(state, body.related),
    owners: body.owners === undefined ? [] : owners(state, body.owners),
    is_active: true, is_completed: false, ...stamp(state),
  };
  state.onTaskWrite(undefined, task);
  return task;
};

const updateTask: Update = (state, row, body) => {
  const before = structuredClone(row);
  const after: Row = { ...row, ...body, jnid: row.jnid, date_updated: state.nowSeconds() };
  if (body.record_type_name !== undefined) Object.assign(after, taskType(state, body.record_type_name));
  if (body.related !== undefined) after.related = relatedRefs(state, body.related);
  if (body.owners !== undefined) after.owners = owners(state, body.owners);
  state.onTaskWrite(before, after);
  return after;
};

const createNote: Create = (state, body) => {
  if (body.record_type_name !== "Note") throw new DemoBadRequest("Only notes (record_type_name \"Note\") can be created.");
  if (!text(body.note)) throw new DemoBadRequest("A note needs text.");
  const primary = refTo(state, isRow(body.primary) ? body.primary.id : undefined);
  if (!primary) throw new DemoBadRequest("primary.id is not a job or contact of this account.");
  const job = primary.type === "job" ? state.tables.jobs.get(primary.id as string) : undefined;
  const related = job && isRow(job.primary) ? [refTo(state, job.primary.id)].filter((ref): ref is Row => ref !== null) : [];
  return {
    jnid: state.newId("activities"), type: "activity", customer: state.account, record_type_name: "Note", note: body.note,
    is_editable: true, is_active: true, is_private: false, is_status_change: false,
    primary, related,
    // JobNimbus makes the API key's user the owner of a note it creates.
    owners: [{ id: state.apiUser.id }],
    ...stamp(state),
  };
};

const updateNote: Update = (state, row, body) => {
  if (Object.keys(body).length !== 1 || typeof body.note !== "string") throw new DemoBadRequest("Only the note text can be changed.");
  if (row.is_editable !== true) throw new DemoBadRequest("This activity is not editable.");
  return { ...row, note: body.note, date_updated: state.nowSeconds() };
};

const createWorkOrder: Create = (state, body) => {
  const refs = Array.isArray(body.related) ? body.related.filter(isRow) : [];
  const jobRef = refs.find((ref) => ref.type === "job");
  if (!jobRef || !state.tables.jobs.has(jobRef.id as string)) throw new DemoBadRequest("A work order needs related: a job of this account.");
  const { workflow, status } = activeStatus(workflowsOf(state.settings, "workorder"), body.record_type ?? body.record_type_name, body.status ?? body.status_name, "Work order");
  const jnid = state.newId("workorders");
  return {
    ...body,
    jnid, number: state.nextNumber("workorders"), type: "workorder", customer: body.customer ?? state.account,
    record_type: workflow.id, record_type_name: workflow.name, status: status.id, status_name: status.name,
    related: relatedRefs(state, refs),
    all_day_start_date: usDate(body.all_day_start_date), all_day_end_date: usDate(body.all_day_end_date),
    attachment_id: `${jnid}-pdf`, is_active: body.is_active ?? true, ...stamp(state),
  };
};

const RESOURCES: Record<string, Resource> = {
  contacts: { table: "contacts", listKey: "results", single: true, create: createContact, update: updateContact },
  jobs: { table: "jobs", listKey: "results", single: true, create: createJob, update: updateJob },
  tasks: { table: "tasks", listKey: "results", single: true, create: createTask, update: updateTask },
  activities: { table: "activities", listKey: "activity", single: true, create: createNote, update: updateNote },
  files: { table: "files", listKey: "files", download: true },
  payments: { table: "payments", listKey: "results" },
  budgets: { table: "budgets", listKey: "results" },
  "v2/estimates": { table: "estimates", listKey: "results", single: true },
  "v2/invoices": { table: "invoices", listKey: "results", single: true },
  "v2/materialorders": { table: "materialorders", listKey: "results", single: true },
  "v2/workorders": { table: "workorders", listKey: "results", single: true, create: createWorkOrder },
  "v2/products": { table: "products", listKey: "results" },
};

// ---- Routing ----

function readBody(body: string | undefined): Row {
  let value: unknown;
  try { value = JSON.parse(body ?? ""); } catch { throw new DemoBadRequest("The request body must be a JSON object."); }
  if (!isRow(value)) throw new DemoBadRequest("The request body must be a JSON object.");
  return value;
}

function noQuery(url: URL) {
  for (const name of url.searchParams.keys()) throw new DemoBadRequest(`unsupported query parameter "${name}"`);
}

function route(state: DemoState, url: URL, method: string, body: string | undefined): Response {
  const parts = url.pathname.slice("/api1/".length).split("/");
  if (parts[0] === "account" && parts.length === 2 && (parts[1] === "settings" || parts[1] === "users")) {
    if (method !== "GET") throw new HttpError(405, "Method not allowed");
    noQuery(url);
    return parts[1] === "settings" ? json(200, state.settings) : json(200, { users: state.users, date_updated: state.usersUpdated });
  }
  const [name, idPart, ...rest] = parts[0] === "v2" ? [`v2/${parts[1]}`, ...parts.slice(2)] : parts;
  const resource = name === undefined ? undefined : RESOURCES[name];
  if (!resource || rest.length > 0 || idPart === "") throw new HttpError(404, NOT_SUPPORTED);
  const table = state.tables[resource.table];

  if (idPart === undefined) {
    if (method === "GET") {
      const { count, results } = listRows(table.values(), parseListParams(url.searchParams));
      return json(200, { count, [resource.listKey]: results });
    }
    if (method === "POST" && resource.create) {
      noQuery(url);
      const created = resource.create(state, readBody(body));
      table.set(created.jnid as string, created);
      return json(200, created);
    }
    throw new HttpError(405, "Method not allowed");
  }

  let id: string;
  try { id = decodeURIComponent(idPart); } catch { throw new HttpError(404, NOT_SUPPORTED); }
  if (method === "GET" && resource.download) {
    noQuery(url);
    const file = table.get(id);
    if (!file || file.is_active === false) throw new HttpError(404, "Not found");
    return new Response(null, { status: 302, headers: { location: `${DEMO_FILE_BASE}${encodeURIComponent(id)}.pdf` } });
  }
  if (method === "GET" && resource.single) {
    for (const name of url.searchParams.keys()) if (name !== "fields") throw new DemoBadRequest(`unsupported query parameter "${name}"`);
    const row = table.get(id);
    if (!row) throw new HttpError(404, "Not found");
    return json(200, project(row, fieldsParam(url.searchParams)));
  }
  if (method === "GET") throw new HttpError(404, NOT_SUPPORTED);
  if (method === "PUT" && resource.update) {
    noQuery(url);
    const row = table.get(id);
    if (!row) throw new HttpError(404, "Not found");
    const saved = resource.update(state, row, readBody(body));
    table.set(id, saved);
    return json(200, saved);
  }
  throw new HttpError(405, "Method not allowed");
}

function answer(run: () => Response): Response {
  try {
    return run();
  } catch (error) {
    if (error instanceof DemoBadRequest) return json(400, { message: error.message });
    if (error instanceof HttpError) return json(error.status, { message: error.message });
    return json(500, { message: `Demo backend error: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/** The handlers for createDemoFetch: the /api1 API and the file download host. */
export function jobNimbusHandlers(state: DemoState): { jobnimbus: DemoHandler; files: DemoHandler } {
  return {
    jobnimbus: async (url, init) => answer(() => {
      if (init.headers.get("authorization") !== `Bearer ${DEMO_API_KEY}`) throw new HttpError(401, "Unauthorized");
      return route(state, url, init.method, init.body);
    }),
    files: async (url, init) => answer(() => {
      if (init.method !== "GET") throw new HttpError(405, "Method not allowed");
      noQuery(url);
      const match = /^\/demo\/([^/]+)\.pdf$/.exec(url.pathname);
      const id = match ? decodeURIComponent(match[1]!) : "";
      const bytes = ID.test(id) ? state.fileBytes.get(id) : undefined;
      if (!bytes) throw new HttpError(404, "Not found");
      return new Response(bytes.slice(), { status: 200, headers: { "content-type": "application/pdf", "content-length": String(bytes.length) } });
    }),
  };
}
