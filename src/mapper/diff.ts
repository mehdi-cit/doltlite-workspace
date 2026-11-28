// The write direction: edited objects to a ChangeSet.
import type { ChangeSet, DiffOptions, Key, Mapping, Row, RowTarget, Snapshot, TableChange } from "./types.js";
import { cloneRow, cloneTarget, cloneValue, compareStrings, keyString, rowId, valuesEqual } from "./util.js";
import { collect } from "./walk.js";

const cloneKey = (k: Key): Key => Object.fromEntries(Object.entries(k).map(([c, v]) => [c, cloneValue(v)]));

/**
 * Compare the objects as they are now with what was read (the snapshot from `compose`), or with the rows given as `existing`
 * (objects that never came from a database: an import). The comparison is on rows, not on objects: whatever `toRows` (or the
 * declarative fields) produces now is compared with what it produced when the objects were read. So getters, methods, computed
 * fields and private state never reach the database unless the mapping writes them.
 * - an object whose row is unknown becomes an insert, with all its columns;
 * - a known row whose columns changed becomes an update with only the changed columns;
 * - a row whose object was removed is deleted (with a snapshot, or `scope: "complete"`).
 */
export function diff(mapping: Mapping, snapshot: Snapshot | undefined, roots: Record<string, unknown[]>, options: DiffOptions = {}): ChangeSet {
  const baseline = new Map<string, RowTarget>();
  if (snapshot !== undefined) for (const [id, rt] of snapshot.rows) baseline.set(id, rt);
  else for (const rt of options.existing ?? []) baseline.set(rowId(rt), cloneTarget(rt));

  const current = collect(mapping, roots, { baseline, known: options.known ?? [] });
  const tables = new Map<string, TableChange>();
  const tableFor = (rt: RowTarget): TableChange => {
    const id = `${rt.target.db}|${rt.target.table}`;
    let t = tables.get(id);
    if (t === undefined) {
      t = { db: rt.target.db, table: rt.target.table, keyColumns: Object.keys(rt.key), inserts: [], updates: [], deletes: [] };
      tables.set(id, t);
    }
    return t;
  };

  for (const [id, rt] of current) {
    const base = baseline.get(id);
    if (base === undefined) {
      tableFor(rt).inserts.push(cloneRow(rt.row));
      continue;
    }
    const set: Row = {};
    for (const [column, value] of Object.entries(rt.row)) {
      if (column in rt.key) continue; // a key never changes: it is what identifies the row
      if (!(column in base.row) || !valuesEqual(base.row[column], value)) set[column] = cloneValue(value);
    }
    if (Object.keys(set).length > 0) tableFor(rt).updates.push({ key: cloneKey(rt.key), set });
  }

  if (snapshot !== undefined || options.scope === "complete") {
    for (const [id, base] of baseline) if (!current.has(id)) tableFor(base).deletes.push(cloneKey(base.key));
  }

  const result: TableChange[] = [];
  for (const t of [...tables.values()].sort((a, b) => compareStrings(`${a.db}|${a.table}`, `${b.db}|${b.table}`))) {
    t.inserts.sort((a, b) => compareStrings(keyString(Object.fromEntries(t.keyColumns.map((c) => [c, a[c]]))), keyString(Object.fromEntries(t.keyColumns.map((c) => [c, b[c]])))));
    t.updates.sort((a, b) => compareStrings(keyString(a.key), keyString(b.key)));
    t.deletes.sort((a, b) => compareStrings(keyString(a), keyString(b)));
    if (t.inserts.length > 0 || t.updates.length > 0 || t.deletes.length > 0) result.push(t);
  }
  return { version: 1, tables: result };
}
