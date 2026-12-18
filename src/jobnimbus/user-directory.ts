import { JobNimbusApiError } from "./errors.js";

type Row = Record<string, unknown>;
type Read = (path: string) => Promise<unknown>;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_MAX = 512;
/** How long a fetched /account/users directory is reused before reading it again. */
export const USER_DIRECTORY_TTL_MS = 5 * 60_000;

export type DirectoryUser = { id: string; name: string | null; is_active: boolean };

function record(value: unknown): value is Row { return value !== null && typeof value === "object" && !Array.isArray(value); }
function optionalString(value: unknown) { return value === undefined || value === null || typeof value === "string"; }

/** Validates the /account/users payload. Only ID, display name and active flag are kept. */
export function parseUserDirectory(raw: unknown): { users: DirectoryUser[]; date_updated: unknown } {
  if (!record(raw) || !Array.isArray(raw.users) || !raw.users.every((row): row is Row => record(row) && typeof row.id === "string" && ID.test(row.id) && typeof row.is_active === "boolean" && optionalString(row.first_name) && optionalString(row.last_name))) {
    throw new JobNimbusApiError("JobNimbus returned an invalid users directory.");
  }
  const rows = raw.users as Row[];
  if (new Set(rows.map((u) => u.id)).size !== rows.length) throw new JobNimbusApiError("JobNimbus returned duplicate user IDs.");
  const users = rows.map((u) => ({
    id: u.id as string,
    name: [u.first_name, u.last_name].filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim()).join(" ") || null,
    is_active: u.is_active as boolean,
  }));
  return { users, date_updated: raw.date_updated };
}

/**
 * Caches the account user directory (active AND inactive users) so owner IDs
 * can be shown with names. Only the parsed ID/name/active data is cached, never
 * a request or promise, so one cache can be shared across Worker requests.
 * Failures are never cached and `lookup` returns null instead of throwing.
 */
export class UserDirectory {
  private cached?: { at: number; byId: Map<string, DirectoryUser> };

  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = USER_DIRECTORY_TTL_MS) {}

  async lookup(read: Read): Promise<Map<string, DirectoryUser> | null> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.byId;
    try {
      const { users } = parseUserDirectory(await read("account/users"));
      const byId = new Map(users.map((u) => [u.id, u]));
      this.cached = { at: this.now(), byId };
      return byId;
    } catch {
      return null;
    }
  }
}

const shared = new Map<string, UserDirectory>();
/** One directory cache per JobNimbus account (keyed by base URL + API key, kept only in memory). */
export function sharedUserDirectory(key: string): UserDirectory {
  let directory = shared.get(key);
  if (!directory) { directory = new UserDirectory(); shared.set(key, directory); }
  return directory;
}

function ownerId(owner: Row): string | null {
  const id = owner.id ?? owner.jnid;
  return typeof id === "string" && ID.test(id) ? id : null;
}

function collectOwnerLists(value: unknown, out: Row[][], depth = 0): void {
  if (depth > 6 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) collectOwnerLists(item, out, depth + 1); return; }
  for (const [key, child] of Object.entries(value)) {
    if (key === "owners" && Array.isArray(child)) out.push(child.filter(record));
    else collectOwnerLists(child, out, depth + 1);
  }
}

/**
 * Fills `name` (and adds `is_active`) on every `owners[]` entry whose name is
 * missing, using the cached account user directory. Inactive users are included,
 * because old tasks are often owned by former staff. Mutates and returns `value`.
 * Adds `owner_name_lookup: "unavailable"` at the top level when the directory
 * could not be read; owner IDs are still returned unchanged in that case.
 */
export async function withOwnerNames<T>(value: T, directory: UserDirectory, read: Read): Promise<T> {
  const lists: Row[][] = [];
  collectOwnerLists(value, lists);
  const missing = lists.flat().filter((owner) => ownerId(owner) !== null && (typeof owner.name !== "string" || owner.name.trim() === ""));
  if (missing.length === 0) return value;
  const byId = await directory.lookup(read);
  if (!byId) {
    if (record(value)) (value as Row).owner_name_lookup = "unavailable";
    return value;
  }
  for (const owner of missing) {
    const user = byId.get(ownerId(owner)!);
    if (!user) { owner.name = null; owner.is_active = null; continue; }
    owner.name = user.name === null ? null : user.name.slice(0, NAME_MAX);
    owner.is_active = user.is_active;
  }
  return value;
}
