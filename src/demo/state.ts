import { key, workflowsOf } from "../jobnimbus/settings.js";

/**
 * The demo account in memory: one mutable map per JobNimbus resource, copied
 * from the dataset when the server starts, so writes change only this
 * session and a restart gives the starting data back. Writes that JobNimbus
 * logs as activities (a job status change, a task completed) are recorded
 * here, as JobNimbus records them, so reports and recent activity see them.
 */

export type Row = Record<string, unknown>;

export const RECORD_TABLES = [
  "contacts", "jobs", "tasks", "activities", "files",
  "estimates", "invoices", "payments", "budgets", "materialorders", "workorders", "products",
] as const;
export type RecordTable = (typeof RECORD_TABLES)[number];

/** The id prefix of records created during the session, per table. */
const ID_PREFIX: Record<RecordTable, string> = {
  contacts: "contact", jobs: "job", tasks: "task", activities: "activity", files: "file",
  estimates: "estimate", invoices: "invoice", payments: "payment", budgets: "budget",
  materialorders: "materialorder", workorders: "workorder", products: "product",
};

/** The starting data of the demo account. */
export interface DemoDataset {
  /** The JobNimbus account id that records carry as `customer`. */
  account: string;
  /** The user of the API key: JobNimbus writes notes and activities as this user. */
  apiUser: { id: string; name: string };
  /** GET /account/settings, as JobNimbus returns it. */
  settings: Row;
  /** The `users` of GET /account/users. */
  users: Row[];
  /** The `date_updated` of GET /account/users. */
  usersUpdated: number;
  tables: Record<RecordTable, Row[]>;
  /** The bytes behind each downloadable file, by file jnid. */
  files: Record<string, Uint8Array>;
}

export function emptyTables(): Record<RecordTable, Row[]> {
  return Object.fromEntries(RECORD_TABLES.map((table) => [table, []])) as unknown as Record<RecordTable, Row[]>;
}

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

export interface StatusRef {
  workflow: { id: number | null; name: string };
  status: { id: number | null; name: string };
}

export interface DemoState {
  readonly account: string;
  readonly apiUser: { id: string; name: string };
  readonly settings: Row;
  readonly users: Row[];
  readonly usersUpdated: number;
  readonly tables: Record<RecordTable, Map<string, Row>>;
  readonly fileBytes: ReadonlyMap<string, Uint8Array>;
  /** The time of a write, in Unix seconds. */
  nowSeconds(): number;
  /** A new record id for the table: job-new-1, job-new-2, ... */
  newId(table: RecordTable): string;
  /** The next record number: one more than the highest numeric `number` in the table. */
  nextNumber(table: RecordTable): string;
  /** A job workflow (by name or id) and one of its statuses (loose name match), with their ids; null when unknown. */
  jobStatus(workflow: string | number, status: string): StatusRef | null;
  /** Called after every job create or update: records a status change and tells the listeners. */
  onJobWrite(before: Row | undefined, after: Row): void;
  /** Called after every task create or update: records a completion change. */
  onTaskWrite(before: Row | undefined, after: Row): void;
  /** Listens to job writes (the demo clears the job search index with it). Returns a function that stops listening. */
  addJobWriteListener(listener: (jnid: string) => void): () => void;
}

/** A reference to a job, as JobNimbus writes it in `primary` and `related`. */
function jobRef(job: Row): Row {
  return { id: job.jnid, type: "job", number: job.number, name: job.name };
}

export function createDemoState(dataset: DemoDataset, now: () => number = Date.now): DemoState {
  const tables = Object.fromEntries(RECORD_TABLES.map((table) => [
    table,
    new Map(structuredClone(dataset.tables[table]).map((row) => [row.jnid as string, row])),
  ])) as unknown as Record<RecordTable, Map<string, Row>>;
  const counters = new Map<RecordTable, number>();
  const listeners = new Set<(jnid: string) => void>();
  const nowSeconds = () => Math.floor(now() / 1000);

  const newId = (table: RecordTable) => {
    const next = (counters.get(table) ?? 0) + 1;
    counters.set(table, next);
    return `${ID_PREFIX[table]}-new-${next}`;
  };

  const jobStatus = (workflow: string | number, status: string): StatusRef | null => {
    const found = workflowsOf(dataset.settings, "job")
      .find((w) => (typeof workflow === "number" ? w.id === workflow : key(w.name) === key(workflow)));
    const match = found?.statuses.find((s) => key(s.name) === key(status));
    return found && match ? { workflow: { id: found.id, name: found.name }, status: { id: match.id, name: match.name } } : null;
  };

  const record = (row: Row) => {
    tables.activities.set(row.jnid as string, row);
  };

  return {
    account: dataset.account,
    apiUser: { ...dataset.apiUser },
    settings: structuredClone(dataset.settings),
    users: structuredClone(dataset.users),
    usersUpdated: dataset.usersUpdated,
    tables,
    fileBytes: new Map(Object.entries(dataset.files)),
    nowSeconds,
    newId,
    nextNumber(table) {
      let highest = 0;
      for (const row of tables[table].values()) {
        const number = Number(row.number);
        if (Number.isSafeInteger(number) && number > highest) highest = number;
      }
      return String(highest + 1);
    },
    jobStatus,
    onJobWrite(before, after) {
      if (before && before.status_name !== after.status_name) {
        const workflow = (after.record_type as number | undefined) ?? (after.record_type_name as string);
        const statusId = (name: unknown) => (typeof name === "string" ? jobStatus(workflow, name)?.status.id ?? null : null);
        const at = nowSeconds();
        const related = [jobRef(after)];
        if (isRow(after.primary)) related.push({ id: after.primary.id, type: after.primary.type ?? "contact", name: after.primary.name });
        record({
          jnid: newId("activities"), type: "activity", record_type_name: "Status Changed", is_status_change: true,
          is_active: true, is_editable: false, is_private: false,
          note: `Status changed from ${String(before.status_name)} to ${String(after.status_name)}`,
          primary: { ...jobRef(after), old_status: statusId(before.status_name), new_status: statusId(after.status_name) },
          related,
          created_by: dataset.apiUser.id, created_by_name: dataset.apiUser.name, date_created: at, date_updated: at,
        });
      }
      for (const listener of listeners) listener(after.jnid as string);
    },
    onTaskWrite(before, after) {
      const was = before?.is_completed === true;
      const is = after.is_completed === true;
      if (was === is) return;
      const at = nowSeconds();
      record({
        jnid: newId("activities"), type: "activity", record_type_name: is ? "Task Completed" : "Task Incompleted", is_status_change: false,
        is_active: true, is_editable: false, is_private: false,
        primary: { id: after.jnid, type: "task", name: after.title },
        related: structuredClone(Array.isArray(after.related) ? after.related : []),
        created_by: dataset.apiUser.id, created_by_name: dataset.apiUser.name, date_created: at, date_updated: at,
      });
    },
    addJobWriteListener(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
