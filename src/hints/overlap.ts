// Overlap computation for the hints module (spec 8): which tables and rows two lines of work both changed.
// Reads only. Ranges are bound parameters and table names go through quoteIdent (D32).
import type { Conn } from "../internal/connection.js";
import { toJsonValue } from "../internal/json.js";
import { hasNoRowDiff, quoteIdent } from "../internal/sql.js";

export type RowKeys = Map<string, Record<string, unknown>>;

/** Tables changed in a range (`a...b`) or between two revisions, from dolt_diff_summary. A primary-key change is not listed there. */
export async function changedTables(conn: Conn, args: string[]): Promise<Set<string>> {
  const marks = args.map(() => "?").join(", ");
  const rows = await conn.all(`SELECT from_table_name, to_table_name FROM dolt_diff_summary(${marks})`, args);
  return new Set(rows.map((r) => String(r.to_table_name || r.from_table_name)));
}

/** Names of the primary key columns of a table in order, empty for a keyless or missing table. */
export async function primaryKeyColumns(conn: Conn, table: string): Promise<string[]> {
  const rows = await conn.all(`PRAGMA table_xinfo(${quoteIdent(table)})`);
  return rows.filter((r) => Number(r.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((r) => String(r.name));
}

/** The primary keys of the rows a diff touches, keyed by their JSON form so values compare across connections and integer types. */
function keysOf(rows: Record<string, unknown>[], pkCols: string[]): RowKeys {
  const out: RowKeys = new Map();
  for (const row of rows) {
    const pk: Record<string, unknown> = {};
    for (const c of pkCols) {
      if (!(`to_${c}` in row) && !(`from_${c}` in row)) return new Map(); // a metadata-name collision renamed the column: no row detail
      pk[c] = toJsonValue(row[`to_${c}`] ?? row[`from_${c}`]);
    }
    out.set(JSON.stringify(pkCols.map((c) => pk[c])), pk);
  }
  return out;
}

/** Keys of the rows changed in a range, e.g. `main...ws-other` (committed work). */
export async function changedKeysInRange(conn: Conn, table: string, pkCols: string[], range: string): Promise<RowKeys> {
  if (hasNoRowDiff(table)) return new Map(); // no row detail
  return keysOf(await conn.all(`SELECT * FROM ${quoteIdent("dolt_diff_" + table)}(?)`, [range]), pkCols);
}

/** Keys of the rows changed but not committed on the connection's branch (to_commit = WORKING). */
export async function changedKeysWorking(conn: Conn, table: string, pkCols: string[]): Promise<RowKeys> {
  if (hasNoRowDiff(table)) return new Map(); // no row detail
  return keysOf(await conn.all(`SELECT * FROM ${quoteIdent("dolt_diff_" + table)} WHERE to_commit = ?`, ["WORKING"]), pkCols);
}

export function intersect<T>(a: Set<T>, b: Set<T>): T[] {
  return [...a].filter((x) => b.has(x)).sort();
}

export function unionKeys(...maps: RowKeys[]): RowKeys {
  const out: RowKeys = new Map();
  for (const m of maps) for (const [k, v] of m) out.set(k, v);
  return out;
}

/** The rows both sides changed, in primary key order. */
export function commonRows(mine: RowKeys, other: RowKeys): Record<string, unknown>[] {
  return [...mine.keys()].filter((k) => other.has(k)).sort().map((k) => mine.get(k) as Record<string, unknown>);
}
