// The read direction: rows to objects.
import { MapperError } from "./errors.js";
import type { ComposeResult, EntityDef, Key, Mapping, ReadContext, Row, RowsBySource, RowTarget, Snapshot } from "./types.js";
import { cloneTarget, hasUnset, keyString, pick } from "./util.js";
import { collect } from "./walk.js";

/**
 * Build the objects of a mapping from rows. Rows can come from anywhere (a database query, another database, a JSON file); the
 * mapper only sees arrays of plain rows. Entities are read in declaration order, so parents come before children and
 * references before the entities that look them up. Returns the objects of every root entity, and a snapshot of the rows
 * they stand for, which `diff` later compares the edited objects with.
 */
export function compose<T extends Record<string, unknown[]> = Record<string, unknown[]>>(mapping: Mapping, rowsBySource: RowsBySource): ComposeResult<T> {
  const identity = new Map<string, unknown>();
  const indexes = new Map<string, Map<string, Row>>();
  const lookupKeys: Record<string, readonly string[]> = {};
  for (const [name, def] of Object.entries(mapping.sources)) lookupKeys[name] = def.key;
  for (const name of mapping.names) {
    const def = mapping.entities[name] as EntityDef;
    lookupKeys[def.source] ??= def.key;
  }

  const rowsOf = (source: string, entity?: string): readonly Row[] => {
    const rows = rowsBySource[source];
    if (rows === undefined) throw new MapperError("MISSING_SOURCE", `No rows were given for source "${source}".`, entity);
    return rows;
  };
  const lookup = (source: string, key: Key): Row | undefined => {
    let index = indexes.get(source);
    if (index === undefined) {
      const cols = lookupKeys[source];
      if (cols === undefined) throw new MapperError("MISSING_SOURCE", `Source "${source}" has no declared key columns: add it to the mapping's sources.`);
      index = new Map(rowsOf(source).map((r) => [keyString(pick(r, cols)), r] as const));
      indexes.set(source, index);
    }
    return index.get(keyString(key));
  };
  const ref = <V>(entity: string, key: Key): V | undefined => identity.get(`${entity}|${keyString(key)}`) as V | undefined;

  const roots: Record<string, unknown[]> = {};
  for (const r of mapping.rootNames) roots[r] = [];

  const build = (name: string, def: EntityDef, row: Row, ctx: ReadContext): unknown => {
    if (def.fromRow !== undefined) return def.fromRow(row, ctx);
    const props: Record<string, unknown> = {};
    for (const [prop, f] of Object.entries(def.fields ?? {})) {
      const column = typeof f === "string" ? f : f.column;
      if (!(column in row)) throw new MapperError("INVALID_VALUE", `Source "${def.source}" has no column "${column}" (needed by entity "${name}").`, name);
      const value = row[column];
      props[prop] = typeof f !== "string" && f.converter !== undefined ? f.converter.read(value) : value;
    }
    return def.create !== undefined ? def.create(props, ctx) : props;
  };

  for (const name of mapping.names) {
    const def = mapping.entities[name] as EntityDef;
    const ctx: ReadContext = { entity: name, source: def.source, lookup, ref };
    const policy = def.orphans ?? "error";
    for (const row of rowsOf(def.source, name)) {
      if (def.link !== undefined) {
        const link = def.link;
        const side = (s: typeof link.left): unknown => {
          const k: Key = {};
          for (const [linkCol, keyCol] of Object.entries(s.foreignKey)) k[keyCol] = row[linkCol];
          return ref(s.entity, k);
        };
        const l = side(link.left);
        const r = side(link.right);
        if (l === undefined || r === undefined) {
          if (policy === "skip") continue;
          throw new MapperError("ORPHAN_ROW", `Link "${name}": a row points to an object of "${l === undefined ? link.left.entity : link.right.entity}" that was not read.`, name);
        }
        link.attach(l, r);
        continue;
      }

      const key = pick(row, def.key);
      if (hasUnset(key)) throw new MapperError("MISSING_KEY", `A row of source "${def.source}" has no value for its key (${def.key.join(", ")}).`, name);
      const id = `${name}|${keyString(key)}`;
      if (identity.has(id)) throw new MapperError("DUPLICATE_ROW", `Source "${def.source}" has two rows with the key ${keyString(key)}.`, name);

      let parentObj: unknown;
      if (def.parent !== undefined) {
        const pk: Key = {};
        for (const [childCol, parentCol] of Object.entries(def.parent.foreignKey)) pk[parentCol] = row[childCol];
        parentObj = ref(def.parent.entity, pk);
        if (parentObj === undefined) {
          if (policy === "skip") continue; // the parent is not part of this view (a subset hides it)
          throw new MapperError("ORPHAN_ROW", `A row of "${name}" (key ${keyString(key)}) belongs to a "${def.parent.entity}" that was not read. Set orphans: "skip" if a subset hides it on purpose.`, name);
        }
      }
      const obj = build(name, def, row, ctx);
      identity.set(id, obj);
      if (def.parent !== undefined) def.attach?.(parentObj, obj);
      else if (def.reference !== true) (roots[name] as unknown[]).push(obj);
    }
  }

  const rows = collect(mapping, roots, { baseline: new Map(), validate: false }); // validate runs in diff, not while loading (ISSUE X-1)
  const frozen = new Map<string, RowTarget>();
  for (const [id, rt] of rows) frozen.set(id, cloneTarget(rt));
  const snapshot: Snapshot = { rows: frozen };
  const byEntity = new Map<string, unknown[]>();
  for (const [id, obj] of identity) {
    const entity = id.slice(0, id.indexOf("|"));
    const list = byEntity.get(entity) ?? [];
    list.push(obj);
    byEntity.set(entity, list);
  }
  return {
    roots: roots as T,
    snapshot,
    lookup: <V>(entity: string, key: Key): V | undefined => {
      if (!(entity in mapping.entities)) throw new MapperError("INVALID_MAPPING", `The mapping has no entity "${entity}".`, entity);
      return ref<V>(entity, key);
    },
    objectsOf: <V>(entity: string): V[] => {
      if (!(entity in mapping.entities)) throw new MapperError("INVALID_MAPPING", `The mapping has no entity "${entity}".`, entity);
      return [...(byEntity.get(entity) ?? [])] as V[];
    }
  };
}
