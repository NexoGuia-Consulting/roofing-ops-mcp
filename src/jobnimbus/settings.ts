import { JobNimbusApiError } from "./errors.js";

/**
 * One place for GET /account/settings: a short-lived cache shared by every
 * client of the same JobNimbus account in this isolate, and the helpers that
 * read workflows, statuses and task types out of it.
 *
 * Only a successfully read and shape-checked payload is cached; failures are
 * never cached. The cached object is shared, so callers must treat it as
 * read-only.
 */

type Row = Record<string, unknown>;
/** How long a fetched /account/settings payload is reused before reading it again. */
export const SETTINGS_TTL_MS = 5 * 60_000;
export const SETTINGS_PATH = "account/settings";

const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

/** Loose name match: case, spaces and punctuation ignored ("3rd Visit. Complete" = "3rd visit complete"). */
export const key = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

export class SettingsCache {
  private cached?: { at: number; value: unknown };
  private loading?: Promise<unknown>;

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = SETTINGS_TTL_MS) {}

  /**
   * Returns the cached settings, or calls `load` once and caches its result
   * when it has workflows. Concurrent calls share one load already in flight;
   * a failed or invalid load is not cached, so the next call reads again.
   */
  async get(load: () => Promise<unknown>): Promise<unknown> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.value;
    if (!this.loading) {
      const loading = load().then((value) => {
        if (!isRow(value) || !Array.isArray(value.workflows)) {
          throw new JobNimbusApiError("JobNimbus returned invalid account settings (no workflows).");
        }
        this.cached = { at: this.now(), value };
        return value;
      }).finally(() => {
        // Cleared before any caller resumes; a failure leaves nothing cached.
        if (this.loading === loading) this.loading = undefined;
      });
      this.loading = loading;
    }
    return this.loading;
  }
}

const shared = new Map<string, SettingsCache>();
/** One settings cache per JobNimbus account (keyed by base URL + API key, kept only in memory). */
export function sharedSettingsCache(cacheKey: string): SettingsCache {
  let cache = shared.get(cacheKey);
  if (!cache) { cache = new SettingsCache(); shared.set(cacheKey, cache); }
  return cache;
}

/** Drops every shared settings cache (tests only). */
export function clearSharedSettingsCaches(): void {
  shared.clear();
}

// ---- Workflows and statuses -------------------------------------------------

export type Status = { id: number | null; name: string; order: number; is_active: boolean };
export type Workflow = { id: number | null; name: string; is_active: boolean; statuses: Status[] };

/** Workflows of one object type with their statuses in workflow order (inactive ones included, flagged). */
export function workflowsOf(settings: unknown, objectType: "job" | "contact" | "workorder"): Workflow[] {
  const list = isRow(settings) && Array.isArray(settings.workflows) ? settings.workflows : null;
  if (!list) throw new JobNimbusApiError("JobNimbus returned invalid account settings (no workflows).");
  const result: Workflow[] = [];
  for (const workflow of list) {
    if (!isRow(workflow) || workflow.object_type !== objectType || typeof workflow.name !== "string") continue;
    const statuses: Status[] = [];
    for (const status of Array.isArray(workflow.status) ? workflow.status : []) {
      if (!isRow(status) || typeof status.name !== "string") continue;
      statuses.push({
        id: typeof status.id === "number" ? status.id : null,
        name: status.name,
        order: typeof status.order === "number" ? status.order : statuses.length + 1,
        is_active: status.is_active !== false,
      });
    }
    statuses.sort((a, b) => a.order - b.order);
    result.push({ id: typeof workflow.id === "number" ? workflow.id : null, name: workflow.name, is_active: workflow.is_active !== false, statuses });
  }
  return result;
}

export function findStatus(workflow: Workflow, wanted: string, field: string): number {
  const index = workflow.statuses.findIndex((s) => key(s.name) === key(wanted));
  if (index < 0) {
    throw new JobNimbusApiError(`${field} "${wanted}" is not a status of the "${workflow.name}" workflow. Its statuses in order: ${workflow.statuses.map((s) => s.name).join(", ")}.`);
  }
  return index;
}

export interface ContactWorkflow { name: string; statuses: string[] }

/** Active contact workflows and their active statuses. */
export function contactWorkflows(settings: unknown): ContactWorkflow[] {
  if (!isRow(settings) || !Array.isArray(settings.workflows)) throw new JobNimbusApiError("JobNimbus returned invalid account settings.");
  return settings.workflows
    .filter((w): w is Row => isRow(w) && w.object_type === "contact" && w.is_active !== false && typeof w.name === "string")
    .map((w) => ({
      name: (w.name as string).slice(0, 128),
      statuses: (Array.isArray(w.status) ? w.status : [])
        .filter((s): s is Row => isRow(s) && s.is_active !== false && typeof s.name === "string")
        .map((s) => (s.name as string).slice(0, 128)),
    }));
}

/** Names in order, keeping the first spelling of each loose-match key. */
function uniqueByKey(names: string[]): string[] {
  const seen = new Map<string, string>();
  for (const name of names) if (!seen.has(key(name))) seen.set(key(name), name);
  return [...seen.values()];
}

export type StatusMatch = { input: string; names: string[]; workflows: string[] };

/**
 * Matches each wanted job status (loosely) against the job workflows, or only
 * against `workflowName` when given. Throws an error listing the valid names
 * when a status or the workflow is unknown.
 */
export function matchJobStatuses(settings: unknown, wanted: string[], workflowName?: string): { workflow: Workflow | null; matches: StatusMatch[] } {
  const all = workflowsOf(settings, "job");
  let pool = all;
  let workflow: Workflow | null = null;
  if (workflowName !== undefined) {
    workflow = all.find((w) => key(w.name) === key(workflowName)) ?? null;
    if (!workflow) throw new JobNimbusApiError(`"${workflowName}" is not a job workflow. Job workflows: ${all.map((w) => w.name).join(", ") || "none found"}.`);
    pool = [workflow];
  }
  const matches = wanted.map((input) => {
    const names = new Set<string>();
    const workflows: string[] = [];
    for (const w of pool) {
      const found = w.statuses.filter((s) => key(s.name) === key(input));
      if (found.length) workflows.push(w.name);
      for (const s of found) names.add(s.name);
    }
    return { input, names: [...names], workflows };
  });
  const unknown = matches.filter((m) => m.names.length === 0).map((m) => m.input);
  if (unknown.length) {
    const where = workflow ? `the "${workflow.name}" workflow` : "any job workflow";
    const valid = workflow
      ? workflow.statuses.map((s) => s.name)
      : uniqueByKey(pool.flatMap((w) => w.statuses.map((s) => s.name)));
    throw new JobNimbusApiError(`Status ${unknown.map((s) => `"${s}"`).join(", ")} is not in ${where}. Valid statuses: ${valid.join(", ") || "none found"}. Nothing was searched; retry with exact names.`);
  }
  return { workflow, matches };
}

// ---- Task types -------------------------------------------------------------

export type TaskType = { id: number | null; name: string; is_active: boolean };

/** Task types from `taskTypes` in account settings. */
export function taskTypesOf(settings: unknown): TaskType[] {
  const list = isRow(settings) && Array.isArray(settings.taskTypes) ? settings.taskTypes : null;
  if (!list) throw new JobNimbusApiError("JobNimbus account settings did not include task types.");
  return list
    .filter((t): t is Row => isRow(t) && typeof t.TypeName === "string" && t.TypeName.trim() !== "")
    .map((t) => ({
      id: typeof t.TaskTypeId === "number" ? t.TaskTypeId : null,
      name: (t.TypeName as string).slice(0, 128),
      is_active: t.IsActive !== false,
    }));
}

/**
 * Canonical active task type name for `wanted` (loose match). Throws, listing
 * the active type names, when the name is unknown or inactive.
 */
export function canonicalTaskType(settings: unknown, wanted: string): string {
  const types = taskTypesOf(settings);
  const active = types.filter((t) => t.is_active);
  const valid = active.map((t) => t.name).join(", ") || "none found";
  const found = active.find((t) => key(t.name) === key(wanted));
  if (found) return found.name;
  if (types.some((t) => key(t.name) === key(wanted))) {
    throw new JobNimbusApiError(`record_type_name "${wanted}" is an inactive task type. Active task types: ${valid}. No write was sent; retry with one of them.`);
  }
  throw new JobNimbusApiError(`record_type_name "${wanted}" is not a task type of this JobNimbus account. Active task types: ${valid}. No write was sent; retry with one of them.`);
}
