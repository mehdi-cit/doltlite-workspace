// Compare two branches or commits of one file. The two sides are compared directly (not from their merge base, as ws.diff does), so
// swapping them swaps additions and removals.
import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { readBranchState, resolveRevision } from "./branches.js";
import { LibraryError } from "./errors.js";
import type { Conn, Row } from "./internal/connection.js";
import { type OpenAtCommit, readFile } from "./internal/file-access.js";
import { toJsonValue } from "./internal/json.js";
import { assertNonNegativeInt, quoteIdent } from "./internal/sql.js";
import { DEFAULT_DIFF_LIMIT } from "./ops/diff.js";

export interface CompareOptions {
  /** Only these tables (by their name on either side). Default: every table that differs. Does not filter `schema`. */
  tables?: string[];
  /** Also return the differing rows. Default: false, counts only. */
  includeRows?: boolean;
  /** Rows per table with `includeRows`. Default: 100. */
  limit?: number;
  offset?: number;
}

export type CompareChange = "added" | "removed" | "modified" | "renamed";

export interface TableComparison {
  /** The table's name on the "after" side, or on the "before" side when it exists only there. */
  name: string;
  /** Only for a renamed table: its name on the "before" side. */
  previousName?: string;
  /** "added": only on the after side; "removed": only on the before side. */
  change: CompareChange;
  rowsAdded: number;
  rowsRemoved: number;
  rowsModified: number;
  schemaChanged: boolean;
  /** The primary key differs, so rows whose key changed count as removed and added again. In a table named "stat" or "summary" all rows do. */
  primaryKeyChanged?: boolean;
  /** With `includeRows`: from_<column> (before) and to_<column> (after) per column, plus diff_type "added", "modified" or "removed". The columns of both sides are there; null where a side does not have one. */
  rows?: unknown[];
  /** With `includeRows`: DoltLite cannot list the rows of a table with this name ("stat" or "summary"). The counts are right. */
  rowsUnavailable?: boolean;
}

export interface SchemaComparison {
  kind: "table" | "index" | "view" | "trigger";
  name: string;
  change: CompareChange;
  /** The CREATE statement on each side; null where it does not exist. */
  before: string | null;
  after: string | null;
}

export interface RevisionComparison {
  /** What was compared: the name or hash you passed, and the commit it stood for. */
  before: { revision: string; commit: string };
  after: { revision: string; commit: string };
  /** True when nothing differs. */
  identical: boolean;
  tables: TableComparison[];
  schema: SchemaComparison[];
}

/** DoltLite's table functions dolt_diff_stat and dolt_diff_summary hide the row diff of tables with these names. */
const SHADOWED = new Set(["stat", "summary"]);
/** Views and triggers are stored in this system table; they are reported in `schema` instead. */
const SCHEMAS_TABLE = "dolt_schemas";

const CHANGES: Record<string, CompareChange> = { added: "added", dropped: "removed", modified: "modified", renamed: "renamed" };

export async function compareRevisions(filePath: string, before: string, after: string, options: CompareOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<RevisionComparison> {
  if (typeof options !== "object" || options === null) throw new LibraryError("INVALID_ARGUMENT", "options must be an object.");
  if (options.tables !== undefined && !(Array.isArray(options.tables) && options.tables.every((t) => typeof t === "string"))) throw new LibraryError("INVALID_ARGUMENT", "tables must be an array of table names.");
  const limit = options.limit === undefined ? DEFAULT_DIFF_LIMIT : assertNonNegativeInt(options.limit, "limit");
  const offset = options.offset === undefined ? 0 : assertNonNegativeInt(options.offset, "offset");
  return readFile(filePath, adapter, async (conn, canonical, openAt) => {
    const state = await readBranchState(conn, canonical, {});
    // commits never change, so everything below sees one consistent picture even if a branch moves meanwhile
    const from = await resolveRevision(conn, state, before, "before");
    const to = await resolveRevision(conn, state, after, "after");
    const schema = await schemaChanges(conn, from, to);
    const all = await tableChanges(conn, openAt, from, to);
    const wanted = options.tables === undefined ? undefined : new Set(options.tables);
    const tables = wanted === undefined ? all : all.filter((t) => wanted.has(t.name) || (t.previousName !== undefined && wanted.has(t.previousName)));
    if (options.includeRows === true) {
      for (const t of tables) {
        if (SHADOWED.has(t.name.toLowerCase())) { t.rowsUnavailable = true; continue; }
        t.rows = await differingRows(openAt, t, from, to, limit, offset);
      }
    }
    return { before: { revision: before, commit: from }, after: { revision: after, commit: to }, identical: all.length === 0 && schema.length === 0, tables, schema };
  });
}

/**
 * The differing rows with the columns of both sides. dolt_diff_<table> shows only the columns the table has on the commit its connection
 * is open at, so it is read once per side and the two results are joined. Both list the same rows in the same order; that is checked,
 * because a wrong pair would be a wrong answer.
 */
async function differingRows(openAt: OpenAtCommit, t: TableComparison, from: string, to: string, limit: number, offset: number): Promise<unknown[]> {
  const read = async (commit: string, name: string) =>
    (await openAt(commit).all(`SELECT * FROM ${quoteIdent("dolt_diff_" + name)}(?, ?) LIMIT ? OFFSET ?`, [from, to, limit, offset])).map((r) => toJsonValue(r) as Row);
  if (t.change === "added") return read(to, t.name);
  const old = await read(from, t.previousName ?? t.name);
  if (t.change === "removed") return old;
  const now = await read(to, t.name);
  const samePair = (a: Row, b: Row) => Object.keys(a).every((k) => !(k in b) || JSON.stringify(a[k]) === JSON.stringify(b[k]));
  return old.map((a, i) => {
    const b = now[i];
    if (b === undefined || old.length !== now.length || !samePair(a, b)) throw new Error(`The rows of table "${t.name}" could not be matched between the two sides.`);
    return { ...a, ...b };
  });
}

async function tableChanges(conn: Conn, openAt: OpenAtCommit, from: string, to: string): Promise<TableComparison[]> {
  const summary = await conn.all("SELECT from_table_name, to_table_name, diff_type, schema_change FROM dolt_diff_summary(?, ?)", [from, to]);
  const stats = new Map((await conn.all("SELECT table_name, rows_added, rows_deleted, rows_modified FROM dolt_diff_stat(?, ?)", [from, to])).map((r) => [String(r.table_name), r]));
  const out: TableComparison[] = [];
  for (const r of summary) {
    const name = String(r.to_table_name || r.from_table_name);
    const change = CHANGES[String(r.diff_type)];
    if (change === undefined) throw new Error(`Unexpected diff_type "${String(r.diff_type)}" for table "${name}".`);
    const s = stats.get(name);
    stats.delete(name);
    if (name === SCHEMAS_TABLE) continue;
    out.push({
      name, ...(change === "renamed" ? { previousName: String(r.from_table_name) } : {}), change,
      rowsAdded: Number(s?.rows_added ?? 0), rowsRemoved: Number(s?.rows_deleted ?? 0), rowsModified: Number(s?.rows_modified ?? 0), schemaChanged: Number(r.schema_change) === 1
    });
  }
  // a table whose primary key changed is missing in the summary and all zeros in the stat: count its rows from the row diff,
  // on a side that has the table (the default branch may have dropped it). A shadowed table has no row diff: all its rows count
  for (const name of stats.keys()) {
    const total = async (commit: string) => Number(await openAt(commit).scalar(`SELECT count(*) FROM ${quoteIdent(name)}`));
    const counts = new Map<string, number>(SHADOWED.has(name.toLowerCase())
      ? [["added", await total(to)], ["removed", await total(from)]]
      : (await openAt(to).all(`SELECT diff_type, count(*) AS n FROM ${quoteIdent("dolt_diff_" + name)}(?, ?) GROUP BY diff_type`, [from, to])).map((r) => [String(r.diff_type), Number(r.n)]));
    out.push({ name, change: "modified", rowsAdded: counts.get("added") ?? 0, rowsRemoved: counts.get("removed") ?? 0, rowsModified: counts.get("modified") ?? 0, schemaChanged: true, primaryKeyChanged: true });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function schemaChanges(conn: Conn, from: string, to: string): Promise<SchemaComparison[]> {
  const rows = await conn.all("SELECT from_table_name, to_table_name, from_create_statement, to_create_statement FROM dolt_schema_diff(?, ?)", [from, to]);
  return rows.map((r): SchemaComparison => {
    const oldName = String(r.from_table_name);
    const newName = String(r.to_table_name);
    const before = String(r.from_create_statement);
    const after = String(r.to_create_statement);
    const kind = /^\s*CREATE\s+(?:UNIQUE\s+|VIRTUAL\s+)?(TABLE|INDEX|VIEW|TRIGGER)\b/i.exec(after || before)?.[1]?.toLowerCase() ?? "table";
    const change: CompareChange = oldName === "" ? "added" : newName === "" ? "removed" : oldName === newName ? "modified" : "renamed";
    return { kind: kind as SchemaComparison["kind"], name: newName || oldName, change, before: before || null, after: after || null };
  }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
