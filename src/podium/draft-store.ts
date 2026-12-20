import { decryptJson, encryptJson } from "./tokens.js";

/**
 * Stored drafts of Podium sends and
 * of Podium contact creates and updates: a draft is a server
 * record in the D1 table pending_drafts (migrations/0003_pending_drafts.sql),
 * not a hash the model can rebuild. Its id is random, it belongs to the
 * signed-in coworker's email and to one tool, it expires after 15 minutes and
 * it can be used once. The draft fields are encrypted with PODIUM_TOKEN_KEY;
 * the payload is cleared when the draft is used, and expired rows are deleted
 * when a new draft is made. D1 is strongly consistent, so a confirm always
 * sees the draft and the single-use update is atomic.
 */

/** The subset of D1 the draft store needs (the same subset as the audit log's); tests pass an in-memory fake. */
export interface DraftDb {
  prepare(query: string): {
    bind(...values: unknown[]): {
      /** D1's run(): the result carries meta.changes, the number of rows changed. */
      run(): Promise<unknown>;
      /** The first result row as an object, or null when there is none (D1's first()). */
      first(): Promise<unknown>;
    };
  };
}

/** How long a stored draft can be sent (the same as the repeat-send window). */
export const DRAFT_TTL_MS = 15 * 60 * 1000;

/** A stored draft's id: "pd_" and 128 random bits in base64url (22 characters). Never derived from the content. */
export const STORED_DRAFT_ID_PATTERN = /^pd_[A-Za-z0-9_-]{22}$/;

export type LoadedDraft =
  | { state: "ready"; draft: unknown; expires_at: string }
  | { state: "used"; used_at: string }
  | { state: "expired"; expires_at: string }
  /** No draft with this id for this email and tool: never made, made by someone else, or expired and deleted. */
  | { state: "not_found" };

export type DraftState =
  | { state: "ready"; expires_at: string }
  | { state: "used"; used_at: string }
  | { state: "expired"; expires_at: string }
  | { state: "not_found" }
  | { state: "other" };

/** A draft store bound to one signed-in coworker (the email comes from the request, never from tool input). */
export interface PendingDraftStore {
  /** Deletes expired drafts, then saves this one; returns its new id and expiry (ISO UTC). */
  create(tool: string, draft: unknown): Promise<{ id: string; expires_at: string }>;
  /** The draft with this id made by this coworker for this tool, with its state. */
  load(tool: string, id: string): Promise<LoadedDraft>;
  /**
   * Whether the draft can still be used, without reading its payload.
   * Unlike `load`, a draft of another coworker or tool answers "other",
   * not "not_found".
   */
  peek(tool: string, id: string): Promise<DraftState>;
  /**
   * Marks the draft used and clears its payload, only when it is unused and
   * not expired. True when this call did it (exactly one row changed); false
   * when it was already used or expired. Two concurrent calls: one gets true.
   */
  consume(tool: string, id: string): Promise<boolean>;
}

/** A new random draft id (crypto.getRandomValues), never derived from the content. */
export function newDraftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `pd_${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** What is encrypted: the draft plus the row it belongs to, so a payload copied to another row cannot be read there. */
interface SealedDraft {
  v: 1;
  id: string;
  email: string;
  tool: string;
  draft: unknown;
}

const isIsoTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** The draft store on D1 (AUDIT_DB) for one coworker. Every failure throws, so callers fail closed. */
export function d1DraftStore(db: DraftDb, secret: string, email: string, clock?: () => Date): PendingDraftStore {
  const now = clock ?? (() => new Date());
  const owner = email.trim().toLowerCase();
  return {
    async create(tool, draft) {
      const at = now();
      const createdAt = at.toISOString();
      const expiresAt = new Date(at.getTime() + DRAFT_TTL_MS).toISOString();
      // Expired drafts (expires_at not after now) are deleted on every new draft. Times are ISO UTC text, so text order is time order.
      await db.prepare("DELETE FROM pending_drafts WHERE expires_at <= ?").bind(createdAt).run();
      const id = newDraftId();
      const sealed: SealedDraft = { v: 1, id, email: owner, tool, draft };
      const payload = await encryptJson(secret, sealed);
      const result = await db
        .prepare("INSERT INTO pending_drafts (id, email, tool, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, owner, tool, payload, createdAt, expiresAt)
        .run();
      const insert = result as { success?: boolean; meta?: { changes?: number } } | null;
      if (insert?.success !== true || insert.meta?.changes !== 1) throw new Error("Draft insert failed.");
      return { id, expires_at: expiresAt };
    },

    async load(tool, id) {
      const row = await db
        .prepare("SELECT payload, expires_at, used_at FROM pending_drafts WHERE id = ? AND email = ? AND tool = ?")
        .bind(id, owner, tool)
        .first();
      if (row === null || row === undefined) return { state: "not_found" };
      const { payload, expires_at: expiresAt, used_at: usedAt } = row as { payload?: unknown; expires_at?: unknown; used_at?: unknown };
      if (typeof payload !== "string" || !isIsoTime(expiresAt) || (usedAt !== null && usedAt !== undefined && !isIsoTime(usedAt))) {
        throw new Error("Unexpected draft row.");
      }
      if (isIsoTime(usedAt)) return { state: "used", used_at: usedAt };
      if (Date.parse(expiresAt) <= now().getTime()) return { state: "expired", expires_at: expiresAt };
      const sealed = await decryptJson<SealedDraft>(secret, payload);
      if (sealed.v !== 1 || sealed.id !== id || sealed.email !== owner || sealed.tool !== tool) throw new Error("Unexpected draft payload.");
      return { state: "ready", draft: sealed.draft, expires_at: expiresAt };
    },

    async peek(tool, id) {
      const row = await db.prepare("SELECT email, tool, expires_at, used_at FROM pending_drafts WHERE id = ?").bind(id).first();
      if (row === null || row === undefined) return { state: "not_found" };
      const { email: rowEmail, tool: rowTool, expires_at: expiresAt, used_at: usedAt } = row as Record<string, unknown>;
      if (rowEmail !== owner || rowTool !== tool) return { state: "other" };
      if (!isIsoTime(expiresAt) || (usedAt !== null && !isIsoTime(usedAt))) throw new Error("Unexpected draft row.");
      if (usedAt !== null) return { state: "used", used_at: usedAt };
      return { state: Date.parse(expiresAt) <= now().getTime() ? "expired" : "ready", expires_at: expiresAt };
    },

    async consume(tool, id) {
      // D1 evaluates both timestamps at execution. Only tests inject a clock.
      const at = clock?.().toISOString() ?? null;
      const result = await db
        .prepare("UPDATE pending_drafts SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?1, 'now')), payload = '' WHERE id = ?2 AND email = ?3 AND tool = ?4 AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?1, 'now'))")
        .bind(at, id, owner, tool)
        .run();
      const update = result as { success?: boolean; meta?: { changes?: number } } | null;
      if (update?.success === true && update.meta?.changes === 1) return true;
      if (update?.success === true && update.meta?.changes === 0) return false;
      throw new Error("Unexpected answer from the draft store.");
    },
  };
}
