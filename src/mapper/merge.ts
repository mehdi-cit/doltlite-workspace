// Combine the change sets of several graphs or imports into one, refusing contradictions.
import { ChangeSetConflictError } from "./errors.js";
import type { ChangeSet, Key, Row, TableChange } from "./types.js";
import { cloneRow, compareStrings, keyString, pick, rowsEqual, valuesEqual } from "./util.js";

interface Acc {
  db: string;
  table: string;
  keyColumns: string[];
  inserts: Map<string, Row>;
  updates: Map<string, { key: Key; set: Row }>;
  deletes: Map<string, Key>;
}

/**
 * Merge change sets. Identical edits coalesce into one. These are conflicts (`ChangeSetConflictError`): two different values for
 * the same column of the same row, an insert of a row another set inserts differently, updates or inserts of a row another set deletes,
 * an update of a row another set inserts. Nothing is ever resolved silently.
 */
export function merge(sets: readonly ChangeSet[]): ChangeSet {
  const acc = new Map<string, Acc>();
  for (const cs of sets) {
    for (const t of cs.tables) {
      const id = `${t.db}|${t.table}`;
      let a = acc.get(id);
      if (a === undefined) {
        a = { db: t.db, table: t.table, keyColumns: [...t.keyColumns], inserts: new Map(), updates: new Map(), deletes: new Map() };
        acc.set(id, a);
      } else if ([...a.keyColumns].sort().join() !== [...t.keyColumns].sort().join()) { // the same columns in any order (ISSUE X-6)
        throw new ChangeSetConflictError(`Table ${t.db}.${t.table}: the change sets identify its rows by different key columns (${a.keyColumns.join(", ")} and ${t.keyColumns.join(", ")}).`, t.table, {}, t.db);
      }
      add(a, t);
    }
  }
  const tables: TableChange[] = [...acc.values()]
    .sort((x, y) => compareStrings(`${x.db}|${x.table}`, `${y.db}|${y.table}`))
    .map((a) => ({
      db: a.db,
      table: a.table,
      keyColumns: a.keyColumns,
      inserts: [...a.inserts.entries()].sort(([x], [y]) => compareStrings(x, y)).map(([, r]) => r),
      updates: [...a.updates.entries()].sort(([x], [y]) => compareStrings(x, y)).map(([, u]) => u),
      deletes: [...a.deletes.entries()].sort(([x], [y]) => compareStrings(x, y)).map(([, k]) => k)
    }));
  return { version: 1, tables };
}

function add(a: Acc, t: TableChange): void {
  const conflict = (what: string, key: Key): never => {
    throw new ChangeSetConflictError(`Table ${a.db}.${a.table}, row ${keyString(key)}: ${what}`, a.table, key, a.db);
  };

  for (const row of t.inserts) {
    const key = pick(row, a.keyColumns);
    const id = keyString(key);
    const known = a.inserts.get(id);
    if (known !== undefined) {
      if (!rowsEqual(known, row)) conflict("two change sets insert this row with different values.", key);
      continue;
    }
    if (a.updates.has(id)) conflict("one change set inserts this row, another updates it.", key);
    if (a.deletes.has(id)) conflict("one change set inserts this row, another deletes it.", key);
    a.inserts.set(id, cloneRow(row));
  }

  for (const u of t.updates) {
    const id = keyString(u.key);
    if (a.deletes.has(id)) conflict("one change set updates this row, another deletes it.", u.key);
    if (a.inserts.has(id)) conflict("one change set updates this row, another inserts it.", u.key);
    const known = a.updates.get(id);
    if (known === undefined) {
      a.updates.set(id, { key: { ...u.key }, set: cloneRow(u.set) });
      continue;
    }
    for (const [column, value] of Object.entries(u.set)) {
      if (column in known.set && !valuesEqual(known.set[column], value)) conflict(`two change sets set the column ${column} to different values.`, u.key);
      known.set[column] = value;
    }
  }

  for (const key of t.deletes) {
    const id = keyString(key);
    if (a.inserts.has(id)) conflict("one change set deletes this row, another inserts it.", key);
    if (a.updates.has(id)) conflict("one change set deletes this row, another updates it.", key);
    if (!a.deletes.has(id)) a.deletes.set(id, { ...key });
  }
}
