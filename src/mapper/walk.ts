// The one walk over an object graph that turns objects into rows. compose uses it to take the snapshot, diff to find what is now.
import { MapperError } from "./errors.js";
import type { EntityDef, Key, Mapping, Row, RowTarget, TableRef, WriteContext } from "./types.js";
import { cloneTarget, hasUnset, keyString, pick, rowId, rowsEqual, valuesEqual } from "./util.js";

export interface WalkEnv {
  /** Rows known before the walk: the snapshot, or the `existing` rows of an import. */
  baseline: ReadonlyMap<string, RowTarget>;
  /** Rows that exist but are not owned: seen by the write context only. */
  known?: readonly RowTarget[];
  /** Run the mappings' `validate` callbacks (default true). `compose` turns them off: stored rows that break a rule must still load (ISSUE X-1). */
  validate?: boolean;
}

/** Turn the objects of every root entity into the rows they stand for, keyed by `db|table|key`. */
export function collect(mapping: Mapping, roots: Record<string, unknown[]>, env: WalkEnv): Map<string, RowTarget> {
  const out = new Map<string, RowTarget>();
  const keys = new Map<unknown, Key>();
  const visited = new Map<string, unknown[]>();
  const counters = new Map<string, number>();

  const tableRows = (db: string, table: string): RowTarget[] => {
    const seen = new Map<string, RowTarget>();
    for (const rt of env.known ?? []) if (rt.target.db === db && rt.target.table === table) seen.set(rowId(rt), rt);
    // a row both known and collected counts once; the collected one wins
    for (const [id, rt] of env.baseline) if (rt.target.db === db && rt.target.table === table) seen.set(id, rt);
    for (const [id, rt] of out) if (rt.target.db === db && rt.target.table === table) seen.set(id, rt);
    return [...seen.values()];
  };
  const num = (v: unknown): number | undefined => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined);

  const makeContext = (entity: string, parent: unknown, parentKey: Key | undefined): WriteContext => ({
    entity,
    parent,
    parentKey,
    find: (db, table, match) => {
      const hit = tableRows(db, table).find((rt) => Object.entries(match).every(([c, v]) => valuesEqual(rt.row[c], v)));
      return hit === undefined ? undefined : { ...hit.row };
    },
    nextInt: (db, table, column) => {
      const id = `${db}|${table}|${column}`;
      let max = counters.get(id) ?? 0;
      for (const rt of tableRows(db, table)) {
        const v = num(rt.row[column] ?? rt.key[column]);
        if (v !== undefined && v > max) max = v;
      }
      counters.set(id, max + 1);
      return max + 1;
    },
    existingKeys: (db, table) => tableRows(db, table).map((rt) => ({ ...rt.key }))
  });

  const add = (entity: string, rt: RowTarget): void => {
    const id = rowId(rt);
    const prev = out.get(id);
    if (prev === undefined) {
      out.set(id, rt);
    } else if (!rowsEqual(prev.row, rt.row)) {
      throw new MapperError("DUPLICATE_ROW", `Entity "${entity}" produced two different rows for ${rt.target.table} ${keyString(rt.key)} (an object reachable from two parents, or two objects with the same key).`, entity);
    }
  };

  const produce = (name: string, def: EntityDef, obj: unknown, ctx: WriteContext): RowTarget[] => {
    if (def.toRows !== undefined) return def.toRows(obj, ctx).map(cloneTarget);
    if (def.fields !== undefined && def.target !== undefined) {
      const row: Row = {};
      for (const [prop, f] of Object.entries(def.fields)) {
        const column = typeof f === "string" ? f : f.column;
        const value = (obj as Record<string, unknown>)[prop];
        row[column] = typeof f !== "string" && f.converter !== undefined && value !== undefined && value !== null ? f.converter.write(value) : value;
      }
      return [cloneTarget({ target: def.target, key: pick(row, def.targetKey ?? def.key), row })];
    }
    throw new MapperError("INVALID_MAPPING", `Entity "${name}" cannot be written: it has no toRows and no fields with a target.`, name);
  };

  const visit = (name: string, obj: unknown, parent: unknown, parentKey: Key | undefined): void => {
    const def = mapping.entities[name] as EntityDef;
    const ctx = makeContext(name, parent, parentKey);
    if (env.validate !== false) def.validate?.(obj, ctx);
    // rows of this object, with the foreign keys of a child filled from its parent unless the mapping set them
    const rowsOf = (): RowTarget[] => {
      const made = produce(name, def, obj, ctx);
      const head = made[0];
      if (def.parent !== undefined && parentKey !== undefined && head !== undefined) {
        for (const [childCol, parentCol] of Object.entries(def.parent.foreignKey)) {
          if (head.row[childCol] === undefined) head.row[childCol] = parentKey[parentCol];
          if (childCol in head.key && head.key[childCol] === undefined) head.key[childCol] = head.row[childCol];
        }
      }
      for (const rt of made) for (const [c, v] of Object.entries(rt.key)) if (v === undefined && rt.row[c] !== undefined) rt.key[c] = rt.row[c];
      return made;
    };
    let rts = rowsOf();
    const first = rts[0];

    // a new object has no key yet: ask for one
    let generated: Key | undefined;
    if (first !== undefined && hasUnset(first.key)) {
      if (def.newKey === undefined) throw new MapperError("MISSING_KEY", `An object of entity "${name}" has no key (${Object.keys(first.key).filter((c) => first.key[c] === undefined || first.key[c] === null).join(", ")}) and the mapping has no newKey.`, name);
      generated = def.newKey(obj, ctx);
      if (def.assignKey !== undefined) {
        def.assignKey(obj, generated);
        rts = rowsOf(); // the object now carries its key: its rows reflect it
      }
    }
    for (const rt of rts) {
      if (generated !== undefined) {
        for (const c of Object.keys(rt.key)) {
          if ((rt.key[c] === undefined || rt.key[c] === null) && generated[c] !== undefined) {
            rt.key[c] = generated[c];
            rt.row[c] = generated[c];
          }
        }
      }
      if (hasUnset(rt.key)) throw new MapperError("MISSING_KEY", `A row of ${rt.target.table} for entity "${name}" still has no key.`, name);
      for (const [c, v] of Object.entries(rt.row)) if (v === undefined) delete rt.row[c];
    }

    const head = rts[0];
    const base = def.keyOf !== undefined ? def.keyOf(obj) : head !== undefined ? pick(head.row, def.key) : {};
    const myKey: Key = { ...base, ...(generated ?? {}) };
    if (hasUnset(pick(myKey, def.key))) throw new MapperError("MISSING_KEY", `Cannot determine the key of an object of entity "${name}" (give the mapping keyOf).`, name);
    keys.set(obj, myKey);
    const list = visited.get(name) ?? [];
    list.push(obj);
    visited.set(name, list);
    for (const rt of rts) add(name, rt);

    for (const childName of mapping.childrenOf[name] ?? []) {
      const childDef = mapping.entities[childName] as EntityDef;
      for (const child of childDef.children?.(obj) ?? []) visit(childName, child, obj, myKey);
    }
  };

  for (const rootName of mapping.rootNames) for (const obj of roots[rootName] ?? []) visit(rootName, obj, undefined, undefined);

  // link tables: after every owned object has its key
  for (const linkName of mapping.linkNames) {
    const def = mapping.entities[linkName] as EntityDef;
    const link = def.link;
    const target = def.target as TableRef;
    if (link === undefined) continue;
    for (const left of visited.get(link.left.entity) ?? []) {
      const leftKey = keys.get(left) as Key;
      for (const right of link.pairs(left)) {
        const rightKey = keys.get(right);
        if (rightKey === undefined) {
          throw new MapperError("DANGLING_REFERENCE", `Link "${linkName}": an object of "${link.left.entity}" points to an object of "${link.right.entity}" that is not part of the graph (it was removed, or never belonged to it).`, linkName);
        }
        const row: Row = {};
        for (const [linkCol, keyCol] of Object.entries(link.left.foreignKey)) row[linkCol] = leftKey[keyCol];
        for (const [linkCol, keyCol] of Object.entries(link.right.foreignKey)) row[linkCol] = rightKey[keyCol];
        add(linkName, { target: { db: target.db, table: target.table }, key: pick(row, def.targetKey ?? def.key), row });
      }
    }
  }
  return out;
}
