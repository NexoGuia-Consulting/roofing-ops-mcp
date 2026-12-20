/** Environment-like map; process.env satisfies it. */
export type EnvironmentVariables = Readonly<Record<string, string | undefined>>;

/** process.env when running under Node; empty elsewhere (e.g. Workers without it). */
export function processEnvironment(): EnvironmentVariables {
  return (globalThis as { process?: { env?: EnvironmentVariables } }).process?.env ?? {};
}

export type PermissionProfile = "readonly" | "ops" | "admin";

export const PERMISSION_PROFILES = [
  "readonly",
  "ops",
  "admin",
] as const satisfies readonly PermissionProfile[];

/** A tool name of this server inside free text (global: use it with String.prototype.match). */
export const TOOL_NAME_IN_TEXT = /\b(?:jobnimbus|ops|podium)_[a-z0-9_]+/g;

/** GET tools. Default / safest profile. */
export const READONLY_TOOLS = [
  "ops_connection_info",
  "ops_reference",
  "jobnimbus_get_contact",
  "jobnimbus_get_job",
  "jobnimbus_search_jobs",
  "jobnimbus_get_job_context",
  "jobnimbus_list_job_notes",
  "jobnimbus_get_users",
  "jobnimbus_list_job_files",
  "jobnimbus_get_job_file",
  "jobnimbus_jobs_by_status",
  "jobnimbus_find_contacts",
  "jobnimbus_get_task",
  "jobnimbus_find_tasks",
  "ops_recent_activity",
  "jobnimbus_schedule",
] as const;

/**
 * Operational writes (tasks, notes, job status and fields, new contacts, jobs and work orders).
 * Registered only when profile is `ops` or `admin`.
 */
export const OPS_WRITE_TOOLS = [
  "jobnimbus_create_task",
  "jobnimbus_update_task",
  "jobnimbus_deactivate_task",
  "jobnimbus_create_note",
  "jobnimbus_update_note",
  "jobnimbus_update_job_status",
  "jobnimbus_create_contact",
  "jobnimbus_create_job",
  "jobnimbus_update_job",
  "jobnimbus_create_work_order",
] as const;

/**
 * Read-only finance tools (estimates, invoices, payments, budgets incl.
 * commissions, products, material and work orders). Amounts and commissions
 * are sensitive, so they are registered only for `ops` / `admin`, never for
 * the default `readonly` profile.
 */
export const FINANCE_READ_TOOLS = [
  "jobnimbus_get_job_financials",
  "jobnimbus_list_finance_records",
  "jobnimbus_get_finance_record",
  "jobnimbus_list_products",
  "jobnimbus_signed_contracts_report",
  "jobnimbus_estimate_followups",
  "jobnimbus_invoices_report",
  "jobnimbus_sales_report",
] as const;

/**
 * Podium reads (customer conversations, contacts, phone calls). Confidential, so
 * `ops` / `admin` only. Registered only when the server has a Podium account:
 * on the remote server once the Podium app is configured (PODIUM_CLIENT_ID /
 * PODIUM_CLIENT_SECRET / PODIUM_TOKEN_KEY), and in demo mode, which has a fictional one.
 */
export const PODIUM_READ_TOOLS = [
  "podium_list_locations",
  "podium_list_users",
  "podium_get_contact",
  "podium_list_contacts",
  "podium_list_conversations",
  "podium_get_conversation",
  "podium_unanswered_conversations",
  "podium_list_calls",
  "podium_get_call",
  "ops_customer_360",
] as const;

/**
 * Podium writes (messages, notes, contacts, appointments). Audited; `ops` / `admin` only.
 * podium_preview_message only saves a draft on this server (readOnlyHint), but it belongs to the send:
 * a connection that cannot send has no use for it. Nor for podium_message_draft_status, which only reads the state of such a draft.
 */
export const PODIUM_WRITE_TOOLS = [
  "podium_send_message",
  "podium_preview_message",
  "podium_send_approved_message",
  "podium_cancel_message_draft",
  "podium_message_draft_status",
  "podium_create_conversation_note",
  "podium_create_contact",
  "podium_update_contact",
  "podium_create_appointment",
] as const;

/**
 * Tools only the message card calls (`_meta.ui.visibility: ["app"]`): its buttons, and its question of where the draft stands. Apps keep them
 * out of the model's tool list, so ops_connection_info does not name them to the model either.
 */
export const APP_ONLY_TOOLS: readonly string[] = ["podium_send_approved_message", "podium_cancel_message_draft", "podium_message_draft_status"];

export type KnownToolName =
  | (typeof READONLY_TOOLS)[number]
  | (typeof OPS_WRITE_TOOLS)[number]
  | (typeof FINANCE_READ_TOOLS)[number]
  | (typeof PODIUM_READ_TOOLS)[number]
  | (typeof PODIUM_WRITE_TOOLS)[number];

/**
 * Per-person limits, per minute. The remote Worker enforces them with one Workers Rate
 * Limiting binding per bucket, whose `simple.limit` in wrangler.jsonc must be the same number
 * (tests/workers/rate-limit.test.ts checks it). A brake on loops, not an exact quota: Cloudflare
 * counts them approximately and in each location apart.
 */
export const PERSON_LIMITS_PER_MINUTE = { read: 300, write: 20, text: 5 } as const;

export type LimitBucket = keyof typeof PERSON_LIMITS_PER_MINUTE;

/**
 * How a tool call is counted: in one bucket always, or, for a tool whose first call only returns a
 * draft, in `write` or `text` only when it has confirm=true (its draft calls are reads).
 */
export type LimitRule = LimitBucket | "write_on_confirm" | "text_on_confirm";

/**
 * The bucket of every tool. `write`: a call that
 * would write to JobNimbus or Podium; `text`: a Podium text or email send; `read`: everything else,
 * drafts, previews and the card's status and cancel included. Typed by KnownToolName, so a new tool
 * does not compile until it is placed here.
 */
export const TOOL_LIMIT_RULES: Readonly<Record<KnownToolName, LimitRule>> = {
  ops_connection_info: "read",
  ops_reference: "read",
  jobnimbus_get_contact: "read",
  jobnimbus_get_job: "read",
  jobnimbus_search_jobs: "read",
  jobnimbus_get_job_context: "read",
  jobnimbus_list_job_notes: "read",
  jobnimbus_get_users: "read",
  jobnimbus_list_job_files: "read",
  jobnimbus_get_job_file: "read",
  jobnimbus_jobs_by_status: "read",
  jobnimbus_find_contacts: "read",
  jobnimbus_get_task: "read",
  jobnimbus_find_tasks: "read",
  ops_recent_activity: "read",
  jobnimbus_schedule: "read",
  jobnimbus_create_task: "write",
  jobnimbus_update_task: "write",
  jobnimbus_deactivate_task: "write",
  jobnimbus_create_note: "write",
  jobnimbus_update_note: "write",
  jobnimbus_update_job_status: "write",
  jobnimbus_create_contact: "write_on_confirm",
  jobnimbus_create_job: "write_on_confirm",
  jobnimbus_update_job: "write_on_confirm",
  jobnimbus_create_work_order: "write_on_confirm",
  jobnimbus_get_job_financials: "read",
  jobnimbus_list_finance_records: "read",
  jobnimbus_get_finance_record: "read",
  jobnimbus_list_products: "read",
  jobnimbus_signed_contracts_report: "read",
  jobnimbus_estimate_followups: "read",
  jobnimbus_invoices_report: "read",
  jobnimbus_sales_report: "read",
  podium_list_locations: "read",
  podium_list_users: "read",
  podium_get_contact: "read",
  podium_list_contacts: "read",
  podium_list_conversations: "read",
  podium_get_conversation: "read",
  podium_unanswered_conversations: "read",
  podium_list_calls: "read",
  podium_get_call: "read",
  ops_customer_360: "read",
  podium_send_message: "text_on_confirm",
  podium_preview_message: "read",
  podium_send_approved_message: "text",
  podium_cancel_message_draft: "read",
  podium_message_draft_status: "read",
  podium_create_conversation_note: "write",
  podium_create_contact: "write_on_confirm",
  podium_update_contact: "write_on_confirm",
  // Offered only when PODIUM_SCOPES adds write_appointments (off by default); a Podium write all the same.
  podium_create_appointment: "write",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The bucket one call counts in, from its tool name and the arguments the SDK parsed. A name that is
 * not in the table counts as a read.
 */
export function limitBucket(tool: string, input: unknown): LimitBucket {
  const rule: LimitRule = Object.hasOwn(TOOL_LIMIT_RULES, tool) ? TOOL_LIMIT_RULES[tool as KnownToolName] : "read";
  if (rule === "write_on_confirm" || rule === "text_on_confirm") {
    if (!isRecord(input) || input.confirm !== true) return "read";
    return rule === "write_on_confirm" ? "write" : "text";
  }
  return rule;
}

const ALL_KNOWN_TOOLS: readonly KnownToolName[] = [
  ...READONLY_TOOLS,
  ...OPS_WRITE_TOOLS,
  ...FINANCE_READ_TOOLS,
  ...PODIUM_READ_TOOLS,
  ...PODIUM_WRITE_TOOLS,
];

const PROFILE_TOOL_SETS: Record<PermissionProfile, readonly KnownToolName[]> =
  {
    readonly: READONLY_TOOLS,
    // admin currently matches ops; reserved for future broader scopes.
    ops: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS],
    admin: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS],
  };

export interface PermissionResolution {
  profile: PermissionProfile;
  allowedTools: readonly KnownToolName[];
  allowlistOverride: boolean;
}

function parseProfile(raw: string | undefined, fallback: PermissionProfile): PermissionProfile {
  const value = (raw ?? fallback).trim().toLowerCase();
  if (value === "readonly" || value === "ops" || value === "admin") {
    return value;
  }
  throw new Error(
    `OPS_MCP_PROFILE must be one of: ${PERMISSION_PROFILES.join(", ")}`,
  );
}

function parseAllowlist(raw: string | undefined): KnownToolName[] | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }

  const requested = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (requested.length === 0) {
    throw new Error(
      "OPS_MCP_ALLOWED_TOOLS must list at least one tool name when set",
    );
  }

  const known = new Set<string>(ALL_KNOWN_TOOLS);
  const unknown = requested.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `OPS_MCP_ALLOWED_TOOLS contains unknown tool(s): ${unknown.join(", ")}`,
    );
  }
  return requested as KnownToolName[];
}

/**
 * Resolve the effective tool allowlist for this server process.
 *
 * - `OPS_MCP_PROFILE` selects a named profile; `defaultProfile` applies when it
 *   is not set (`readonly`, except in demo mode).
 * - `OPS_MCP_ALLOWED_TOOLS` (comma-separated) further restricts to an
 *   intersection with the profile set. It cannot expand beyond the profile.
 * - `admin` currently exposes the same tools as `ops` (future expansion).
 */
export function resolvePermissions(
  environment: EnvironmentVariables = processEnvironment(),
  defaultProfile: PermissionProfile = "readonly",
): PermissionResolution {
  const profile = parseProfile(environment.OPS_MCP_PROFILE, defaultProfile);
  const profileTools = PROFILE_TOOL_SETS[profile];
  const allowlist = parseAllowlist(environment.OPS_MCP_ALLOWED_TOOLS);

  if (!allowlist) {
    return {
      profile,
      allowedTools: profileTools,
      allowlistOverride: false,
    };
  }

  const profileSet = new Set<string>(profileTools);
  const allowedTools = allowlist.filter((name) => profileSet.has(name));
  if (allowedTools.length === 0) {
    throw new Error(
      "OPS_MCP_ALLOWED_TOOLS does not intersect the selected profile tool set",
    );
  }

  return {
    profile,
    allowedTools,
    allowlistOverride: true,
  };
}

export function isToolAllowed(
  permissions: PermissionResolution,
  toolName: string,
): boolean {
  return permissions.allowedTools.includes(toolName as KnownToolName);
}

export function profileSupportsWrites(profile: PermissionProfile): boolean {
  return profile === "ops" || profile === "admin";
}
