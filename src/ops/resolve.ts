// Resolution plans (spec 6.3 "Resolution mapping", D3a, D3b, D30). Runs inside the prepare transaction.
import { LibraryError } from "../errors.js";
import type { Conn, Row } from "../internal/connection.js";
import { quoteIdent } from "../internal/sql.js";
import { toJsonValue } from "../internal/json.js";
import { checkOptionNames } from "../internal/options.js";
import type { ResolutionPlan, RowChoice, Side } from "../types.js";
import { bad, own, sameConflicts, splitConflictRow, toRecord, type ConflictDecision, type ConflictVersions, type RowConflict } from "./conflict-records.js";

export type Direction = "back" | "sync";
type MergeSide = "ours" | "theirs";
type InstancePlan = ResolutionPlan[string];

/**
 * The library speaks "sandbox" and "source"; DoltLite speaks ours and theirs. In mergeBack the merge connection is on the
 * source, so source = ours and sandbox = theirs. In syncFromSource it is the other way round (spec 6.4).
 */
export function mergeSide(side: Side, direction: Direction): MergeSide {
  if (side !== "sandbox" && side !== "source") throw new LibraryError("INVALID_ARGUMENT", `A resolution side must be "sandbox" or "source", got ${JSON.stringify(side)}.`);
  if (direction === "back") return side === "sandbox" ? "theirs" : "ours";
  return side === "sandbox" ? "ours" : "theirs";
}

/** Reject a plan that names an instance that is not attached (a typo would otherwise silently resolve nothing). */
export function validatePlan(plan: ResolutionPlan | undefined, instanceIds: string[]): void {
  if (plan === undefined) return;
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) throw new LibraryError("INVALID_ARGUMENT", "resolutions must be an object.");
  for (const id of Object.keys(plan)) {
    if (!instanceIds.includes(id)) throw new LibraryError("INVALID_ARGUMENT", `resolutions names the instance "${id}", which is not attached.`, id);
    const entry = plan[id];
    // a misspelled name would be ignored and something else would decide the conflict: plans may come from JSON or an LLM
    checkOptionNames(entry, ["default", "tables", "allowNewTriggers"], `resolutions["${id}"]`);
    if (entry?.default !== undefined) mergeSide(entry.default, "back");
    if (entry?.tables !== undefined && (typeof entry.tables !== "object" || entry.tables === null || Array.isArray(entry.tables))) throw new LibraryError("INVALID_ARGUMENT", `tables must be an object { table: choice } (instance "${id}").`, id);
    for (const [table, choice] of Object.entries(entry?.tables ?? {})) {
      if (typeof choice === "object" && choice !== null) {
        checkOptionNames(choice, ["rows"], `The resolution of "${table}"`);
        if (Array.isArray(choice.rows)) for (const r of choice.rows) {
          if (r === undefined) throw new LibraryError("INVALID_ARGUMENT", `A row choice of "${table}" must be { pk, take }.`, id);
          checkOptionNames(r, ["pk", "take"], `A row choice of "${table}"`);
        }
      }
      if (typeof choice === "string") mergeSide(choice, "back");
      else if (!Array.isArray(choice?.rows)) throw new LibraryError("INVALID_ARGUMENT", `A table resolution must be "sandbox", "source" or { rows: [...] } (instance "${id}").`, id);
      else for (const r of choice.rows) mergeSide(r.take, "back");
    }
  }
}

/**
 * Apply `plan` and `force` to the data conflicts of the open transaction on `conn`. Precedence for a conflict:
 * explicit row choice, then the table choice, then the instance `default`, then `force` (= default "sandbox", D3b).
 * Anything left stays a reported conflict. Schema conflicts, primary key changes and constraint violations are never touched.
 */
/** Every trigger on the connection's main schema, as `name + NUL + sql`, taken before the merge (ISSUE G-3). */
export async function readTriggers(conn: Conn): Promise<Set<string>> {
  const rows = await conn.all("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger'");
  return new Set(rows.map((r) => `${String(r.name)}\u0000${String(r.sql)}`));
}

export async function applyResolutions(conn: Conn, instanceId: string, direction: Direction, force: boolean, plan: InstancePlan | undefined, triggersBefore: Set<string> = new Set()): Promise<void> {
  const fallback: Side | undefined = plan?.default ?? (force ? "sandbox" : undefined);
  if (plan === undefined && !force) return;
  await refuseUnknownTables(conn, instanceId, Object.keys(plan?.tables ?? {}));
  const conflicted = (await conn.all('SELECT "table" AS tbl FROM dolt_conflicts WHERE num_conflicts > 0 ORDER BY "table"')).map((r) => String(r.tbl));
  for (const table of conflicted) {
    const choice = own(plan?.tables, table);
    if (typeof choice === "object" && choice !== null) {
      if (plan?.allowNewTriggers !== true) await refuseNewTriggers(conn, instanceId, table, triggersBefore);
      await resolveRows(conn, instanceId, table, choice.rows, direction, fallback);
    }
    const side = typeof choice === "string" ? choice : fallback;
    if (side !== undefined) await resolveTable(conn, table, side, direction);
  }
  await verifyConstraints(conn, conflicted);
}

/**
 * DoltLite checks constraints when it merges, but not again when conflicts are resolved: a chosen row can break a UNIQUE index with a row
 * nobody saw. Check again once nothing is left to decide; what it finds is reported and blocks the merge like any violation.
 */
async function verifyConstraints(conn: Conn, resolved: string[]): Promise<void> {
  if (resolved.length === 0 || Number(await conn.scalar("SELECT count(*) FROM dolt_conflicts WHERE num_conflicts > 0")) > 0) return;
  await conn.scalar("SELECT dolt_verify_constraints()");
}

interface OpenConflict { table: string; cols: ColumnInfo[]; record: RowConflict; native: ConflictVersions }

/** Every data conflict of the open merge, as the record readConflicts would give and with its native values. */
async function openConflicts(conn: Conn, instanceId: string, direction: Direction): Promise<OpenConflict[]> {
  const out: OpenConflict[] = [];
  const side = direction === "back" ? "their" : "our";
  for (const t of await conn.all('SELECT "table" AS tbl FROM dolt_conflicts WHERE num_conflicts > 0 ORDER BY "table"')) {
    const table = String(t.tbl);
    const cols = await columnsOf(conn, table);
    const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    for (const row of await conn.all(`SELECT * FROM ${quoteIdent("dolt_conflicts_" + table)}`)) {
      out.push({ table, cols, native: splitConflictRow(row, side), record: toRecord(instanceId, table, pk, splitConflictRow(toJsonValue(row) as Row, side)) });
    }
  }
  return out;
}

/** Whether the open merge has exactly the conflicts in `known` (records of this instance). */
export async function conflictsMatch(conn: Conn, instanceId: string, direction: Direction, known: readonly RowConflict[]): Promise<boolean> {
  return sameConflicts((await openConflicts(conn, instanceId, direction)).map((c) => c.record), known);
}

/** Values as SQLite stores them: 5 and "5" differ, two BLOBs with the same bytes do not. */
function identical(a: unknown, b: unknown): boolean {
  return a === b || (a instanceof Uint8Array && b instanceof Uint8Array && valuesEqual(a, b));
}

/** The final row a decision asks for, in native values; null: no row. */
function decidedRow(c: OpenConflict, d: ConflictDecision): Row | null {
  const { base, sandbox, source } = c.native;
  if (d.take === "sandbox") return sandbox;
  if (d.take === "source") return source;
  if (sandbox === null || source === null) throw bad(`${c.record.conflictId} cannot be resolved per column: one side deleted the row.`);
  return Object.fromEntries(c.native.cols.map((name) => {
    const mine = sandbox[name];
    const theirs = source[name];
    const old = base === null ? null : base[name];
    const mineChanged = !identical(mine, old);
    const theirsChanged = !identical(theirs, old);
    const side = own(d.columns, name) ?? (mineChanged && theirsChanged && !identical(mine, theirs) ? undefined : mineChanged && !theirsChanged ? "sandbox" : "source");
    // two values that look the same in JSON (the text "5000000000000000000" and that integer): the caller could not see the conflict
    if (side === undefined) throw bad(`Column ${name} of ${c.record.conflictId} changed on both sides to values that look the same in JSON. Take the whole row ("sandbox" or "source").`);
    return [name, side === "sandbox" ? mine : theirs];
  }));
}

/**
 * Write the decisions about every conflict of the open merge. A table whose decisions all name one side is resolved by DoltLite itself
 * (no SQL runs, so no trigger fires and the order of the rows does not matter). In any other table each row starts as the source's
 * and the rows that must differ are written by primary key.
 */
export async function applyDecisions(conn: Conn, instanceId: string, direction: Direction, decisions: ReadonlyMap<string, ConflictDecision>): Promise<void> {
  const byTable = new Map<string, OpenConflict[]>();
  for (const c of await openConflicts(conn, instanceId, direction)) {
    const list = byTable.get(c.table);
    if (list === undefined) byTable.set(c.table, [c]);
    else list.push(c);
  }
  for (const [table, list] of byTable) {
    const decided = list.map((c) => ({ c, d: decisions.get(c.record.conflictId) as ConflictDecision }));
    if (decided.every(({ d }) => d.take === "sandbox")) {
      await resolveTable(conn, table, "sandbox", direction);
      continue;
    }
    const rows = decided.map(({ c, d }) => ({ c, row: decidedRow(c, d) })); // may refuse: before the first write
    await resolveTable(conn, table, "source", direction);
    for (const { c, row } of rows) await writeRow(conn, { table: c.table, cols: c.cols, label: c.record.conflictId }, c.native.source, row);
  }
  await verifyConstraints(conn, [...byTable.keys()]);
}

/** Turn the version of a row that is in the table (`current`) into `row`; null: no row. */
async function writeRow(conn: Conn, c: { table: string; cols: ColumnInfo[]; label: string }, current: Row | null, row: Row | null): Promise<void> {
  if (row === current) return;
  const pk = c.cols.filter((x) => x.pk > 0);
  if (pk.length === 0) throw bad(`"${c.table}" has no primary key, so its rows cannot be resolved one by one. Use a resolutions plan for that table.`);
  const table = quoteIdent(c.table);
  const where = pk.map((x) => `${quoteIdent(x.name)} = ?`).join(" AND ");
  const key = pk.map((x) => ((current ?? row) as Row)[x.name]);
  const writable = c.cols.filter((x) => x.hidden === 0);
  let sql: string;
  let params: unknown[];
  if (row === null) {
    sql = `DELETE FROM ${table} WHERE ${where}`;
    params = key;
  } else if (current === null) {
    sql = `INSERT INTO ${table} (${writable.map((x) => quoteIdent(x.name)).join(", ")}) VALUES (${writable.map(() => "?").join(", ")})`;
    params = writable.map((x) => row[x.name]);
  } else {
    const changed = writable.filter((x) => x.pk === 0 && !identical(row[x.name], current[x.name]));
    if (changed.length === 0) return;
    sql = `UPDATE ${table} SET ${changed.map((x) => `${quoteIdent(x.name)} = ?`).join(", ")} WHERE ${where}`;
    params = [...changed.map((x) => row[x.name]), ...key];
  }
  const { changes } = await conn.run(sql, params);
  if (Number(changes) !== 1) throw new Error(`The decided row ${c.label} could not be written (${String(changes)} rows changed).`);
}

/** A plan entry for a table that does not exist would silently resolve nothing, and the default would decide instead (ISSUE R-1). */
async function refuseUnknownTables(conn: Conn, instanceId: string, named: string[]): Promise<void> {
  if (named.length === 0) return;
  const tables = (await conn.all("SELECT name FROM main.sqlite_master WHERE type = 'table'")).map((r) => String(r.name));
  for (const name of named) {
    if (tables.includes(name)) continue;
    const near = tables.find((t) => t.toLowerCase() === name.toLowerCase());
    throw new LibraryError(
      "INVALID_ARGUMENT",
      `resolutions for "${instanceId}" name the table "${name}", which does not exist${near === undefined ? "" : ` (did you mean "${near}"?)`}. Nothing was resolved.`,
      instanceId
    );
  }
}

/** Row-level resolution fires the table's triggers; refuse when the merge brought in a trigger on it (ISSUE G-3). */
async function refuseNewTriggers(conn: Conn, instanceId: string, table: string, before: Set<string>): Promise<void> {
  const rows = await conn.all("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE", [table]);
  const added = rows.filter((r) => !before.has(`${String(r.name)}\u0000${String(r.sql)}`)).map((r) => String(r.name));
  if (added.length > 0) {
    throw new LibraryError(
      "NOT_ALLOWED_IN_WORKSPACE",
      `Row-level resolution of "${table}" would fire trigger(s) this merge brings in (${added.join(", ")}), which could change rows no report showed. ` +
        `Review them, then pass allowNewTriggers: true for "${instanceId}", or resolve "${table}" as a whole table ("sandbox" or "source").`,
      instanceId
    );
  }
}

async function resolveTable(conn: Conn, table: string, side: Side, direction: Direction): Promise<void> {
  const flag = mergeSide(side, direction) === "ours" ? "--ours" : "--theirs";
  const remaining = Number(await conn.scalar('SELECT num_conflicts FROM dolt_conflicts WHERE "table" = ?', [table]) ?? 0);
  if (remaining === 0) return; // all rows were resolved one by one
  await conn.scalar(`SELECT dolt_conflicts_resolve('${flag}', ?)`, [table]);
}

interface ColumnInfo { name: string; pk: number; hidden: number }

async function columnsOf(conn: Conn, table: string): Promise<ColumnInfo[]> {
  const rows = await conn.all(`PRAGMA table_xinfo(${quoteIdent(table)})`);
  return rows.map((r) => ({ name: String(r.name), pk: Number(r.pk), hidden: Number(r.hidden) }));
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
  if (typeof a === "bigint" || typeof b === "bigint") {
    if (typeof a === "object" || typeof b === "object" || a === null || b === null) return false;
    try { return BigInt(a as bigint | number | string) === BigInt(b as bigint | number | string); } catch { return false; }
  }
  return a === b;
}

/**
 * Row-level resolution (D30). The conflict table has, in order: from_root_ish, n base_ columns, n our_ columns, our_diff_type,
 * n their_ columns, their_diff_type, dolt_conflict_id. Columns are matched to the base table by position, so DoltLite's numeric
 * suffixes (`our_diff_type_1`) do not matter. Only DELETE is supported on conflict tables. `fallback` settles the rows no choice names.
 */
async function resolveRows(conn: Conn, instanceId: string, table: string, choices: RowChoice[], direction: Direction, fallback: Side | undefined): Promise<void> {
  const cols = await columnsOf(conn, table);
  const n = cols.length;
  const pkCols = cols.map((c, i) => ({ ...c, i })).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  if (pkCols.length === 0) {
    throw new LibraryError("INVALID_ARGUMENT", `Row-level resolution is not supported for "${table}": it has no primary key. Use a table-level choice ("sandbox" or "source").`, instanceId);
  }
  const conflictName = "dolt_conflicts_" + table;
  const names = (await columnsOf(conn, conflictName)).map((c) => c.name);
  if (names.length !== 3 * n + 4) {
    throw new LibraryError("INVALID_ARGUMENT", `Cannot map the columns of ${conflictName} to "${table}" (${names.length} columns for ${n} table columns).`, instanceId);
  }
  const sandboxIs = direction === "back" ? "their" : "our";
  const rows = (await conn.all(`SELECT * FROM ${quoteIdent(conflictName)}`)).map((r) => {
    const v = splitConflictRow(r, sandboxIs);
    const some = (v.sandbox ?? v.source ?? v.base) as Row;
    return { v, key: pkCols.map((c) => some[c.name]), id: r[names[3 * n + 3] as string] };
  });
  type Found = (typeof rows)[number];
  const byKey = new Map<string, Found[]>(); // equal keys have equal text; the exact comparison follows
  for (const r of rows) {
    const text = keyText(r.key);
    const same = byKey.get(text);
    if (same === undefined) byKey.set(text, [r]);
    else same.push(r);
  }
  const matched = new Map<Found, RowChoice>();
  for (const choice of choices) {
    const given = Object.keys(choice.pk ?? {});
    if (given.length !== pkCols.length || !pkCols.every((c) => given.includes(c.name))) {
      throw new LibraryError("INVALID_ARGUMENT", `The pk of a row choice for "${table}" must have exactly the primary key columns: ${pkCols.map((c) => c.name).join(", ")}.`, instanceId);
    }
    const wanted = pkCols.map((c) => choice.pk[c.name]);
    const isIt = (r: Found): boolean => r.key.every((k, i) => valuesEqual(k, wanted[i]));
    const row = byKey.get(keyText(wanted))?.find(isIt) ?? rows.find(isIt);
    if (row === undefined) throw new LibraryError("INVALID_ARGUMENT", `The row ${JSON.stringify(choice.pk, (_k, v) => (typeof v === "bigint" ? v.toString() : v))} of "${table}" has no conflict.`, instanceId);
    if (matched.has(row)) throw new LibraryError("INVALID_ARGUMENT", `The same conflicting row of "${table}" is named twice in the resolutions.`, instanceId);
    matched.set(row, choice);
  }

  // The rows start as one side's version: the merge leaves "ours". When nothing stays undecided the whole list is settled at once with
  // the side of the unnamed rows, because deleting conflicts one by one makes DoltLite write the whole list again each time.
  const rest: Side | undefined = matched.size === rows.length ? "source" : fallback;
  const start: Side = rest ?? (direction === "back" ? "source" : "sandbox");
  if (rest !== undefined) await resolveTable(conn, table, rest, direction);
  for (const [row, choice] of matched) {
    await writeRow(conn, { table, cols, label: JSON.stringify(row.key, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) }, row.v[start], row.v[choice.take]);
    if (rest === undefined) await conn.run(`DELETE FROM ${quoteIdent(conflictName)} WHERE dolt_conflict_id = ?`, [row.id]);
  }
}

/** A text that is the same for key values that `valuesEqual` calls equal (5, 5n and "5"). */
function keyText(key: unknown[]): string {
  return JSON.stringify(key.map((v) => (v instanceof Uint8Array ? `x${Buffer.from(v).toString("hex")}` : v === null ? null : String(v))));
}
