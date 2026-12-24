import { PodiumClient, REPEAT_SEND_WINDOW_MS, RepeatSendError, type DraftLog, type DraftRecord, type RecentWriteLookup, type WriteAuditor } from "../podium/client.js";
import { DRAFT_TTL_MS, newDraftId, type PendingDraftStore } from "../podium/draft-store.js";
import { PodiumApiError } from "../podium/errors.js";
import { DEFAULT_PODIUM_SCOPES } from "../podium/scopes.js";
import { DEMO_PODIUM_TOKEN } from "./podium.js";

/**
 * What the real Podium client needs around it, kept in memory: the demo's
 * token, the saved drafts and the log of writes. They follow the rules of the
 * remote server's D1 versions (src/podium/draft-store.ts and
 * src/remote/audit.ts), so a draft expires, is used once and the same message
 * cannot be sent twice in the demo either. One process has one user, so
 * nothing is bound to an email here.
 */

/** The person the demo runs as: the default author of Podium notes. */
export const DEMO_USER_EMAIL = "demo.user@summit-roofing.example";
/** Who "connected" Podium, for ops_connection_info. */
const CONNECTED_BY = "demo@summit-roofing.example";

const iso = (ms: number) => new Date(ms).toISOString();

interface StoredDraft {
  tool: string;
  draft: unknown;
  expires: number;
  used_at: string | null;
}

export function memoryDraftStore(now: () => number = Date.now): PendingDraftStore {
  const rows = new Map<string, StoredDraft>();
  return {
    async create(tool, draft) {
      const at = now();
      for (const [id, row] of rows) if (row.expires <= at) rows.delete(id);
      const id = newDraftId();
      rows.set(id, { tool, draft: structuredClone(draft), expires: at + DRAFT_TTL_MS, used_at: null });
      return { id, expires_at: iso(at + DRAFT_TTL_MS) };
    },
    async load(tool, id) {
      const row = rows.get(id);
      if (!row || row.tool !== tool) return { state: "not_found" };
      if (row.used_at !== null) return { state: "used", used_at: row.used_at };
      if (row.expires <= now()) return { state: "expired", expires_at: iso(row.expires) };
      return { state: "ready", draft: structuredClone(row.draft), expires_at: iso(row.expires) };
    },
    async peek(tool, id) {
      const row = rows.get(id);
      if (!row) return { state: "not_found" };
      if (row.tool !== tool) return { state: "other" };
      if (row.used_at !== null) return { state: "used", used_at: row.used_at };
      return { state: row.expires <= now() ? "expired" : "ready", expires_at: iso(row.expires) };
    },
    async consume(tool, id) {
      const row = rows.get(id);
      if (!row || row.tool !== tool || row.used_at !== null || row.expires <= now()) return false;
      row.used_at = iso(now());
      row.draft = null;
      return true;
    },
  };
}

const SEND_ACTION = "podium_send_message";
const CANCEL_ACTION = "podium_cancel_message_draft";

interface LoggedWrite {
  action: string;
  target: string | null;
  started: number;
  finished: number | null;
  outcome: "pending" | "ok" | "failed" | "unconfirmed";
}

/** The log of Podium writes: the auditor that fills it and the two readers the client uses. */
export function memoryAudit(now: () => number = Date.now): { audit: WriteAuditor; findRecentWrite: RecentWriteLookup; draftLog: DraftLog } {
  const rows = new Map<string, LoggedWrite>();

  /** One row per id: a draft that was sent or cancelled cannot be logged again. */
  const insert = (id: string, row: LoggedWrite) => {
    if (rows.has(id)) throw new Error("This write is already in the log.");
    rows.set(id, row);
    return row;
  };

  function recent(action: string, targetId: string, since: number, alternate?: string) {
    let latest: LoggedWrite | undefined;
    for (const row of rows.values()) {
      if (row.action === action && (row.target === targetId || row.target === alternate) && row.started >= since && row.outcome !== "failed" && (!latest || row.started >= latest.started)) latest = row;
    }
    return latest && latest.outcome !== "failed" ? { started_at: iso(latest.started), outcome: latest.outcome } : null;
  }

  return {
    async audit(action, target, write, _flag, id, alternate) {
      // No await between the check and insert in this demo instance.
      const started = now();
      if (action === SEND_ACTION) {
        if (!target) throw new PodiumApiError("The message was not sent because its audit target is missing.");
        const earlier = recent(action, target, started - REPEAT_SEND_WINDOW_MS, alternate);
        if (earlier) throw new RepeatSendError(earlier);
      }
      let row: LoggedWrite;
      try {
        row = insert(id ?? crypto.randomUUID(), { action, target, started, finished: null, outcome: "pending" });
      } catch {
        throw new PodiumApiError("The write was not sent because its draft was already sent or cancelled.");
      }
      try {
        const result = await write();
        row.outcome = "ok";
        return result;
      } catch (error) {
        row.outcome = error instanceof PodiumApiError && error.writeOutcomeUnknown ? "unconfirmed" : "failed";
        throw error;
      } finally {
        row.finished = now();
      }
    },

    async findRecentWrite(action, targetId, windowMs, alternate) {
      return recent(action, targetId, now() - windowMs, alternate);
    },

    draftLog: {
      async find(draftId): Promise<DraftRecord | null> {
        const row = rows.get(draftId);
        if (!row) return null;
        const at = iso(row.finished ?? row.started);
        if (row.action === CANCEL_ACTION) return { kind: "cancel", at };
        if (row.action !== SEND_ACTION) throw new Error("The draft is not a message draft.");
        return { kind: "send", outcome: row.outcome, started_at: iso(row.started), at };
      },
      async recordCancel(draftId) {
        const at = now();
        insert(draftId, { action: CANCEL_ACTION, target: null, started: at, finished: at, outcome: "ok" });
      },
    },
  };
}

/** The real Podium client over the demo's fetch, with everything around it in memory. */
export function createDemoPodiumClient(fetchImplementation: typeof fetch, timeoutMs: number, now: () => number = Date.now): PodiumClient {
  const connectedAt = iso(now());
  const { audit, findRecentWrite, draftLog } = memoryAudit(now);
  return new PodiumClient({
    tokens: { accessToken: async () => DEMO_PODIUM_TOKEN },
    store: {
      load: async () => ({ access_token: DEMO_PODIUM_TOKEN, refresh_token: "", expires_at: Number.MAX_SAFE_INTEGER, connected_by: CONNECTED_BY, connected_at: connectedAt }),
    },
    fetchImplementation,
    timeoutMs,
    maxResponseBytes: 1_048_576,
    audit,
    findRecentWrite,
    drafts: memoryDraftStore(now),
    draftLog,
    actorEmail: DEMO_USER_EMAIL,
    scopes: DEFAULT_PODIUM_SCOPES.split(" "),
  });
}
