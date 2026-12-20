import type { AppConfig } from "../config.js";
import {
  JobNimbusClient,
  type CreateNoteInput,
} from "../jobnimbus/client.js";
import { CONFIRMATION_ACTIONS, CONFIRMATION_TTL_MS, type ConfirmationStore } from "../jobnimbus/confirmations.js";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "../jobnimbus/errors.js";
import { PodiumApiError, safePodiumErrorMessage } from "../podium/errors.js";
import { REPEAT_SEND_WINDOW_MS, RepeatSendError, type DraftLog, type DraftRecord, type RecentWrite, type RecentWriteLookup, type WriteAuditor } from "../podium/client.js";
import type { ToolUsageRecorder } from "../tool-usage.js";
import { currentTraceId } from "../trace-id.js";

/** The subset of D1 the audit log needs; lets tests pass an in-memory fake. */
export interface AuditStore {
  prepare(query: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>;
      /** The first result row as an object, or null when there is none (D1's first()). */
      first(): Promise<unknown>;
    };
  };
}

/** D1 serializes the conditional delete. Only its winner may start an audit attempt. */
function jobNimbusConfirmations(db: AuditStore, email: string, now: () => Date): ConfirmationStore {
  const owner = email.trim().toLowerCase();
  return {
    async save(key) {
      const at = now().getTime();
      await db.prepare("DELETE FROM jobnimbus_confirmations WHERE expires_at <= ?").bind(at).run();
      const result = await db.prepare("INSERT INTO jobnimbus_confirmations (draft_key, email, expires_at) VALUES (?, ?, ?)")
        .bind(key, owner, at + CONFIRMATION_TTL_MS).run();
      if (!changedOne(result)) throw new Error("Draft insert failed.");
    },
    async consume(key) {
      // SQLite keeps 'now' stable within a step. Combine whole seconds and
      // milliseconds as integers so a queued DELETE cannot use a stale Worker time.
      const result = await db.prepare(`
        DELETE FROM jobnimbus_confirmations
        WHERE draft_key = ? AND email = ?
          AND expires_at > unixepoch('now') * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)
      `).bind(key, owner).run();
      return changedOne(result);
    },
  };
}

function changedOne(result: unknown): boolean {
  const row = result as { success?: boolean; meta?: { changes?: number } } | null;
  return row?.success === true && row.meta?.changes === 1;
}

type Outcome = "ok" | "failed" | "unconfirmed";

/**
 * JobNimbusClient that records every write attempt, and every file download, before sending it.
 * Fails closed: if the attempt cannot be recorded, the write is not sent and the file is not downloaded.
 * Only the action, target ID, user email, outcome and the tool call's trace id are stored, never record text or a file name.
 */
export class AuditingJobNimbusClient extends JobNimbusClient {
  constructor(
    config: AppConfig,
    fetchImplementation: typeof fetch,
    private readonly store: AuditStore,
    private readonly email: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(config, fetchImplementation, {}, jobNimbusConfirmations(store, email, now));
  }

  /** Only the validated POST is audited; date and owner checks before it never write. */
  protected override postTask(body: Record<string, unknown>) {
    const related = Array.isArray(body.related) ? body.related[0] as { id?: unknown } | undefined : undefined;
    return this.audited("create_task", typeof related?.id === "string" ? related.id : null, () => super.postTask(body));
  }

  /** Only the validated PUT is audited; the reads that check dates and owners never write. */
  protected override putTask(jnid: string, body: Record<string, unknown>) {
    return this.audited("update_task", jnid, () => super.putTask(jnid, body));
  }

  override deactivateTask(jnid: string) {
    return this.audited("deactivate_task", jnid, () => super.deactivateTask(jnid));
  }

  override createNote(input: CreateNoteInput) {
    return this.audited("create_note", input.primaryId, () => super.createNote(input));
  }

  /** Only the PUT is audited; a blocked pre-check or unchanged text sends nothing and records nothing. */
  protected override putNote(jnid: string, note: string) {
    return this.audited("update_note", jnid, () => super.putNote(jnid, note));
  }

  /** Only the confirmed POST is audited; the draft step of createContact never writes. */
  protected override postContact(body: Record<string, unknown>) {
    return this.audited("create_contact", null, () => super.postContact(body));
  }

  /** Only the confirmed POST is audited; the draft step of createJob never writes. */
  protected override postJob(body: Record<string, unknown>) {
    const primary = body.primary as { id?: unknown } | undefined;
    return this.audited("create_job", typeof primary?.id === "string" ? primary.id : null, () => super.postJob(body));
  }

  /** Only the validated PUT is audited; the job and settings reads that check the status never write. */
  protected override putJobStatus(jnid: string, statusName: string) {
    return this.audited("update_job_status", jnid, () => super.putJobStatus(jnid, statusName));
  }

  /** Only the confirmed PUT is audited; the draft and the read-back never write. */
  protected override putJob(jnid: string, body: Record<string, unknown>) {
    return this.audited("update_job", jnid, () => super.putJob(jnid, body));
  }

  /** A contact rename is its own action, so the log never records it as a job update. Only the confirmed PUT is audited. */
  protected override putContact(jnid: string, body: Record<string, unknown>) {
    return this.audited("update_contact", jnid, () => super.putContact(jnid, body));
  }

  /** Only the confirmed POST is audited (target = the job); the draft, the questions and the read-back never write. */
  protected override postWorkOrder(body: Record<string, unknown>) {
    const related = Array.isArray(body.related) ? body.related[0] as { id?: unknown } | undefined : undefined;
    return this.audited("create_work_order", typeof related?.id === "string" ? related.id : null, () => super.postWorkOrder(body));
  }

  /** A whole document leaves JobNimbus, so it is recorded like a write (target = job:file). A refused check downloads nothing and records nothing. */
  protected override downloadJobFile(jobId: string, fileId: string, size: number) {
    return this.audited("download_file", `${jobId}:${fileId}`, () => super.downloadJobFile(jobId, fileId, size), "The file was not downloaded because the audit log is unavailable.");
  }

  private async audited<T>(
    action: string, targetId: string | null, write: () => Promise<T>,
    blocked = "The write was not sent because the audit log is unavailable.",
  ): Promise<T> {
    const id = crypto.randomUUID();
    try {
      const attempt = await this.store
        .prepare("INSERT INTO audit_log (id, started_at, email, action, target_id, outcome, trace_id) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .bind(id, this.now().toISOString(), this.email, action, targetId, currentTraceId())
        .run();
      if (CONFIRMATION_ACTIONS.some((name) => name === action) && !changedOne(attempt)) {
        throw new Error("Missing audit attempt.");
      }
    } catch {
      throw new JobNimbusApiError(blocked);
    }

    let outcome: Outcome = "ok";
    let detail: string | null = null;
    try {
      return await write();
    } catch (error) {
      outcome = error instanceof JobNimbusApiError && error.writeOutcomeUnknown ? "unconfirmed" : "failed";
      detail = safeJobNimbusErrorMessage(error).slice(0, 500);
      throw error;
    } finally {
      try {
        await this.store
          .prepare("UPDATE audit_log SET finished_at = ?, outcome = ?, detail = ? WHERE id = ?")
          .bind(this.now().toISOString(), outcome, detail, id)
          .run();
      } catch {
        // The 'pending' row already records the attempt; never mask the write's own result.
      }
    }
  }
}

/**
 * Audit wrapper for Podium writes, same table and rules as JobNimbus writes:
 * the attempt is recorded before the request and the write is blocked if that fails.
 */
export function podiumAuditor(store: AuditStore, email: string, now?: () => Date): WriteAuditor {
  return async <T>(action: string, targetId: string | null, write: () => Promise<T>, flag?: string, rowId?: string, alternate?: string): Promise<T> => {
    // A message sent from a stored draft names its row after the draft; the primary key refuses a second one.
    const id = rowId ?? crypto.randomUUID();
    // `flag` is a short fixed marker (e.g. new_recipient), never record text; it goes in `detail`, ahead of any error.
    const marker = flag ?? null;
    try {
      if (action === SEND_ACTION) {
        if (!targetId) throw new Error("Missing send target.");
        // D1 serializes this one statement across operators. Use the same D1
        // execution time for the cutoff and pending row, even after queueing.
        // Only tests inject a fixed clock. Keep the existing inclusive window.
        const result = await store.prepare(
          `INSERT INTO audit_log (id, started_at, email, action, target_id, outcome, detail, trace_id)
           SELECT ?1, strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?2, 'now')), ?3, ?4, ?5, 'pending', ?6, ?7
           WHERE NOT EXISTS (
             SELECT 1 FROM audit_log WHERE action = ?4 AND target_id IN (?5, ?9)
               AND started_at >= strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?2, 'now'), ?8)
               AND outcome IN ('pending', 'ok', 'unconfirmed')
           )`
        ).bind(id, now?.().toISOString() ?? null, email, action, targetId, marker, currentTraceId(), `-${REPEAT_SEND_WINDOW_MS / 1000} seconds`, alternate ?? targetId).run();
        if (!changedOne(result)) {
          // A second read can explain a refusal, never authorize a send.
          const earlier = await recentWriteLookup(store, now)(action, targetId, REPEAT_SEND_WINDOW_MS, alternate);
          if (earlier) throw new RepeatSendError(earlier);
          throw new Error("Missing send reservation.");
        }
      } else {
        const result = await store
          .prepare("INSERT INTO audit_log (id, started_at, email, action, target_id, outcome, detail, trace_id) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)")
          .bind(id, (now?.() ?? new Date()).toISOString(), email, action, targetId, marker, currentTraceId())
          .run();
        if (!changedOne(result)) throw new Error("Missing Podium audit row.");
      }
    } catch (error) {
      if (error instanceof RepeatSendError) throw error;
      throw new PodiumApiError("The write was not sent because the audit log is unavailable.");
    }
    let outcome: Outcome = "ok";
    let detail: string | null = marker;
    try {
      return await write();
    } catch (error) {
      outcome = error instanceof PodiumApiError && error.writeOutcomeUnknown ? "unconfirmed" : "failed";
      detail = [marker, safePodiumErrorMessage(error)].filter(Boolean).join("; ").slice(0, 500);
      throw error;
    } finally {
      try {
        await store
          .prepare("UPDATE audit_log SET finished_at = ?, outcome = ?, detail = ? WHERE id = ?")
          .bind((now?.() ?? new Date()).toISOString(), outcome, detail, id)
          .run();
      } catch {
        // The 'pending' row already records the attempt.
      }
    }
  };
}

const BLOCKING_OUTCOMES: ReadonlySet<string> = new Set(["pending", "ok", "unconfirmed"]);

/**
 * Lookup of the latest audit row for one action and target started within a
 * window, whose outcome is pending, ok or unconfirmed (a failed write sent
 * nothing). Throws when the log cannot be read or returns an unexpected row,
 * so the caller fails closed. Rows store ISO UTC times, so text order is time order.
 */
export function recentWriteLookup(store: AuditStore, now: () => Date = () => new Date()): RecentWriteLookup {
  return async (action: string, targetId: string, windowMs: number, alternate?: string): Promise<RecentWrite | null> => {
    const since = new Date(now().getTime() - windowMs).toISOString();
    const row = await store
      .prepare("SELECT started_at, outcome FROM audit_log WHERE action = ? AND target_id IN (?, ?) AND started_at >= ? AND outcome IN ('pending', 'ok', 'unconfirmed') ORDER BY started_at DESC LIMIT 1")
      .bind(action, targetId, alternate ?? targetId, since)
      .first();
    if (row === null || row === undefined) return null;
    const { started_at: startedAt, outcome } = row as { started_at?: unknown; outcome?: unknown };
    if (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt)) || typeof outcome !== "string" || !BLOCKING_OUTCOMES.has(outcome)) {
      throw new Error("Unexpected audit log row.");
    }
    return { started_at: startedAt, outcome: outcome as RecentWrite["outcome"] };
  };
}

/** The audit action of a message draft cancelled from its card. Not the send's, so the repeat block does not count it. */
export const CANCEL_DRAFT_ACTION = "podium_cancel_message_draft";
const SEND_ACTION = "podium_send_message";
const OUTCOMES: ReadonlySet<string> = new Set(["pending", "ok", "failed", "unconfirmed"]);
const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/**
 * The audit rows of message drafts, whose id is the draft_id. A
 * row of another person, of another action or that cannot be read throws.
 */
export function draftLog(store: AuditStore, email: string, now: () => Date = () => new Date()): DraftLog {
  const owner = email.trim().toLowerCase();
  return {
    async find(draftId): Promise<DraftRecord | null> {
      const row = await store.prepare("SELECT email, action, outcome, started_at, finished_at FROM audit_log WHERE id = ?").bind(draftId).first();
      if (row === null || row === undefined) return null;
      const { email: rowEmail, action, outcome, started_at: startedAt, finished_at: finishedAt } = row as Record<string, unknown>;
      if (typeof rowEmail !== "string" || rowEmail.toLowerCase() !== owner) throw new Error("The draft is another person's.");
      if (!isTime(startedAt) || typeof outcome !== "string" || !OUTCOMES.has(outcome)) throw new Error("Unexpected audit log row.");
      const at = isTime(finishedAt) ? finishedAt : startedAt;
      if (action === CANCEL_DRAFT_ACTION) return { kind: "cancel", at };
      if (action !== SEND_ACTION) throw new Error("Unexpected audit log row.");
      return { kind: "send", outcome: outcome as "pending" | "ok" | "failed" | "unconfirmed", started_at: startedAt, at };
    },
    async recordCancel(draftId) {
      const at = now().toISOString();
      const result = await store
        .prepare("INSERT INTO audit_log (id, started_at, finished_at, email, action, outcome, trace_id) VALUES (?, ?, ?, ?, ?, 'ok', ?)")
        .bind(draftId, at, at, email, CANCEL_DRAFT_ACTION, currentTraceId())
        .run();
      if (!changedOne(result)) throw new Error("Cancellation insert failed.");
    },
  };
}

/** One finished row for an event that is not a provider write (e.g. connecting Podium); outside a tool call its trace_id is null. */
export async function recordEvent(store: AuditStore, email: string, action: string, now: () => Date = () => new Date()): Promise<void> {
  const id = crypto.randomUUID();
  await store
    .prepare("INSERT INTO audit_log (id, started_at, email, action, target_id, outcome, trace_id) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
    .bind(id, now().toISOString(), email, action, null, currentTraceId())
    .run();
  await store
    .prepare("UPDATE audit_log SET finished_at = ?, outcome = ?, detail = ? WHERE id = ?")
    .bind(now().toISOString(), "ok", null, id)
    .run();
}

/** The audit action of a tool call that a per-person limit refused (src/rate-limit.ts). */
export const RATE_LIMITED_ACTION = "rate_limited";

/**
 * One finished row for a tool call a per-person limit refused: action rate_limited, outcome failed,
 * detail the bucket (read, write or text), and the call's trace id. No target and no arguments: the
 * tool itself is on the call's tool_usage row with the same trace id. The caller swallows a failure,
 * since the call is refused either way.
 */
export async function recordRateLimited(store: AuditStore, email: string, bucket: string, now: () => Date = () => new Date()): Promise<void> {
  const at = now().toISOString();
  await store
    .prepare(`INSERT INTO audit_log (id, started_at, finished_at, email, action, outcome, detail, trace_id) VALUES (?, ?, ?, ?, '${RATE_LIMITED_ACTION}', 'failed', ?, ?)`)
    .bind(crypto.randomUUID(), at, at, email, bucket, currentTraceId())
    .run();
}

/**
 * Usage log recorder: one tool_usage row per tool call (tool, email, start
 * time, duration, outcome, trace id). No arguments and no record text. Unlike the write
 * audit it fails open: an insert error is swallowed, so a read or write never
 * fails because of the usage log. With `waitUntil` the insert runs after the
 * response instead of delaying it.
 */
export function toolUsageRecorder(
  store: AuditStore,
  email: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): ToolUsageRecorder {
  return (usage) => {
    let insert: Promise<void>;
    try {
      insert = store
        .prepare("INSERT INTO tool_usage (id, tool, email, started_at, duration_ms, outcome, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), usage.tool, email, usage.startedAt.toISOString(), usage.durationMs, usage.outcome, usage.traceId)
        .run()
        .then(() => undefined, () => undefined);
    } catch {
      return;
    }
    if (waitUntil) {
      try {
        waitUntil(insert);
        return;
      } catch {
        // Fall back to waiting for the insert in the call itself.
      }
    }
    return insert;
  };
}
