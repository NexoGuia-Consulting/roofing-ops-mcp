import type { DraftDb } from "../../src/podium/draft-store.js";

export interface DraftRow {
  id: string;
  email: string;
  tool: string;
  payload: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
}

/**
 * An in-memory pending_drafts table that answers the five queries of
 * src/podium/draft-store.ts as D1 does (meta.changes on run()). Any other
 * query fails the test. The real SQL is checked against D1 in
 * tests/workers/draft-store.test.ts. JavaScript runs one statement at a time,
 * so the conditional UPDATE is atomic here as it is in D1.
 */
export class MemoryDraftDb implements DraftDb {
  rows = new Map<string, DraftRow>();
  queries: string[] = [];
  /** Makes the statement that starts with this verb throw, as an unavailable D1 would. */
  failOn?: "DELETE" | "INSERT" | "SELECT" | "UPDATE";
  /** Replaces the result of the next UPDATE (an unexpected D1 answer). */
  updateResult?: unknown;

  prepare(query: string) {
    this.queries.push(query);
    return {
      bind: (...values: unknown[]) => ({
        run: async () => this.run(query, values),
        first: async () => this.first(query, values),
      }),
    };
  }

  private fail(query: string) {
    if (this.failOn && query.startsWith(this.failOn)) throw new Error("d1 down");
  }

  private async run(query: string, values: unknown[]): Promise<unknown> {
    this.fail(query);
    if (query === "DELETE FROM pending_drafts WHERE expires_at <= ?") {
      const [now] = values as string[];
      let changes = 0;
      for (const [id, row] of this.rows) if (row.expires_at <= now!) { this.rows.delete(id); changes += 1; }
      return { meta: { changes } };
    }
    if (query === "INSERT INTO pending_drafts (id, email, tool, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)") {
      const [id, email, tool, payload, created_at, expires_at] = values as string[];
      if (this.rows.has(id!)) throw new Error("UNIQUE constraint failed: pending_drafts.id");
      this.rows.set(id!, { id: id!, email: email!, tool: tool!, payload: payload!, created_at: created_at!, expires_at: expires_at!, used_at: null });
      return { success: true, meta: { changes: 1 } };
    }
    if (query === "UPDATE pending_drafts SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?1, 'now')), payload = '' WHERE id = ?2 AND email = ?3 AND tool = ?4 AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', coalesce(?1, 'now'))") {
      if (this.updateResult !== undefined) {
        const result = this.updateResult;
        this.updateResult = undefined;
        return result;
      }
      const [at, id, email, tool] = values as string[];
      const now = at ?? new Date().toISOString();
      const row = this.rows.get(id!);
      if (!row || row.email !== email || row.tool !== tool || row.used_at !== null || !(row.expires_at > now)) return { success: true, meta: { changes: 0 } };
      row.used_at = now;
      row.payload = "";
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error(`unexpected draft store query: ${query}`);
  }

  private async first(query: string, values: unknown[]): Promise<unknown> {
    this.fail(query);
    if (query === "SELECT payload, expires_at, used_at FROM pending_drafts WHERE id = ? AND email = ? AND tool = ?") {
      const [id, email, tool] = values as string[];
      const row = this.rows.get(id!);
      if (!row || row.email !== email || row.tool !== tool) return null;
      return { payload: row.payload, expires_at: row.expires_at, used_at: row.used_at };
    }
    if (query === "SELECT email, tool, expires_at, used_at FROM pending_drafts WHERE id = ?") {
      const row = this.rows.get(String(values[0]));
      return row ? { email: row.email, tool: row.tool, expires_at: row.expires_at, used_at: row.used_at } : null;
    }
    throw new Error(`unexpected draft store query: ${query}`);
  }
}
