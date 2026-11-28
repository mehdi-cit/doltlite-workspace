// Loading both graphs from the sandbox and turning edited graphs into one change set.
import {
  compose, dependenciesOf, diff, merge, order, rowsInserted, toSql,
  ChangeSetConflictError, emptyChangeSet, type ChangeSet, type RowTarget, type Snapshot, type TableDependency
} from "doltlite-workspace/mapper";
import type { Item, PurchaseOrder, Supplier, Tag, Warehouse } from "./domain.ts";
import { MAPPINGS, importMapping, procurementMapping, stockMapping, warehouseListMapping, type PriceItem, type WarehouseEntry } from "./mappings.ts";
import { readAll, type Reader, type Snapshotted } from "./sources.ts";
import { T } from "./tables.ts";

export interface Graphs {
  rows: Snapshotted;
  a: { roots: { supplier: Supplier[] }; snapshot: Snapshot; lookup: <V>(entity: string, key: Record<string, unknown>) => V | undefined };
  b: { roots: { item: Item[]; tag: Tag[]; warehouse: Warehouse[] }; snapshot: Snapshot };
  /** own indexes: compose returns roots only */
  items: Map<number, Item>;
  tags: Map<number, Tag>;
  warehouses: Map<string, Warehouse>;
  suppliers: Map<string, Supplier>;
  orders: Map<number, PurchaseOrder>;
}

export function indexGraphs(g: Omit<Graphs, "items" | "tags" | "warehouses" | "suppliers" | "orders">): Graphs {
  const orders = new Map<number, PurchaseOrder>();
  for (const s of g.a.roots.supplier) for (const o of s.orders.values()) if (o.id !== undefined) orders.set(o.id, o);
  return {
    ...g,
    items: new Map(g.b.roots.item.filter((i) => i.id !== undefined).map((i) => [i.id as number, i])),
    tags: new Map(g.b.roots.tag.filter((t) => t.id !== undefined).map((t) => [t.id as number, t])),
    warehouses: new Map(g.b.roots.warehouse.map((w) => [w.id, w])),
    suppliers: new Map(g.a.roots.supplier.filter((s) => s.id !== undefined).map((s) => [s.id as string, s])),
    orders
  };
}

/** Read the sandbox and compose both graphs with fresh snapshots. Call it again after every sync (GUIDE 7.9, step 4). */
export async function loadGraphs(reader: Reader): Promise<Graphs> {
  const rows = await readAll(reader);
  const a = compose<{ supplier: Supplier[] }>(procurementMapping, rows.procurement);
  const b = compose<{ item: Item[]; tag: Tag[]; warehouse: Warehouse[] }>(stockMapping, rows.stock);
  return indexGraphs({ rows, a, b });
}

/** Cross-database dependencies the mappings cannot know (GUIDE 10): rows that point into other files or other mappings. */
export const EXTRA_DEPENDENCIES: TableDependency[] = [
  { table: T.lines, after: T.items },
  { table: T.stock, after: T.items },
  { table: T.orders, after: T.suppliers }
];

export interface Extras {
  /** the price feed (an import of objects that never came from a database) */
  feed?: readonly PriceItem[];
  /** a second feed that may contradict the first changes: merge refuses it, nothing of it is written */
  secondFeed?: readonly PriceItem[];
  /** a complete master list of warehouses (scope "complete") */
  warehouses?: readonly WarehouseEntry[];
}

export interface Refused { what: string; table: unknown; key: unknown }
export interface ChangeParts { b: ChangeSet; imported: ChangeSet; a: ChangeSet; list: ChangeSet; all: ChangeSet; refused: Refused[] }

/** diff graph B first (new items get their ids), then the import, then graph A (its new line points at B's new Item object). */
export function changesOf(g: Graphs, extras: Extras = {}): ChangeParts {
  const b = diff(stockMapping, g.b.snapshot, g.b.roots);
  const itemTargets: RowTarget[] = g.rows.itemRows.map((r) => ({ target: T.items, key: { id: r.id }, row: r }));
  const feed = extras.feed ?? [];
  const imported = feed.length === 0
    ? emptyChangeSet()
    : diff(importMapping, undefined, { priceItem: [...feed] }, { existing: itemTargets, known: rowsInserted(b) });
  const a = diff(procurementMapping, g.a.snapshot, g.a.roots, { known: [...g.rows.knownA] });
  const whTargets: RowTarget[] = g.rows.warehouseRows.map((r) => ({ target: T.warehouses, key: { id: r.id }, row: r }));
  const list = extras.warehouses === undefined
    ? emptyChangeSet()
    : diff(warehouseListMapping, undefined, { entry: [...extras.warehouses] }, { existing: whTargets, scope: "complete" });
  let all = merge([b, imported, a, list]);
  const refused: Refused[] = [];
  if (extras.secondFeed !== undefined && extras.secondFeed.length > 0) {
    const second = diff(importMapping, undefined, { priceItem: [...extras.secondFeed] }, { existing: itemTargets, known: rowsInserted(b) });
    try {
      all = merge([all, second]);
    } catch (error) {
      if (!(error instanceof ChangeSetConflictError)) throw error;
      refused.push({ what: "second price feed", table: `${error.db}.${error.table}`, key: error.key });   // refuse that feed; the rest continues
    }
  }
  return { b, imported, a, list, all, refused };
}

/** The write order as SQL statements: `order()` plus items deletes first (a unique sku may move to another id, GUIDE 8.D). */
export function statementsOf(cs: ChangeSet): ReturnType<typeof toSql> {
  const steps = order(cs, MAPPINGS, EXTRA_DEPENDENCIES);
  const first = steps.filter((s) => s.op === "delete" && s.db === T.items.db && s.table === T.items.table);
  return toSql([...first, ...steps.filter((s) => !first.includes(s))]);
}

export function describeWriteOrder(): string[] {
  return [...dependenciesOf(MAPPINGS), ...EXTRA_DEPENDENCIES].map((d) => `${d.table.db}.${d.table.table} after ${d.after.db}.${d.after.table}`);
}

export interface Executor { executeInstance(id: string, sql: string, params?: unknown[]): Promise<unknown> }

export async function writeChangeSet(exec: Executor, cs: ChangeSet): Promise<number> {
  const statements = statementsOf(cs);
  for (const s of statements) await exec.executeInstance(s.db, s.sql, s.params);
  return statements.length;
}
