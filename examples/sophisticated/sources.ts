// All reads, through the workspace only. Two subset queries on partners.db (GUIDE section 9).
import type { Row, RowTarget } from "doltlite-workspace/mapper";
import { T } from "./tables.ts";

export interface Reader {
  queryInstance(id: string, sql: string, params?: unknown[]): Promise<unknown[]>;
}

/** Q1: filters rows and columns (never reads payment terms, bank_ref, inactive suppliers). */
export const Q1_ACTIVE_SUPPLIERS = "SELECT id, display_name, rating FROM suppliers WHERE active = 1";
/** Q2: a join (main site of every active supplier; never reads `returns` sites). */
export const Q2_SUPPLIER_REGIONS =
  "SELECT s.supplier_id, s.region FROM supplier_sites s JOIN suppliers p ON p.id = s.supplier_id WHERE s.kind = 'main' AND p.active = 1";

export interface Snapshotted {
  /** rows for graph A (Procurement) */
  procurement: Record<string, Row[]>;
  /** rows for graph B (Stock) */
  stock: Record<string, Row[]>;
  /** the full `items` rows (also the `existing` rows of the import) */
  itemRows: Row[];
  /** ids of rows graph A cannot see (hidden suppliers' ids, orders of hidden suppliers): passed as `known` */
  knownA: RowTarget[];
  /** key columns that the cross-database rules need */
  warehouseRows: Row[];
}

const rows = async (ws: Reader, db: string, sql: string, params?: unknown[]): Promise<Row[]> => (await ws.queryInstance(db, sql, params)) as Row[];

/** Read every row set both graphs need, in parallel (GUIDE section 5). */
export async function readAll(ws: Reader): Promise<Snapshotted> {
  const [activeSuppliers, supplierRegions, supplierIds, orders, lines, items, tags, itemTags, warehouses, stock] = await Promise.all([
    rows(ws, "partners", Q1_ACTIVE_SUPPLIERS),
    rows(ws, "partners", Q2_SUPPLIER_REGIONS),
    rows(ws, "partners", "SELECT id FROM suppliers"),   // key column only: lets `known` hide nothing the app must not collide with
    rows(ws, "purchasing", "SELECT id, supplier_id, status, ordered_at, expected_at, erp_ref FROM purchase_orders ORDER BY id"),
    rows(ws, "purchasing", "SELECT po_id, line_no, item_id, qty, unit_cost_cents FROM po_lines ORDER BY po_id, line_no"),
    rows(ws, "inventory", "SELECT id, sku, name, unit_cost_cents, active, attributes, thumbnail FROM items ORDER BY id"),
    rows(ws, "inventory", "SELECT id, label FROM tags ORDER BY id"),
    rows(ws, "inventory", "SELECT item_id, tag_id FROM item_tags ORDER BY item_id, tag_id"),
    rows(ws, "inventory", "SELECT id, name FROM warehouses ORDER BY id"),
    rows(ws, "inventory", "SELECT warehouse_id, item_id, on_hand, reorder_level FROM stock ORDER BY warehouse_id, item_id")
  ]);

  const visible = new Set(activeSuppliers.map((r) => String(r.id)));
  const knownA: RowTarget[] = [];
  for (const r of supplierIds) {
    if (!visible.has(String(r.id))) knownA.push({ target: T.suppliers, key: { id: r.id }, row: { id: r.id } });
  }
  for (const r of orders) {
    if (!visible.has(String(r.supplier_id))) knownA.push({ target: T.orders, key: { id: r.id }, row: { id: r.id } });
  }
  return {
    procurement: { activeSuppliers, supplierRegions, orders, lines, items },
    stock: { items, tags, itemTags, warehouses, stock },
    itemRows: items,
    knownA,
    warehouseRows: warehouses
  };
}
