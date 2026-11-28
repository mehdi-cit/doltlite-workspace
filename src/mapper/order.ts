// Put the operations of a change set in an order that is safe to apply: parents before children, children deleted first.
import { MapperError } from "./errors.js";
import type { ChangeSet, EntityDef, Mapping, Step, TableDependency, TableRef } from "./types.js";
import { compareStrings, keyString } from "./util.js";

const tid = (t: TableRef): string => `${t.db}|${t.table}`;

/** The tables an entity writes: `tables` (in dependency order), or its declarative `target`. */
function tablesOf(def: EntityDef): TableRef[] {
  return def.tables ?? (def.target !== undefined ? [def.target] : []);
}

/**
 * The order tables must be written in, read from the mappings: within an entity its `tables` in the order given, a child entity's
 * tables after its parent's, a link table after both ends. Add your own edges (for example a table that refers to another
 * database's table) with `order`'s third argument.
 */
export function dependenciesOf(mappings: readonly Mapping[]): TableDependency[] {
  const deps: TableDependency[] = [];
  for (const m of mappings) {
    for (const name of m.names) {
      const def = m.entities[name] as EntityDef;
      const own = tablesOf(def);
      for (let i = 1; i < own.length; i++) deps.push({ table: own[i] as TableRef, after: own[i - 1] as TableRef });
      const parents: string[] = def.parent !== undefined ? [def.parent.entity] : def.link !== undefined ? [def.link.left.entity, def.link.right.entity] : [];
      for (const p of parents) {
        for (const parentTable of tablesOf(m.entities[p] as EntityDef)) for (const t of own) deps.push({ table: t, after: parentTable });
      }
    }
  }
  return deps;
}

/**
 * Turn a change set into steps: all inserts (parent tables first), then all updates, then all deletes (child tables first).
 * `mappings` give the table dependencies; `extra` adds more. A cycle between tables is an error.
 */
export function order(cs: ChangeSet, mappings: readonly Mapping[], extra: readonly TableDependency[] = []): Step[] {
  const edges = [...dependenciesOf(mappings), ...extra].filter((e) => tid(e.table) !== tid(e.after));
  const ids = new Set<string>(cs.tables.map((t) => `${t.db}|${t.table}`));
  for (const e of edges) { ids.add(tid(e.table)); ids.add(tid(e.after)); }

  // Kahn's algorithm: repeatedly take the tables whose prerequisites are done; ties by name for a stable result
  const waiting = new Map<string, Set<string>>();
  for (const id of ids) waiting.set(id, new Set());
  for (const e of edges) (waiting.get(tid(e.table)) as Set<string>).add(tid(e.after));
  const rank = new Map<string, number>();
  let level = 0;
  while (waiting.size > 0) {
    const ready = [...waiting.entries()].filter(([, w]) => w.size === 0).map(([id]) => id).sort(compareStrings);
    if (ready.length === 0) {
      throw new MapperError("DEPENDENCY_CYCLE", `The tables depend on each other in a cycle: ${[...waiting.keys()].sort(compareStrings).join(", ")}.`);
    }
    for (const id of ready) {
      rank.set(id, level);
      waiting.delete(id);
    }
    for (const w of waiting.values()) for (const id of ready) w.delete(id);
    level++;
  }

  const byRank = [...cs.tables].sort((a, b) => (rank.get(`${a.db}|${a.table}`) as number) - (rank.get(`${b.db}|${b.table}`) as number) || compareStrings(`${a.db}|${a.table}`, `${b.db}|${b.table}`));
  const steps: Step[] = [];
  for (const t of byRank) for (const row of t.inserts) steps.push({ op: "insert", db: t.db, table: t.table, row });
  for (const t of byRank) for (const u of t.updates) steps.push({ op: "update", db: t.db, table: t.table, key: u.key, set: u.set });
  for (const t of [...byRank].reverse()) for (const key of [...t.deletes].sort((a, b) => compareStrings(keyString(b), keyString(a)))) steps.push({ op: "delete", db: t.db, table: t.table, key });
  return steps;
}
