import type { AppConfig } from "../config.js";
import { countUpstreamRequest } from "../request-count.js";
import { draftHash } from "../draft-id.js";
import { confirmation, localConfirmations, type ConfirmationStore } from "./confirmations.js";
import { getUsers, listJobFiles, jobFilesOverview, type UsersInput, type JobFilesInput } from "./operational-reads.js";
import { downloadJobFile, getJobFile, type JobFileInput } from "./job-file.js";
import { JobNimbusApiError, providerDiagnostic } from "./errors.js";
import { searchJobs, sharedJobIndex, type SearchJobsInput } from "./search-jobs.js";
import { findJobNimbusCustomer, type CustomerLookupInput } from "./customer-lookup.js";
import { getJobContext, type JobContextExtras, type JobContextInput } from "./job-context.js";
import { jobContextCustomFields, labelCustomFields, type CustomFieldsOrUnknown } from "./custom-fields.js";
import { prepareContact, type CreateContactInput } from "./contact-create.js";
import { prepareJob, type CreateJobInput } from "./job-create.js";
import { contactFieldsOf, jobUpdatePath, parseUpdateJob, prepareJobUpdate, unconfirmedFields, type ParsedUpdateJob, type UpdateJobInput } from "./job-update.js";
import { contactRenamePath, prepareContactRename, unconfirmedContactFields } from "./contact-rename.js";
import { signedContractsReport, type SignedContractsInput } from "./signed-contracts.js";
import { parseCreateWorkOrder, prepareWorkOrder, unconfirmedWorkOrderFields, type CreateWorkOrderInput } from "./work-order-create.js";
import { estimateFollowups, type EstimateFollowupsInput } from "./estimate-followups.js";
import { invoicesReport, type InvoicesReportInput } from "./invoices-report.js";
import { jobsByStatus, type JobsByStatusInput } from "./jobs-by-status.js";
import { findTasks, type FindTasksInput } from "./find-tasks.js";
import { NOTE_EXCERPT_MAX, recentActivity, type RecentActivityInput } from "./recent-activity.js";
import { schedule, type ScheduleInput } from "./schedule.js";
import { salesReport, type SalesReportInput } from "./sales-report.js";
import { findContacts, type FindContactsInput } from "./find-contacts.js";
import { listJobNotes, type JobNotesInput, type JobNotesPage } from "./job-notes.js";
import type { RecordEmails } from "./job-emails.js";
import { buildReference, type ReferenceInput } from "./reference.js";
import { sanitizeContact, sanitizeJob, sanitizeTaskDetail } from "./sanitize.js";
import { CONTACT_SOURCE_FIELDS, contactLeadSource, ownLeadSource, primaryContactId, type LeadSource } from "./lead-source.js";
import { parseUserDirectory, sharedUserDirectory, withOwnerNames } from "./user-directory.js";
import { taskDateToUnix, type TaskDate } from "./office-time.js";
import { canonicalTaskType, key, SETTINGS_PATH, SettingsCache, sharedSettingsCache, workflowsOf } from "./settings.js";
import {
  getFinance, getFinanceRecord, getJobFinancials, listFinance, listFinanceRecords, listProducts,
  type FinanceGetInput, type FinanceGetKind, type FinanceKind, type FinanceListInput,
  type FinanceRecordGetInput, type FinanceRecordListInput,
  type JobFinancialsInput, type ProductListInput,
} from "./finance.js";

/** Finance records carry line items; allow larger bodies than the default (still bounded). */
const FINANCE_MIN_RESPONSE_BYTES = 1_048_576;
/** Full job pages (custom fields included) for the signed-contracts report. */
const REPORT_MIN_RESPONSE_BYTES = 2_097_152;

/** Longest task description accepted on create or update. */
export const TASK_DESCRIPTION_INPUT_MAX = 4000;
/** Most owners accepted on one task write. */
export const TASK_OWNERS_MAX = 10;

export interface CreateTaskInput {
  title: string;
  /** YYYY-MM-DD, YYYY-MM-DDTHH:mm (office time), ISO date-time with offset, or Unix seconds. */
  dateStart: TaskDate;
  recordTypeName: string;
  dateEnd?: TaskDate;
  relatedId?: string;
  priority?: number;
  /** Account user ids (jobnimbus_get_users); each must be an active user. */
  ownerIds?: string[];
  description?: string;
}

export interface UpdateTaskInput {
  jnid: string;
  title?: string;
  dateStart?: TaskDate;
  dateEnd?: TaskDate;
  recordTypeName?: string;
  isCompleted?: boolean;
  priority?: number;
  relatedId?: string;
  /** Replaces the owner list. Inactive users are accepted only if already owners of the task. */
  ownerIds?: string[];
  /** Replaces the description; an empty string clears it. */
  description?: string;
}

export interface TaskWriteResult extends Record<string, unknown> {
  warnings: string[];
}

export interface CreateNoteInput {
  note: string;
  primaryId: string;
  /**
   * Optional JobNimbus account user ids sent as activity `owners`.
   * Non-durable for tagging/mentions — prefer `@FirstLast` in `note` text.
   */
  ownerIds?: string[];
}

export interface UpdateNoteInput {
  jnid: string;
  note: string;
  /** Last 40 or more characters of the note as it is now, when the ending must change. */
  currentEnding?: string;
}

export interface UpdateJobStatusInput {
  jnid: string;
  statusName: string;
}

export interface JobStatusUpdateResult extends Record<string, unknown> {
  status: "updated" | "unchanged";
  workflow: string;
  previous_status: string | null;
  new_status: string;
  job: unknown;
  warnings: string[];
}

type ResourceName = "contacts" | "jobs" | "tasks" | "notes";
type Read = (path: string) => Promise<unknown>;
type HttpMethod = "GET" | "POST" | "PUT";

const JNID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Characters of a long note's ending that an edit must keep, unless currentEnding proves it was read. */
const NOTE_ENDING_CHARS = 40;

function normalizeNoteText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Shortest normalized suffix of at least 40 characters that occurs only once. */
function requiredNoteEnding(storedNorm: string): string {
  const start = Math.min(NOTE_ENDING_CHARS, storedNorm.length);
  for (let length = start; length < storedNorm.length; length++) {
    const ending = storedNorm.slice(-length);
    if (storedNorm.indexOf(ending) === storedNorm.length - length) return ending;
  }
  return storedNorm;
}

function assertLongNoteEnding(stored: string, next: string, proof: string | undefined): void {
  if (stored.length <= NOTE_EXCERPT_MAX) return;
  const storedNorm = normalizeNoteText(stored);
  const nextNorm = normalizeNoteText(next);
  const ending = requiredNoteEnding(storedNorm);
  if (nextNorm.includes(ending)) return;
  const proofNorm = proof === undefined ? "" : normalizeNoteText(proof);
  if (proofNorm.length >= ending.length && storedNorm.endsWith(proofNorm)) return;
  throw new JobNimbusApiError(
    "Note update blocked: the new text lacks the end of the current note. No write was sent. Read the full note with jobnimbus_list_job_notes, then keep the ending or send current_ending with the end of the current note, at least 40 characters, more if that text repeats.",
  );
}

function createdId(value: unknown): string | null {
  if (!value || typeof value !== "object" || !("jnid" in value)) return null;
  return typeof value.jnid === "string" && JNID_PATTERN.test(value.jnid) ? value.jnid : null;
}

async function readBodyWithLimit(
  response: Response,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (!response.body) {
    return "";
  }

  if (signal?.aborted) {
    const abortError = new Error("The operation was aborted");
    abortError.name = "AbortError";
    throw abortError;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        const abortError = new Error("The operation was aborted");
        abortError.name = "AbortError";
        throw abortError;
      }
      const { value, done } = await reader.read();
      if (done) {
        // cancel() on abort resolves the pending read with done=true; treat that as abort.
        if (signal?.aborted) {
          const abortError = new Error("The operation was aborted");
          abortError.name = "AbortError";
          throw abortError;
        }
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        throw new JobNimbusApiError(
          `JobNimbus response exceeded the ${maximumBytes}-byte safety limit.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Already released after cancel/abort paths.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function assertJnid(jnid: string): void {
  if (!JNID_PATTERN.test(jnid)) {
    throw new JobNimbusApiError("Invalid JobNimbus record ID.");
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** date_end 0 means "no end" in JobNimbus; any other end must not be before the start. */
function assertTaskRange(dateStart: number, dateEnd: number | undefined): void {
  if (dateEnd !== undefined && dateEnd > 0 && dateEnd < dateStart) {
    throw new JobNimbusApiError("Invalid task dates: date_end is before date_start. No write was sent.");
  }
}

function assertTaskDescription(description: string | undefined, allowEmpty: boolean): void {
  if (description === undefined) return;
  if ((!allowEmpty && description.length === 0) || description.length > TASK_DESCRIPTION_INPUT_MAX) {
    throw new JobNimbusApiError(`Invalid description: use 1 to ${TASK_DESCRIPTION_INPUT_MAX} characters. No write was sent.`);
  }
}

function validateOwnerList(ids: string[]): void {
  if (ids.length === 0 || ids.length > TASK_OWNERS_MAX) {
    throw new JobNimbusApiError(`owner_ids must list 1 to ${TASK_OWNERS_MAX} JobNimbus user ids. No write was sent.`);
  }
  for (const id of ids) assertJnid(id);
  if (new Set(ids).size !== ids.length) throw new JobNimbusApiError("owner_ids contains the same user twice. No write was sent.");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** A read's overall time budget, in configured timeouts (both attempts and the pause). */
export const GET_BUDGET_TIMEOUTS = 2;
/** Pause before the one GET retry. */
export const GET_RETRY_PAUSE_MS = 400;
/** A GET is retried only when at least this much of its budget is left after the pause. */
export const GET_RETRY_MIN_WINDOW_MS = 1_000;

/** Network failure before any HTTP response (retryable for a GET). */
class UnreachableError extends JobNimbusApiError {
  constructor() { super("Unable to reach JobNimbus."); }
}

/** Network failure, timeout, HTTP 429 or 5xx: worth one retry for a read. */
function isRetryableRead(error: unknown): boolean {
  if (isAbortError(error) || error instanceof UnreachableError) return true;
  return error instanceof JobNimbusApiError && error.status !== undefined && (error.status === 429 || error.status >= 500);
}

/**
 * HTTP 4xx other than 408 (timeout) and 429 (rate limit): JobNimbus refused
 * the write, so nothing was changed. Everything else on a write stays unconfirmed.
 */
function isWriteRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** Retry timing; tests inject a fake clock and sleep. */
export interface RetryOptions {
  pauseMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const defaultRetry: RetryOptions = {
  pauseMs: GET_RETRY_PAUSE_MS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/**
 * Fingerprint inputs of a contact or job create: the exact POST body and the ids of the
 * possible duplicates shown, sorted. allow_duplicate is not part of it.
 */
function createDraftParts(body: Record<string, unknown>, duplicates: Record<string, unknown>[]) {
  return [body, duplicates.map((d) => String(d.jnid)).sort()];
}

/** next_step of a contact or job draft whose duplicate check could not finish. */
const DRAFT_CHECK_INCOMPLETE = "The check for possible duplicates could not finish, so a confirm will be refused until it completes. Show this draft and any possible duplicates to the user; call again with the same fields in a moment for a complete draft, or search JobNimbus before creating.";
// Revalidation can stop a replay before the single-use store is consulted.
const NO_WRITE_THIS_CALL = "This call sent no write. Check JobNimbus for a previous attempt. ";
/** next_step of a confirm refused because its own duplicate check could not finish. */
const CONFIRM_CHECK_INCOMPLETE = "This call sent no write because the duplicate check could not finish. Check JobNimbus for a previous attempt before considering another confirmation. Do not retry automatically.";

export class JobNimbusClient {
  constructor(
    private readonly config: AppConfig,
    private readonly fetchImplementation: typeof fetch = globalThis.fetch,
    retry: Partial<RetryOptions> = {},
    private readonly confirmations: ConfirmationStore = localConfirmations(),
  ) {
    this.retry = { ...defaultRetry, ...retry };
  }

  private readonly retry: RetryOptions;

  /** Fills missing owners[].name from /account/users (cached, includes inactive users). */
  async withOwnerNames<T>(value: T): Promise<T> {
    // Cached account users (incl. inactive), shared by clients of the same JobNimbus account.
    const directory = sharedUserDirectory(`${this.config.jobNimbusBaseUrl}\n${this.config.jobNimbusApiKey}`);
    return withOwnerNames(value, directory, (path) => this.request("GET", path));
  }

  /**
   * Account settings, cached for five minutes per JobNimbus account in this
   * isolate. Read with the larger report byte bound; failures are not cached.
   */
  protected readSettings(fresh = false): Promise<unknown> {
    const cache = fresh ? new SettingsCache() : sharedSettingsCache(`${this.config.jobNimbusBaseUrl}\n${this.config.jobNimbusApiKey}`);
    return cache.get(() => this.request("GET", SETTINGS_PATH, undefined, Math.max(this.config.maxResponseBytes, REPORT_MIN_RESPONSE_BYTES)));
  }

  /** Wraps a reader so that every account/settings read goes through the cache. */
  private withSettings(read: Read): Read {
    return (path) => (path === SETTINGS_PATH ? this.readSettings() : read(path));
  }

  private plainRead: Read = (path) => this.request("GET", path);

  async getContact(jnid: string): Promise<unknown> {
    return this.getResource("contacts", jnid);
  }

  /**
   * The contact a Podium JNID attribute links to (Podium lead signals): one
   * GET asking only for jnid, is_active and the lead source. JobNimbus may
   * return the whole record anyway; callers keep only those fields.
   */
  async getContactLink(jnid: string): Promise<unknown> {
    assertJnid(jnid);
    return this.request("GET", `contacts/${encodeURIComponent(jnid)}?fields=jnid,is_active,source,source_name`);
  }

  async getJob(jnid: string): Promise<unknown> {
    return this.getResource("jobs", jnid);
  }

  /**
   * jobnimbus_get_contact: the sanitized contact plus `lead_source` (the
   * contact's own, from the record already read) and `custom_fields` labelled
   * from the cached settings (one settings read when not cached).
   */
  async getContactWithLeadSource(jnid: string): Promise<Record<string, unknown>> {
    const raw = await this.getContact(jnid);
    const custom = await labelCustomFields(raw, "contact", () => this.readSettings(), this.config.allowedTools);
    return withCustomFields({ ...sanitizeContact(raw), lead_source: contactLeadSource(raw) }, custom);
  }

  /**
   * jobnimbus_get_job: the sanitized job plus `lead_source` (its own, else its
   * primary contact's, read with one GET). A failed contact read gives
   * `from: "unresolved"` and a warning, never an empty source.
   */
  async getJobWithLeadSource(jnid: string): Promise<Record<string, unknown>> {
    const raw = await this.getJob(jnid);
    // Custom fields come from the record already read; settings are read beside the contact fallback.
    const [withSource, custom] = await Promise.all([this.jobLeadSource(raw), labelCustomFields(raw, "job", () => this.readSettings(), this.config.allowedTools)]);
    return withCustomFields(withSource, custom);
  }

  private async jobLeadSource(raw: unknown): Promise<Record<string, unknown>> {
    const job = sanitizeJob(raw);
    const own = ownLeadSource(raw, "job");
    if (own.from !== null) return { ...job, lead_source: { id: own.id, name: own.name, from: "job" } satisfies LeadSource };
    const contactId = primaryContactId(raw);
    if (contactId === null) return { ...job, lead_source: { id: null, name: null, from: "none" } satisfies LeadSource };
    try {
      const contact = await this.request("GET", `contacts/${encodeURIComponent(contactId)}?${new URLSearchParams({ fields: CONTACT_SOURCE_FIELDS })}`);
      if (contact === null || typeof contact !== "object" || (contact as { jnid?: unknown }).jnid !== contactId) {
        throw new JobNimbusApiError("JobNimbus returned an invalid contact record.");
      }
      return { ...job, lead_source: contactLeadSource(contact) };
    } catch {
      return {
        ...job,
        lead_source: { id: null, name: null, from: "unresolved" } satisfies LeadSource,
        warnings: ["The primary contact could not be read, so the lead source is unknown, not empty."],
      };
    }
  }

  async searchJobs(input: SearchJobsInput) {
    return searchJobs(input, this.config.maxPageSize, (resource, query) =>
      this.request("GET", `${resource}?${query.toString()}`),
    this.reportRead, sharedJobIndex(`${this.config.jobNimbusBaseUrl}\n${this.config.jobNimbusApiKey}`));
  }

  /** Contacts matching an exact phone/email, and their jobs (used by ops_customer_360). */
  async findCustomer(input: CustomerLookupInput) {
    return findJobNimbusCustomer(input, this.config.maxPageSize, (path) => this.request("GET", path), { withLeadSource: true });
  }

  /**
   * Job context. `include: ["financials"]` needs the finance tools in this
   * connection's profile and `include: ["files"]` needs jobnimbus_list_job_files
   * (`include: ["custom_fields"]` is allowed on every profile);
   * otherwise the call is refused before any read.
   */
  async getJobContext(input: JobContextInput) {
    const requested = Array.isArray((input as { include?: unknown }).include) ? (input as { include: unknown[] }).include : [];
    const jnid = (input as { jnid?: unknown }).jnid;
    if (requested.includes("financials") && !this.config.allowedTools.includes("jobnimbus_get_job_financials")) {
      throw new JobNimbusApiError(`include "financials" needs the finance tools, which this connection's ${this.config.permissionProfile} profile does not have. Remove "financials" from include; nothing was read.`);
    }
    if (requested.includes("files") && !this.config.allowedTools.includes("jobnimbus_list_job_files")) {
      throw new JobNimbusApiError("include \"files\" needs jobnimbus_list_job_files, which this connection does not have. Remove \"files\" from include; nothing was read.");
    }
    const extras: JobContextExtras = {};
    if (typeof jnid === "string") {
      if (requested.includes("financials")) extras.financials = () => this.getJobFinancials({ jnid });
      if (requested.includes("files")) extras.files = () => jobFilesOverview(jnid, this.config.maxPageSize, (path) => this.request("GET", path));
      // Apply the same field policy as the standalone job and contact reads.
      if (requested.includes("custom_fields")) extras.custom_fields = () => jobContextCustomFields(jnid, (path) => this.request("GET", path), () => this.readSettings(), this.config.allowedTools);
    }
    return this.withOwnerNames(await getJobContext(input, this.config.maxPageSize, (path) => this.request("GET", path), extras));
  }

  /** Paged full note history of one job, or with type=emails the emails of a job or contact (larger byte bound for long notes). */
  async listJobNotes(input: JobNotesInput & { type: "emails" }): Promise<RecordEmails>;
  async listJobNotes(input: JobNotesInput & { type?: "notes" }): Promise<JobNotesPage>;
  async listJobNotes(input: JobNotesInput): Promise<JobNotesPage | RecordEmails>;
  async listJobNotes(input: JobNotesInput): Promise<JobNotesPage | RecordEmails> {
    return listJobNotes(input, this.config.maxPageSize, this.financeRead);
  }

  async getUsers(input: UsersInput) { return getUsers(input, this.config.maxPageSize, (path) => this.request("GET", path)); }

  /** Workflows, statuses with categories, task types, lead sources, active users and the company's business rules. */
  async getReference(input: ReferenceInput) { return buildReference(input, () => this.readSettings(), () => this.request("GET", "account/users")); }

  async listJobFiles(input: JobFilesInput) { return listJobFiles(input, this.config.maxPageSize, (path) => this.request("GET", path)); }

  /** One PDF of one job. Every check runs on its metadata first; only then is downloadJobFile called, once. */
  async getJobFile(input: JobFileInput) {
    const access = { finance: this.config.allowedTools.includes("jobnimbus_get_job_financials"), profile: this.config.permissionProfile };
    return getJobFile(input, access, (path) => this.request("GET", path), (jobId, fileId, size) => this.downloadJobFile(jobId, fileId, size));
  }

  /** The download itself, apart from its checks so that the remote server can record it before it starts. `_jobId` is for that record. */
  protected downloadJobFile(_jobId: string, fileId: string, size: number): Promise<Uint8Array> {
    return downloadJobFile(fileId, size, {
      baseUrl: this.config.jobNimbusBaseUrl, apiKey: this.config.jobNimbusApiKey, timeoutMs: this.config.requestTimeoutMs,
      // Workers' fetch must not be called with another `this`.
      fetch: (input, init) => this.fetchImplementation(input, init),
    });
  }

  private financeRead = (path: string): Promise<unknown> =>
    this.request("GET", path, undefined, Math.max(this.config.maxResponseBytes, FINANCE_MIN_RESPONSE_BYTES));

  async listFinance(kind: Exclude<FinanceKind, "products">, input: FinanceListInput) {
    return listFinance(kind, input, this.config.maxPageSize, this.financeRead);
  }

  async listFinanceRecords(input: FinanceRecordListInput) {
    return listFinanceRecords(input, this.config.maxPageSize, this.financeRead);
  }

  async getFinanceRecord(input: FinanceRecordGetInput) {
    return getFinanceRecord(input, this.financeRead);
  }

  async listProducts(input: ProductListInput) {
    return listProducts(input, this.config.maxPageSize, this.financeRead);
  }

  async getFinance(kind: FinanceGetKind, input: FinanceGetInput) {
    return getFinance(kind, input, this.financeRead);
  }

  async getJobFinancials(input: JobFinancialsInput) {
    return getJobFinancials(input, this.financeRead);
  }

  /** Contract report reads full job records; allow larger (still bounded) pages. */
  private reportRead = (path: string): Promise<unknown> =>
    this.request("GET", path, undefined, Math.max(this.config.maxResponseBytes, REPORT_MIN_RESPONSE_BYTES));

  async signedContractsReport(input: SignedContractsInput) {
    return signedContractsReport(input, this.config.maxPageSize, this.withSettings(this.reportRead), this.config.allowedTools);
  }

  /** Invoices sent (or created, or dated) in a period, with balances. */
  async invoicesReport(input: InvoicesReportInput) {
    return invoicesReport(input, this.reportRead);
  }

  /** Leads, estimates sent, contracts signed, losses and close rate per sales rep in a period of at most a year. */
  async salesReport(input: SalesReportInput) {
    return salesReport(input, this.config.maxPageSize, this.withSettings(this.reportRead));
  }

  async estimateFollowups(input: EstimateFollowupsInput) {
    return estimateFollowups(input, this.config.maxPageSize, this.withSettings(this.reportRead));
  }

  /** Count/list jobs of one workflow in a status list or status-order range; include_value needs the finance tools. */
  async jobsByStatus(input: JobsByStatusInput) {
    return jobsByStatus(input, this.config.maxPageSize, this.withSettings(this.reportRead), undefined, {
      allowed: this.config.allowedTools.includes("jobnimbus_get_job_financials"),
      profile: this.config.permissionProfile,
    });
  }

  /** Tasks by owner, scheduled start window, completion, overdue, type and linked job. */
  async findTasks(input: FindTasksInput) {
    return findTasks(input, this.config.maxPageSize, this.withSettings(this.reportRead));
  }

  /** Work orders and dated tasks in a range of at most 31 days, by day and crew (no amounts). */
  async schedule(input: ScheduleInput) {
    return schedule(input, this.config.maxPageSize, this.withSettings(this.reportRead));
  }

  /** What changed in a window of at most 7 days; invoice and payment sections need the finance tools. */
  async recentActivity(input: RecentActivityInput) {
    return recentActivity(input, this.config.maxPageSize, this.withSettings(this.reportRead), {
      finance: this.config.allowedTools.includes("jobnimbus_get_job_financials"),
      profile: this.config.permissionProfile,
    });
  }

  /** Contacts by name, workflow/status, creation date, sales rep, city or zip. */
  async findContacts(input: FindContactsInput) {
    return findContacts(input, this.config.maxPageSize, this.withSettings(this.reportRead));
  }

  /**
   * Two-step contact creation. Without confirm only reads (settings + duplicate
   * check) and returns the exact draft and its draft_id. confirm=true needs that
   * draft_id (its presence is checked before any read); a duplicate check that
   * could not finish (even with allow_duplicate), a different id, or
   * unacknowledged duplicates block. Otherwise sends one POST /contacts
   * (audited on the remote server).
   */
  async createContact(input: CreateContactInput) {
    const { parsed, prepared } = await prepareContact(
      input, this.config.maxPageSize, (path) => this.request("GET", path), this.withSettings(this.financeRead),
    );
    const draft = {
      contact: prepared.body,
      name: prepared.display_name,
      workflow_check: prepared.workflow_check,
      possible_duplicates: prepared.possible_duplicates,
      duplicate_check_complete: prepared.duplicate_check_complete,
      warnings: prepared.warnings,
    };
    if (parsed.confirm && !prepared.duplicate_check_complete) {
      return { status: "blocked_duplicate_check_incomplete", ...draft, draft_id: parsed.draft_id, next_step: CONFIRM_CHECK_INCOMPLETE };
    }
    const approval = await confirmation(this.confirmations, "create_contact", createDraftParts(prepared.body, prepared.possible_duplicates), parsed);
    if (!parsed.confirm) {
      return {
        status: "draft_not_created",
        draft_id: approval.id,
        ...draft,
        next_step: !prepared.duplicate_check_complete
          ? DRAFT_CHECK_INCOMPLETE
          : prepared.possible_duplicates.length
            ? "Possible duplicates found. Show them and the draft to the user. Create only if they confirm it is a different person: call again with the same fields, confirm=true, this draft_id and allow_duplicate=true."
            : "Show this draft to the user. Call again with the same fields, confirm=true and this draft_id only after they approve it.",
      };
    }
    if (approval.changed) {
      return {
        status: "blocked_changed_since_draft", draft_id: approval.id,
        ...draft,
        next_step: NO_WRITE_THIS_CALL + "The contact or its possible duplicates differ from the approved draft. Show this new draft to the user and confirm again with its draft_id only after they approve it.",
      };
    }
    if (prepared.possible_duplicates.length && !parsed.allow_duplicate) {
      return {
        status: "blocked_possible_duplicate", draft_id: approval.id,
        ...draft,
        next_step: NO_WRITE_THIS_CALL + "Show the possible duplicates to the user; use an existing contact, or call again with this draft_id and allow_duplicate=true if they confirm it is a different person.",
      };
    }
    await approval.reserve();
    const created = await this.postContact(prepared.body);
    const contact = sanitizeContact(created);
    if (!createdId(created)) {
      const warning = "JobNimbus accepted the contact without a valid ID. Look for it by name, phone or email in JobNimbus. Do not create it again.";
      return { status: "created", verified: false, contact: { ...contact, jnid: null }, warnings: [...prepared.warnings, warning] };
    }
    return { status: "created", contact, warnings: prepared.warnings };
  }

  /**
   * Two-step job creation for an existing contact. Without confirm only reads
   * and returns the exact draft and its draft_id. confirm=true needs that
   * draft_id (its presence is checked before any read); a duplicate check that
   * could not finish (even with allow_duplicate), a different id, or
   * unacknowledged same-address jobs block. Otherwise sends one POST /jobs
   * (audited on the remote server).
   */
  async createJob(input: CreateJobInput) {
    const { parsed, prepared } = await prepareJob(
      input, this.config.maxPageSize, (path) => this.request("GET", path), this.withSettings(this.financeRead),
    );
    const draft = {
      job: prepared.body,
      contact: prepared.contact,
      sales_rep: prepared.sales_rep,
      workflow_check: prepared.workflow_check,
      possible_duplicates: prepared.possible_duplicates,
      duplicate_check_complete: prepared.duplicate_check_complete,
      warnings: prepared.warnings,
    };
    if (parsed.confirm && !prepared.duplicate_check_complete) {
      return { status: "blocked_duplicate_check_incomplete", ...draft, draft_id: parsed.draft_id, next_step: CONFIRM_CHECK_INCOMPLETE };
    }
    const approval = await confirmation(this.confirmations, "create_job", createDraftParts(prepared.body, prepared.possible_duplicates), parsed);
    if (!parsed.confirm) {
      return {
        status: "draft_not_created",
        draft_id: approval.id,
        ...draft,
        next_step: !prepared.duplicate_check_complete
          ? DRAFT_CHECK_INCOMPLETE
          : prepared.possible_duplicates.length
            ? "Active jobs already exist at this address. Show them and the draft to the user. Create only if they confirm it is a separate job: call again with the same fields, confirm=true, this draft_id and allow_duplicate=true."
            : "Show this draft to the user. Call again with the same fields, confirm=true and this draft_id only after they approve it.",
      };
    }
    if (approval.changed) {
      return {
        status: "blocked_changed_since_draft", draft_id: approval.id,
        ...draft,
        next_step: NO_WRITE_THIS_CALL + "The job or the active jobs at its address differ from the approved draft. Show this new draft to the user and confirm again with its draft_id only after they approve it.",
      };
    }
    if (prepared.possible_duplicates.length && !parsed.allow_duplicate) {
      return { status: "blocked_possible_duplicate", draft_id: approval.id, ...draft, next_step: NO_WRITE_THIS_CALL + "Use the existing job, or call again with this draft_id and allow_duplicate=true if the user confirms it is a separate job." };
    }
    await approval.reserve();
    const created = await this.postJob(prepared.body);
    const job = sanitizeJob(created) as Record<string, unknown>;
    const warnings = [...prepared.warnings];
    if (!createdId(created)) {
      warnings.push("JobNimbus accepted the job without a valid ID. Look for it by address and contact in JobNimbus. Do not create it again.");
      return { status: "created", verified: false, job: { ...job, jnid: null }, warnings };
    }
    if (parsed.sales_rep_id) {
      const rep = job.sales_rep;
      const repId = typeof rep === "object" && rep !== null ? (rep as Record<string, unknown>).id : rep;
      if (repId !== parsed.sales_rep_id) warnings.push("The job was created, but JobNimbus did not confirm the sales rep; check it in JobNimbus. Do not create the job again.");
    }
    return { status: "created", job: await this.withOwnerNames(job), warnings };
  }

  /** The only job create: one POST /api1/jobs with the prepared body. */
  protected async postJob(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "jobs", body);
  }

  /** The only contact write: one POST /api1/contacts with the prepared body. */
  protected async postContact(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "contacts", body);
  }

  async getTask(jnid: string): Promise<unknown> {
    return this.getResource("tasks", jnid);
  }

  /**
   * Creates one task. Dates are converted to Unix seconds, owners are checked
   * against the account user directory, and only then is one POST /tasks sent
   * (audited on the remote server). Warns when the response does not echo the
   * requested owners or description.
   */
  async createTask(input: CreateTaskInput): Promise<TaskWriteResult> {
    const dateStart = taskDateToUnix(input.dateStart, "date_start");
    if (dateStart < 1) throw new JobNimbusApiError("Invalid date_start: a task needs a start date. No write was sent.");
    const dateEnd = input.dateEnd === undefined ? undefined : taskDateToUnix(input.dateEnd, "date_end");
    assertTaskRange(dateStart, dateEnd);
    if (input.relatedId !== undefined) assertJnid(input.relatedId);
    assertTaskDescription(input.description, false);
    const body: Record<string, unknown> = {
      title: input.title,
      date_start: dateStart,
      record_type_name: await this.checkTaskType(input.recordTypeName),
    };
    if (dateEnd !== undefined) body.date_end = dateEnd;
    if (input.priority !== undefined) body.priority = input.priority;
    if (input.relatedId !== undefined) body.related = [{ id: input.relatedId }];
    if (input.description !== undefined) body.description = input.description;
    if (input.ownerIds !== undefined) {
      await this.checkTaskOwners(input.ownerIds, new Set());
      body.owners = input.ownerIds.map((id) => ({ id }));
    }
    const saved = await this.postTask(body);
    return this.taskWriteResult(saved, input.ownerIds, input.description, "Do not create the task again.");
  }

  /**
   * Updates only the given task fields. Reads the task first when the other
   * end of the date range or the current owners are needed for validation.
   */
  async updateTask(input: UpdateTaskInput): Promise<TaskWriteResult> {
    assertJnid(input.jnid);
    const dateStart = input.dateStart === undefined ? undefined : taskDateToUnix(input.dateStart, "date_start");
    if (dateStart !== undefined && dateStart < 1) throw new JobNimbusApiError("Invalid date_start: a task needs a start date. No write was sent.");
    const dateEnd = input.dateEnd === undefined ? undefined : taskDateToUnix(input.dateEnd, "date_end");
    if (input.relatedId !== undefined) assertJnid(input.relatedId);
    assertTaskDescription(input.description, true);
    if (input.ownerIds !== undefined) validateOwnerList(input.ownerIds);
    const body: Record<string, unknown> = {};
    if (input.title !== undefined) body.title = input.title;
    if (dateStart !== undefined) body.date_start = dateStart;
    if (dateEnd !== undefined) body.date_end = dateEnd;
    if (input.recordTypeName !== undefined) body.record_type_name = await this.checkTaskType(input.recordTypeName);
    if (input.isCompleted !== undefined) body.is_completed = input.isCompleted;
    if (input.priority !== undefined) body.priority = input.priority;
    if (input.relatedId !== undefined) body.related = [{ id: input.relatedId }];
    if (input.description !== undefined) body.description = input.description;
    if (input.ownerIds !== undefined) body.owners = input.ownerIds.map((id) => ({ id }));
    if (Object.keys(body).length === 0) {
      throw new JobNimbusApiError("Task update requires at least one field.");
    }
    if (dateStart !== undefined && dateEnd !== undefined) assertTaskRange(dateStart, dateEnd);
    const needsCurrent = input.ownerIds !== undefined || (dateStart === undefined) !== (dateEnd === undefined);
    if (needsCurrent) {
      const current = await this.request("GET", `tasks/${encodeURIComponent(input.jnid)}?${new URLSearchParams({ fields: "jnid,date_start,date_end,owners" })}`);
      if (!isPlainRecord(current) || current.jnid !== input.jnid) {
        throw new JobNimbusApiError("Task update blocked: the exact task could not be read. No write was sent.");
      }
      const currentStart = typeof current.date_start === "number" ? current.date_start : undefined;
      const currentEnd = typeof current.date_end === "number" ? current.date_end : undefined;
      const start = dateStart ?? currentStart;
      if (start !== undefined) assertTaskRange(start, dateEnd ?? currentEnd);
      if (input.ownerIds !== undefined) {
        const owners = Array.isArray(current.owners) ? current.owners : [];
        const existing = new Set(owners.map((owner) => (isPlainRecord(owner) ? owner.id : undefined)).filter((id): id is string => typeof id === "string"));
        await this.checkTaskOwners(input.ownerIds, existing);
      }
    }
    const saved = await this.putTask(input.jnid, body);
    return this.taskWriteResult(saved, input.ownerIds, input.description, "Read the task with jobnimbus_get_task before changing it again.");
  }

  /** The canonical active task type name from account settings; unknown or unreadable → no write. */
  private async checkTaskType(wanted: string): Promise<string> {
    let settings: unknown;
    try { settings = await this.readSettings(); } catch {
      throw new JobNimbusApiError("Task types could not be read from JobNimbus account settings, so record_type_name was not checked. No write was sent; retry.");
    }
    return canonicalTaskType(settings, wanted);
  }

  /** Each owner must be a user in the account directory, active unless already an owner. */
  private async checkTaskOwners(ids: string[], existing: Set<string>): Promise<void> {
    validateOwnerList(ids);
    const { users } = parseUserDirectory(await this.request("GET", "account/users"));
    const byId = new Map(users.map((user) => [user.id, user]));
    for (const id of ids) {
      const user = byId.get(id);
      if (!user) throw new JobNimbusApiError(`owner_ids: ${id} is not a JobNimbus account user; use jobnimbus_get_users (contact IDs are not user IDs). No write was sent.`);
      if (!user.is_active && !existing.has(id)) throw new JobNimbusApiError(`owner_ids: ${id} is an inactive JobNimbus user; choose an active user with jobnimbus_get_users. No write was sent.`);
    }
  }

  private async taskWriteResult(saved: unknown, ownerIds: string[] | undefined, description: string | undefined, doNotRepeat: string): Promise<TaskWriteResult> {
    const warnings: string[] = [];
    const row = isPlainRecord(saved) ? saved : {};
    if (ownerIds !== undefined) {
      const echoed = new Set((Array.isArray(row.owners) ? row.owners : [])
        .map((owner) => (isPlainRecord(owner) ? owner.id : undefined))
        .filter((id): id is string => typeof id === "string"));
      const missing = ownerIds.filter((id) => !echoed.has(id));
      if (missing.length) warnings.push(`The task was saved, but JobNimbus did not confirm the owner(s) ${missing.join(", ")}; check the owners in JobNimbus. ${doNotRepeat}`);
      const extra = [...echoed].filter((id) => !ownerIds.includes(id));
      if (extra.length) warnings.push(`JobNimbus also lists owner(s) ${extra.join(", ")} on the task; check whether that is intended.`);
    }
    if (description !== undefined && row.description !== description) {
      warnings.push(`The task was saved, but JobNimbus did not confirm the description; check it in JobNimbus. ${doNotRepeat}`);
    }
    return { ...(await this.withOwnerNames(sanitizeTaskDetail(saved))), warnings };
  }

  /** The only task create: one POST /api1/tasks with the validated body. */
  protected async postTask(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "tasks", body);
  }

  /** The only non-destructive task update: one PUT /api1/tasks/<jnid> with the validated body. */
  protected async putTask(jnid: string, body: Record<string, unknown>): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `tasks/${encodeURIComponent(jnid)}`, body);
  }

  /** Soft-deactivates a task (`is_active: false`). Separate from non-destructive updates. */
  async deactivateTask(jnid: string): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `tasks/${encodeURIComponent(jnid)}`, {
      is_active: false,
    });
  }

  /**
   * Create a JobNimbus note attached to a primary contact or job.
   * Shape follows public API conventions (`note` + `primary.id`).
   *
   * Optional `ownerIds` is sent as activity `owners`, but JobNimbus currently
   * forces the API-key user on create and does not persist owners from PUT.
   * Durable @mention-style tagging uses plain note text `@FirstLast`
   * (e.g. `@JaneDoe`), as in notes written in the JobNimbus screen.
   */
  async createNote(input: CreateNoteInput): Promise<unknown> {
    assertJnid(input.primaryId);
    // JobNimbus exposes notes as activities (POST /api1/activities). /notes 404s.
    const body: Record<string, unknown> = {
      note: input.note,
      record_type_name: "Note",
      primary: { id: input.primaryId },
    };
    if (input.ownerIds !== undefined) {
      if (input.ownerIds.length === 0) {
        throw new JobNimbusApiError(
          "ownerIds must include at least one JobNimbus user id when provided.",
        );
      }
      body.owners = input.ownerIds.map((id) => {
        assertJnid(id);
        return { id };
      });
    }
    return this.request("POST", "activities", body);
  }

  async updateNote(input: UpdateNoteInput): Promise<unknown> {
    assertJnid(input.jnid);
    const path = `activities/${encodeURIComponent(input.jnid)}`;
    const before = await this.request("GET", path);
    const isNote = (value: unknown): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && !Array.isArray(value) &&
      (value as Record<string, unknown>).jnid === input.jnid &&
      (value as Record<string, unknown>).record_type_name === "Note" &&
      (value as Record<string, unknown>).is_active === true &&
      typeof (value as Record<string, unknown>).note === "string";
    if (!isNote(before)) throw new JobNimbusApiError("Note update blocked: the exact active Note record could not be verified. No write was sent.");
    // A true flag is required, rather than interpreting a missing flag as permission.
    if (before.is_editable !== true) throw new JobNimbusApiError("Note update blocked: JobNimbus did not confirm is_editable=true. No write was sent.");
    if (before.note === input.note) return before;
    assertLongNoteEnding(before.note as string, input.note, input.currentEnding);
    await this.putNote(input.jnid, input.note);
    let after: unknown;
    try { after = await this.request("GET", path); }
    catch { throw new JobNimbusApiError("Note update was sent, but read-back verification failed.", undefined, undefined, true); }
    if (!isNote(after) || after.note !== input.note) {
      throw new JobNimbusApiError("Note update was sent, but the exact saved text could not be verified.", undefined, undefined, true);
    }
    return after;
  }

  /** The only note write: one PUT /api1/activities/<jnid> with the new text. */
  protected async putNote(jnid: string, note: string): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `activities/${encodeURIComponent(jnid)}`, { note });
  }

  /**
   * Reads the job, finds its workflow in account settings and checks the
   * status there (loose match). Sends the canonical status name in one PUT
   * (audited on the remote server). Unknown status → error listing the
   * workflow's statuses, nothing sent. Same status → no write.
   */
  async updateJobStatus(input: UpdateJobStatusInput): Promise<JobStatusUpdateResult> {
    assertJnid(input.jnid);
    const job = await this.request("GET", `jobs/${encodeURIComponent(input.jnid)}?${new URLSearchParams({ fields: "jnid,record_type,record_type_name,status_name,is_active" })}`);
    if (!isPlainRecord(job) || job.jnid !== input.jnid) {
      throw new JobNimbusApiError("Job status update blocked: the exact job could not be read. No write was sent.");
    }
    if (job.is_active === false) {
      throw new JobNimbusApiError("Job status update blocked: the job is inactive (deleted) in JobNimbus. No write was sent.");
    }
    let settings: unknown;
    try { settings = await this.readSettings(); } catch {
      throw new JobNimbusApiError("Job status update blocked: JobNimbus account settings could not be read, so the status was not checked. No write was sent; retry.");
    }
    const workflows = workflowsOf(settings, "job");
    const workflow = (typeof job.record_type === "number" ? workflows.find((w) => w.id === job.record_type) : undefined)
      ?? (typeof job.record_type_name === "string" ? workflows.find((w) => key(w.name) === key(job.record_type_name as string)) : undefined);
    if (!workflow) {
      throw new JobNimbusApiError("Job status update blocked: the job's workflow was not found in JobNimbus account settings. No write was sent.");
    }
    const active = workflow.statuses.filter((s) => s.is_active);
    const target = active.find((s) => key(s.name) === key(input.statusName));
    if (!target) {
      throw new JobNimbusApiError(`status_name "${input.statusName}" is not an active status of this job's "${workflow.name}" workflow. Its statuses in order: ${active.map((s) => s.name).join(", ") || "none found"}. No write was sent; retry with one of them.`);
    }
    const previous = typeof job.status_name === "string" ? job.status_name.slice(0, 128) : null;
    if (previous !== null && key(previous) === key(target.name)) {
      return { status: "unchanged", workflow: workflow.name, previous_status: previous, new_status: target.name, job: sanitizeJob(job), warnings: [`The job is already in "${previous}". No write was sent.`] };
    }
    const saved = await this.putJobStatus(input.jnid, target.name);
    const warnings: string[] = [];
    if (!isPlainRecord(saved) || saved.status_name !== target.name) {
      warnings.push(`The update was sent, but JobNimbus did not confirm the status "${target.name}" in its response; read the job with jobnimbus_get_job before changing it again.`);
    }
    return { status: "updated", workflow: workflow.name, previous_status: previous, new_status: target.name, job: sanitizeJob(saved), warnings };
  }

  /** The only job status write: one PUT /api1/jobs/<jnid> with the canonical status name. */
  protected async putJobStatus(jnid: string, statusName: string): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `jobs/${encodeURIComponent(jnid)}`, { status_name: statusName });
  }

  /**
   * Two-step change of a job's name, sales rep, lead source, description or
   * custom fields, or (first_name, last_name, company) a contact rename. Without
   * confirm only reads and returns the draft with its draft_id. With
   * confirm=true and a reserved draft_id matching a fresh read, sends one
   * PUT with only the changed fields (audited on the remote server), then
   * reads the record back to check each one. Never retries the write.
   */
  async updateJob(input: UpdateJobInput) {
    const parsed = parseUpdateJob(input);
    if (contactFieldsOf(parsed).length > 0) return this.renameContact(parsed);
    // A cached definition may have been hidden or reassigned since the preview.
    const prepared = await prepareJobUpdate(parsed, this.plainRead, () => this.readSettings(parsed.custom_fields !== undefined), this.config.maxPageSize);
    const draft = {
      job: prepared.job,
      changes: prepared.changes,
      ...(prepared.owners_before ? { owners_before: prepared.owners_before, owners_after: prepared.owners_after } : {}),
      warnings: prepared.warnings,
    };
    if (prepared.changes.length === 0) {
      return { status: "unchanged", ...draft, draft_id: draftHash(prepared.draftParts), next_step: "Nothing to change: every requested field already has that value. This call sent no write." };
    }
    const approval = await confirmation(this.confirmations, "update_job", prepared.draftParts, parsed);
    if (!parsed.confirm) {
      return { status: "draft_not_sent", ...draft, draft_id: approval.id, next_step: "Show the job and each change (from and to) to the user. Call again with the same fields, confirm=true and this draft_id only after they approve it." };
    }
    if (approval.changed) {
      return { status: "blocked_changed_since_draft", ...draft, draft_id: approval.id, next_step: NO_WRITE_THIS_CALL + "The job changed since the approved draft, or the fields differ from it. Show this new draft to the user and confirm again with its draft_id only after they approve it." };
    }
    await approval.reserve();
    await this.putJob(parsed.jnid, prepared.body);
    let saved: unknown;
    try { saved = await this.request("GET", jobUpdatePath(parsed.jnid, prepared.full_read)); } catch { saved = undefined; }
    const warnings = [...prepared.warnings];
    if (saved === undefined) {
      warnings.push("The update was sent, but the job could not be read back to check it. Read it with jobnimbus_get_job_context before changing it again; do not repeat the update.");
      return { status: "updated", verified: false, job: prepared.job, changes: prepared.changes, warnings };
    }
    const missing = unconfirmedFields(prepared.body, saved, prepared.custom);
    for (const field of missing) {
      warnings.push(`The update was sent, but the saved job does not show the new ${field.replace("_", " ")}. Check it in JobNimbus; do not repeat the update.`);
    }
    return { status: "updated", verified: missing.length === 0, job: prepared.job, changes: prepared.changes, ...(prepared.owners_after ? { owners_after: prepared.owners_after } : {}), warnings };
  }

  /** The only job field write: one PUT /api1/jobs/<jnid> with only the changed fields. */
  protected async putJob(jnid: string, body: Record<string, unknown>): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `jobs/${encodeURIComponent(jnid)}`, body);
  }

  /** The contact rename of updateJob: same draft, confirm and read-back steps, on the contact. */
  private async renameContact(parsed: ParsedUpdateJob) {
    const prepared = await prepareContactRename(parsed, this.plainRead, this.config.maxPageSize);
    const draft = { contact: prepared.contact, changes: prepared.changes, warnings: prepared.warnings };
    if (prepared.changes.length === 0) {
      return { status: "unchanged", ...draft, draft_id: draftHash(prepared.draftParts), next_step: "Nothing to change: every requested field already has that value. This call sent no write." };
    }
    const approval = await confirmation(this.confirmations, "update_contact", prepared.draftParts, parsed);
    if (!parsed.confirm) {
      return { status: "draft_not_sent", ...draft, draft_id: approval.id, next_step: "Show the contact and each change (from and to) to the user, with the warnings. Call again with the same fields, confirm=true and this draft_id only after they approve it." };
    }
    if (approval.changed) {
      return { status: "blocked_changed_since_draft", ...draft, draft_id: approval.id, next_step: NO_WRITE_THIS_CALL + "The contact changed since the approved draft, or the fields differ from it. Show this new draft to the user and confirm again with its draft_id only after they approve it." };
    }
    await approval.reserve();
    await this.putContact(parsed.jnid, prepared.body);
    let saved: unknown;
    try { saved = await this.request("GET", contactRenamePath(parsed.jnid)); } catch { saved = undefined; }
    const warnings = [...prepared.warnings];
    if (saved === undefined) {
      warnings.push("The rename was sent, but the contact could not be read back to check it. Read it with jobnimbus_get_contact before changing it again; do not repeat the rename.");
      return { status: "updated", verified: false, contact: prepared.contact, changes: prepared.changes, warnings };
    }
    const missing = unconfirmedContactFields(prepared.body, saved);
    for (const field of missing) {
      warnings.push(`The rename was sent, but the saved contact does not show the new ${field.replace("_", " ")}. Check it in JobNimbus; do not repeat the rename.`);
    }
    return { status: "updated", verified: missing.length === 0, contact: prepared.contact, changes: prepared.changes, warnings };
  }

  /** The only contact update: one PUT /api1/contacts/<jnid> with only the changed name fields (and display_name). */
  protected async putContact(jnid: string, body: Record<string, unknown>): Promise<unknown> {
    assertJnid(jnid);
    return this.request("PUT", `contacts/${encodeURIComponent(jnid)}`, body);
  }

  /**
   * Two-step work order creation on a job (type and status from the business
   * profile, dated today). Without confirm only reads and returns the draft, or
   * a question for the user (a work order already dated today, no signed
   * estimate for a project manager work order). With confirm=true, the same fields and a
   * reserved draft_id matching a fresh read, sends one POST (audited on the remote
   * server) and reads the new work order back. Never retries the write.
   */
  async createWorkOrder(input: CreateWorkOrderInput, now: () => number = Date.now) {
    const parsed = parseCreateWorkOrder(input);
    const prepared = await prepareWorkOrder(parsed, this.financeRead, () => this.readSettings(), this.config.maxPageSize, now());
    const summary = {
      job: prepared.job,
      work_order: prepared.work_order,
      lines: prepared.lines,
      total: prepared.total,
    };
    const draft = {
      ...summary,
      note: prepared.note,
      same_day_work_orders: prepared.same_day_work_orders,
      ...(prepared.signed_estimates !== null ? { signed_estimates: prepared.signed_estimates } : {}),
      acknowledged: parsed.acknowledge ?? [],
      warnings: prepared.warnings,
    };
    if (prepared.questions.length) {
      return {
        status: "needs_user_answer",
        questions: prepared.questions,
        draft,
        next_step: "This call sent no write and issued no draft_id. Check JobNimbus for a previous attempt. Ask the user each question. Only if they say to go ahead, call again with the same fields and acknowledge set to the code of each question they answered, then show the new draft.",
      };
    }
    const approval = await confirmation(this.confirmations, "create_work_order", prepared.draftParts, parsed);
    if (!parsed.confirm) {
      return { status: "draft_not_sent", ...draft, draft_id: approval.id, next_step: "Show the user the job, every line (catalog or free), the total and the full note. Call again with the same fields, confirm=true and this draft_id only after they approve it." };
    }
    if (approval.changed) {
      return { status: "blocked_changed_since_draft", ...draft, draft_id: approval.id, next_step: NO_WRITE_THIS_CALL + "The job, its work orders, the catalog or the fields changed since the approved draft (a new day also changes it). Show this new draft to the user and confirm again with its draft_id only after they approve it." };
    }

    await approval.reserve();
    let created: unknown;
    try {
      created = await this.postWorkOrder(prepared.body);
    } catch (error) {
      if (error instanceof JobNimbusApiError && error.writeOutcomeUnknown) {
        throw new JobNimbusApiError(`The work order create could not be confirmed${error.status ? ` (HTTP ${error.status})` : ""}: it may or may not exist. Look for a new work order on the job (jobnimbus_list_finance_records with kind=work_orders and this job_id) before trying again.`, undefined, error.diagnostic, true);
      }
      if (error instanceof JobNimbusApiError && error.writeRejected && error.status !== 401 && error.status !== 403) {
        throw new JobNimbusApiError(`JobNimbus rejected the work order with HTTP ${error.status}, so no work order was created. Correct the request before trying again.`, undefined, error.diagnostic);
      }
      throw error;
    }

    const warnings = [...prepared.warnings];
    const createdRow = created !== null && typeof created === "object" && !Array.isArray(created) ? created as Record<string, unknown> : {};
    const jnid = createdId(createdRow);
    const createdNumber = typeof createdRow.number === "string" || typeof createdRow.number === "number" ? String(createdRow.number).slice(0, 32) : null;
    if (!jnid) {
      warnings.push("JobNimbus accepted the work order but did not return its ID, so it was not read back. Look for it on the job in JobNimbus; do not create it again.");
      return { status: "created", verified: false, jnid: null, number: createdNumber, ...summary, warnings };
    }
    let saved: unknown;
    try { saved = await this.financeRead(`v2/workorders/${encodeURIComponent(jnid)}`); } catch { saved = undefined; }
    if (saved === null || typeof saved !== "object" || Array.isArray(saved)) {
      warnings.push("The work order was created, but it could not be read back to check it. Open it on the job in JobNimbus; do not create it again.");
      return { status: "created", verified: false, jnid, number: createdNumber, ...summary, warnings };
    }
    const row = saved as Record<string, unknown>;
    const missing = unconfirmedWorkOrderFields(prepared.body, row);
    for (const field of missing) {
      warnings.push(`The work order was created, but the saved work order does not show the expected ${field}. Check it in JobNimbus; do not create it again.`);
    }
    const filled = (value: unknown) => (typeof value === "string" && value.trim() !== "") || (typeof value === "number" && value !== 0);
    if (!filled(row.template_id)) {
      warnings.push("The saved work order has no template_id (the account's recent work orders have one), so its PDF may not use the account's template. Check the PDF in JobNimbus.");
    }
    const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    const number = typeof row.number === "string" || typeof row.number === "number" ? String(row.number).slice(0, 32) : createdNumber;
    return {
      status: "created",
      verified: missing.length === 0,
      jnid,
      number,
      ...summary,
      pdf_attached: filled(row.attachment_id),
      saved_totals: { total_line_item_price: amount(row.total_line_item_price), total_line_item_cost: amount(row.total_line_item_cost) },
      warnings,
      next_step: "Tell the user the work order number, and that it is on the job's page in JobNimbus (job.link). Never create it again because of a warning; check it in JobNimbus instead.",
    };
  }

  /** The only work order write: one POST /v2/workorders with the prepared body. */
  protected async postWorkOrder(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", "v2/workorders", body);
  }

  private async getResource(
    resource: ResourceName,
    jnid: string,
  ): Promise<unknown> {
    assertJnid(jnid);
    return this.request("GET", `${resource}/${encodeURIComponent(jnid)}`);
  }

  /**
   * One JobNimbus request. Writes (POST/PUT) are sent exactly once: a failure
   * is never retried. A definite HTTP 4xx rejection (not 408 or 429) is
   * writeRejected; every other write failure keeps writeOutcomeUnknown.
   * A GET gets at most one retry, after a short pause, on a network failure,
   * a timeout, HTTP 429 or HTTP 5xx, and only while the read's overall budget
   * (twice the configured timeout, pause included) leaves time for it.
   */
  private async request(
    method: HttpMethod,
    relativePath: string,
    body?: Record<string, unknown>,
    maxResponseBytes: number = this.config.maxResponseBytes,
  ): Promise<unknown> {
    const url = new URL(`${this.config.jobNimbusBaseUrl}/${relativePath}`);
    if (method !== "GET") return this.attempt(method, url, body, maxResponseBytes, this.config.requestTimeoutMs);

    const timeoutMs = this.config.requestTimeoutMs;
    const deadline = this.retry.now() + timeoutMs * GET_BUDGET_TIMEOUTS;
    try {
      return await this.attempt(method, url, body, maxResponseBytes, timeoutMs);
    } catch (error) {
      if (!isRetryableRead(error)) throw error;
      const remaining = deadline - this.retry.now() - this.retry.pauseMs;
      if (remaining < GET_RETRY_MIN_WINDOW_MS) throw error;
      await this.retry.sleep(this.retry.pauseMs);
      return this.attempt(method, url, body, maxResponseBytes, Math.min(timeoutMs, remaining));
    }
  }

  private async attempt(
    method: HttpMethod,
    url: URL,
    body: Record<string, unknown> | undefined,
    maxResponseBytes: number,
    timeoutMs: number,
  ): Promise<unknown> {
    const abortController = new AbortController();
    const timeout = setTimeout(
      () => abortController.abort(),
      timeoutMs,
    );
    (timeout as { unref?: () => void }).unref?.();
    let rejection: JobNimbusApiError | undefined;

    try {
      let response: Response;
      try {
        countUpstreamRequest();
        response = await this.fetchImplementation(url, {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.config.jobNimbusApiKey}`,
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "manual",
          signal: abortController.signal,
        });
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        throw new UnreachableError();
      }

      // The documented /api1 contract requires HTTP 200 for reads and writes.
      if (response.status !== 200) {
        let diagnostic: string | undefined;
        try {
          const body = await readBodyWithLimit(response, Math.min(this.config.maxResponseBytes, 16_384), abortController.signal);
          diagnostic = providerDiagnostic(body, this.config.jobNimbusApiKey);
        } catch {
          // Keep the HTTP status even when an error body is oversized or unreadable.
        }
        if (method !== "GET" && isWriteRejection(response.status)) {
          rejection = new JobNimbusApiError(`JobNimbus returned HTTP ${response.status}.`, response.status, diagnostic, false, true);
          throw rejection;
        }
        throw new JobNimbusApiError(
          `JobNimbus returned HTTP ${response.status}.`, response.status, diagnostic,
          method !== "GET",
        );
      }

      const responseBody = await readBodyWithLimit(
        response,
        maxResponseBytes,
        abortController.signal,
      );

      if (responseBody.trim() === "") {
        return {};
      }
      try {
        return JSON.parse(responseBody) as unknown;
      } catch {
        throw new JobNimbusApiError("JobNimbus returned invalid JSON.");
      }
    } catch (error) {
      if (method !== "GET" && error !== rejection && !(error instanceof JobNimbusApiError && error.writeOutcomeUnknown)) {
        throw new JobNimbusApiError("JobNimbus write could not be confirmed.", error instanceof JobNimbusApiError ? error.status : undefined, error instanceof JobNimbusApiError ? error.diagnostic : undefined, true);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}

/** Adds custom_fields (and a warning when they are unknown) without touching the other keys. */
function withCustomFields(record: Record<string, unknown>, custom: CustomFieldsOrUnknown): Record<string, unknown> {
  if (custom.custom_fields === null) {
    const earlier = Array.isArray(record.warnings) ? record.warnings : [];
    return { ...record, custom_fields: null, warnings: [...earlier, (custom as { warning: string }).warning] };
  }
  return { ...record, ...custom };
}
