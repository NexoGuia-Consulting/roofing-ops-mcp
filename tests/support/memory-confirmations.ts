/** The small D1 fakes in the audit tests keep pending confirmations apart from audit rows. */
export class MemoryConfirmations {
  private rows = new Map<unknown, { email: unknown; expiry: number }>();

  run(query: string, [key, email, time]: unknown[]) {
    let changes = 0;
    if (query.startsWith("INSERT")) {
      if (this.rows.has(key)) throw new Error("Duplicate draft");
      this.rows.set(key, { email, expiry: Number(time) });
      changes = 1;
    } else if (query.includes("WHERE draft_key = ?")) {
      const row = this.rows.get(key);
      if (row && row.email === email && row.expiry > Number(time) && this.rows.delete(key)) changes++;
    } else if (query.includes("WHERE expires_at <= ?")) {
      for (const [id, row] of this.rows) if (row.expiry <= Number(key) && this.rows.delete(id)) changes++;
    } else {
      throw new Error("Unexpected confirmation query");
    }
    return { success: true, meta: { changes } };
  }
}
