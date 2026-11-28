// Rules between databases (plan 4.4). DoltLite cannot see them: no FOREIGN KEY, and they span files.
// The same pure check runs early (on rows read plus the change set, in memory) and at merge time
// (mergeBack({ validate }) on the data as it will be after the merge).
import { tableOf, type ChangeSet, type Key, type Row } from "doltlite-workspace/mapper";
import type { MergeValidationView } from "doltlite-workspace";
import { T } from "./tables.ts";

export interface RuleTables {
  suppliers: Row[];   // id (key column only)
  items: Row[];       // id, active
  tags: Row[];        // id
  orders: Row[];      // id, supplier_id, status
  lines: Row[];       // po_id, line_no, item_id
  stock: Row[];       // warehouse_id, item_id
  itemTags: Row[];    // item_id, tag_id
}

export interface RuleProblem {
  rule: 1 | 2 | 3 | 4;
  text: string;
  orderId?: number;
  lineNo?: number;
  itemId?: number;
  supplierId?: string;
}

export type QueryFn = (db: string, sql: string) => Promise<unknown[]>;

/** Read key columns (and the few columns the rules need) of the tables the rules look at. */
export async function loadRuleTables(query: QueryFn): Promise<RuleTables> {
  const q = async (db: string, sql: string): Promise<Row[]> => (await query(db, sql)) as Row[];
  const [suppliers, items, tags, orders, lines, stock, itemTags] = await Promise.all([
    q("partners", "SELECT id FROM suppliers"),
    q("inventory", "SELECT id, active FROM items"),
    q("inventory", "SELECT id FROM tags"),
    q("purchasing", "SELECT id, supplier_id, status FROM purchase_orders"),
    q("purchasing", "SELECT po_id, line_no, item_id FROM po_lines"),
    q("inventory", "SELECT warehouse_id, item_id FROM stock"),
    q("inventory", "SELECT item_id, tag_id FROM item_tags")
  ]);
  return { suppliers, items, tags, orders, lines, stock, itemTags };
}

export const viewQuery = (view: MergeValidationView): QueryFn => (db, sql) => view.query(db, sql);

const keyOfRow = (row: Row, cols: readonly string[]): string => JSON.stringify(cols.map((c) => row[c]));

function applyTable(rows: Row[], cs: ChangeSet, ref: { db: string; table: string }, columns: readonly string[]): Row[] {
  const change = tableOf(cs, ref.db, ref.table);
  if (change === undefined) return rows;
  const keyCols = change.keyColumns;
  const map = new Map<string, Row>(rows.map((r) => [keyOfRow(r, keyCols), r]));
  for (const k of change.deletes) map.delete(keyOfRow(k as Key, keyCols));
  for (const u of change.updates) {
    const k = keyOfRow(u.key, keyCols);
    const before = map.get(k);
    if (before !== undefined) map.set(k, { ...before, ...u.set });
  }
  for (const i of change.inserts) {
    const row: Row = {};
    for (const c of columns) row[c] = i[c];
    map.set(keyOfRow(i, keyCols), row);
  }
  return [...map.values()];
}

/** The tables as they will be after the change set is written (simulated in memory, nothing is written). */
export function afterChange(t: RuleTables, cs: ChangeSet): RuleTables {
  return {
    suppliers: applyTable(t.suppliers, cs, T.suppliers, ["id"]),
    items: applyTable(t.items, cs, T.items, ["id", "active"]),
    tags: applyTable(t.tags, cs, T.tags, ["id"]),
    orders: applyTable(t.orders, cs, T.orders, ["id", "supplier_id", "status"]),
    lines: applyTable(t.lines, cs, T.lines, ["po_id", "line_no", "item_id"]),
    stock: applyTable(t.stock, cs, T.stock, ["warehouse_id", "item_id"]),
    itemTags: applyTable(t.itemTags, cs, T.itemTags, ["item_id", "tag_id"])
  };
}

export function checkRules(t: RuleTables): RuleProblem[] {
  const problems: RuleProblem[] = [];
  const supplierIds = new Set(t.suppliers.map((r) => String(r.id)));
  const itemActive = new Map(t.items.map((r) => [Number(r.id), Number(r.active) === 1]));
  const tagIds = new Set(t.tags.map((r) => Number(r.id)));
  const status = new Map(t.orders.map((r) => [Number(r.id), String(r.status)]));

  for (const o of t.orders) {   // rule 1
    if (!supplierIds.has(String(o.supplier_id)))
      problems.push({ rule: 1, orderId: Number(o.id), supplierId: String(o.supplier_id), text: `rule 1: order ${String(o.id)} refers to the missing supplier ${String(o.supplier_id)}` });
  }
  for (const l of t.lines) {
    const itemId = Number(l.item_id), orderId = Number(l.po_id), lineNo = Number(l.line_no);
    if (!itemActive.has(itemId)) {   // rule 2
      problems.push({ rule: 2, orderId, lineNo, itemId, text: `rule 2: order ${orderId} line ${lineNo} refers to the missing item ${itemId}` });
    } else if (itemActive.get(itemId) === false) {   // rule 3
      const st = status.get(orderId);
      if (st === "draft" || st === "sent")
        problems.push({ rule: 3, orderId, lineNo, itemId, text: `rule 3: ${st} order ${orderId} line ${lineNo} uses the inactive item ${itemId}` });
    }
  }
  for (const s of t.stock) {   // rule 4
    if (!itemActive.has(Number(s.item_id)))
      problems.push({ rule: 4, itemId: Number(s.item_id), text: `rule 4: stock ${String(s.warehouse_id)}/${String(s.item_id)} refers to the missing item ${String(s.item_id)}` });
  }
  for (const it of t.itemTags) {
    if (!itemActive.has(Number(it.item_id)))
      problems.push({ rule: 4, itemId: Number(it.item_id), text: `rule 4: item_tags (${String(it.item_id)}, ${String(it.tag_id)}) refers to the missing item ${String(it.item_id)}` });
    if (!tagIds.has(Number(it.tag_id)))
      problems.push({ rule: 4, itemId: Number(it.item_id), text: `rule 4: item_tags (${String(it.item_id)}, ${String(it.tag_id)}) refers to the missing tag ${String(it.tag_id)}` });
  }
  return problems;
}

/** The `validate` hook of mergeBack: same rules, on the merged data, while every file is locked. */
export async function validateMerged(view: MergeValidationView): Promise<string[]> {
  return checkRules(await loadRuleTables(viewQuery(view))).map((p) => p.text);
}
