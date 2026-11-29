// Resolution plans (spec 6.3 "Resolution mapping", D3a, D3b, D30). Runs inside the prepare transaction.
import { LibraryError } from "../errors.js";
import type { Conn, Row } from "../internal/connection.js";
import { quoteIdent } from "../internal/sql.js";
import type { ResolutionPlan, RowChoice, Side } from "../types.js";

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
  if (typeof plan !== "object" || plan === null) throw new LibraryError("INVALID_ARGUMENT", "resolutions must be an object.");
  for (const id of Object.keys(plan)) {
    if (!instanceIds.includes(id)) throw new LibraryError("INVALID_ARGUMENT", `resolutions names the instance "${id}", which is not attached.`, id);
    const entry = plan[id];
    if (entry?.default !== undefined) mergeSide(entry.default, "back");
    for (const choice of Object.values(entry?.tables ?? {})) {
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
    const choice = plan?.tables?.[table];
    if (typeof choice === "object" && choice !== null) {
      if (plan?.allowNewTriggers !== true) await refuseNewTriggers(conn, instanceId, table, triggersBefore);
      await resolveRows(conn, instanceId, table, choice.rows, direction);
    }
    const side = typeof choice === "string" ? choice : fallback;
    if (side !== undefined) await resolveTable(conn, table, side, direction);
  }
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
 * suffixes (`our_diff_type_1`) do not matter. Only DELETE is supported on conflict tables.
 */
async function resolveRows(conn: Conn, instanceId: string, table: string, choices: RowChoice[], direction: Direction): Promise<void> {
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
  const at = (row: Row, index: number) => row[names[index] as string];
  const base = (row: Row, i: number) => at(row, 1 + i);
  const ours = (row: Row, i: number) => at(row, 1 + n + i);
  const theirs = (row: Row, i: number) => at(row, 2 + 2 * n + i);
  const ourType = (row: Row) => at(row, 1 + 2 * n);
  const theirType = (row: Row) => at(row, 2 + 3 * n);
  const conflictId = (row: Row) => at(row, 3 * n + 3);
  const keyOf = (row: Row, i: number) => ours(row, i) ?? theirs(row, i) ?? base(row, i);

  const rows = await conn.all(`SELECT * FROM ${quoteIdent(conflictName)}`);
  const matched = new Map<Row, RowChoice>();
  for (const choice of choices) {
    const given = Object.keys(choice.pk ?? {});
    if (given.length !== pkCols.length || !pkCols.every((c) => given.includes(c.name))) {
      throw new LibraryError("INVALID_ARGUMENT", `The pk of a row choice for "${table}" must have exactly the primary key columns: ${pkCols.map((c) => c.name).join(", ")}.`, instanceId);
    }
    const row = rows.find((r) => pkCols.every((c) => valuesEqual(keyOf(r, c.i), choice.pk[c.name])));
    if (row === undefined) throw new LibraryError("INVALID_ARGUMENT", `The row ${JSON.stringify(choice.pk, (_k, v) => (typeof v === "bigint" ? v.toString() : v))} of "${table}" has no conflict.`, instanceId);
    if (matched.has(row)) throw new LibraryError("INVALID_ARGUMENT", `The same conflicting row of "${table}" is named twice in the resolutions.`, instanceId);
    matched.set(row, choice);
  }

  const writable = cols.map((c, i) => ({ ...c, i })).filter((c) => c.hidden === 0);
  for (const [row, choice] of matched) {
    if (mergeSide(choice.take, direction) === "theirs") {
      const pkValues = pkCols.map((c) => keyOf(row, c.i));
      const where = pkCols.map((c) => `${quoteIdent(c.name)} = ?`).join(" AND ");
      if (theirType(row) === "removed") {
        await conn.run(`DELETE FROM ${quoteIdent(table)} WHERE ${where}`, pkValues);
      } else if (ourType(row) === "removed") {
        await conn.run(
          `INSERT INTO ${quoteIdent(table)}(${writable.map((c) => quoteIdent(c.name)).join(", ")}) VALUES (${writable.map(() => "?").join(", ")})`,
          writable.map((c) => theirs(row, c.i))
        );
      } else {
        const setCols = writable.filter((c) => c.pk === 0);
        if (setCols.length > 0) {
          await conn.run(`UPDATE ${quoteIdent(table)} SET ${setCols.map((c) => `${quoteIdent(c.name)} = ?`).join(", ")} WHERE ${where}`, [...setCols.map((c) => theirs(row, c.i)), ...pkValues]);
        }
      }
    }
    await conn.run(`DELETE FROM ${quoteIdent(conflictName)} WHERE dolt_conflict_id = ?`, [conflictId(row)]);
  }
}
