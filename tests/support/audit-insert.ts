/**
 * Reads one `INSERT INTO <table> (columns) VALUES (...)` statement of
 * src/remote/audit.ts as the row it writes: each `?` takes the next bound
 * value, and a quoted literal ('pending', 'ok') is its own text. In-memory
 * stand-ins for D1 use it, so they never depend on the order of the columns.
 */
export function insertedRow(query: string, values: readonly unknown[]): { table: string; row: Record<string, unknown> } {
  const match = /^INSERT INTO (\w+) \(([^)]*)\) VALUES \(([^)]*)\)$/.exec(query);
  if (!match) throw new Error(`Not a plain INSERT: ${query}`);
  const columns = match[2]!.split(",").map((column) => column.trim());
  const slots = match[3]!.split(",").map((slot) => slot.trim());
  if (columns.length !== slots.length) throw new Error(`Columns and values differ: ${query}`);
  let next = 0;
  const row: Record<string, unknown> = {};
  columns.forEach((column, index) => {
    const slot = slots[index]!;
    if (slot === "?") row[column] = values[next++];
    else if (/^'[^']*'$/.test(slot)) row[column] = slot.slice(1, -1);
    else throw new Error(`Unexpected value ${slot} in: ${query}`);
  });
  if (next !== values.length) throw new Error(`${values.length} values bound to ${next} placeholders: ${query}`);
  return { table: match[1]!, row };
}
