// From a neutral change set to the databases: validate across databases, order, turn into SQL, apply in the workspace's sandbox,
// save, preview, merge back. Until mergeBack nothing outside the sandbox branches changes, so any failure leaves the sources untouched.
import type { MergeValidationView, Workspace } from "doltlite-workspace";
import { countChanges, order, tableOf, toSql } from "doltlite-workspace/mapper";
import type { ChangeSet, Mapping, Row, SqlStatement, TableChange, TableDependency } from "doltlite-workspace/mapper";
import type { Sources } from "./sources.ts";

/** Foreign keys between databases cannot be enforced by SQL, so the order of the statements has to respect them. */
export const CROSS_DATABASE_ORDER: TableDependency[] = [
  { table: { db: "orders", table: "orders" }, after: { db: "crm", table: "customers" } },
  { table: { db: "orders", table: "order_lines" }, after: { db: "catalog", table: "products" } }
];

/** The rows of a table after a table change is applied (in memory, to check rules before anything is written). */
function rowsAfter(rows: readonly Row[], change: TableChange | undefined): Row[] {
  if (change === undefined) return rows.map((r) => ({ ...r }));
  const id = (r: Row): string => JSON.stringify(change.keyColumns.map((c) => String(r[c])));
  const out = new Map(rows.map((r) => [id(r), { ...r }]));
  for (const key of change.deletes) out.delete(id(key));
  for (const u of change.updates) {
    const row = out.get(id(u.key));
    if (row !== undefined) Object.assign(row, u.set);
  }
  for (const row of change.inserts) out.set(id(row), { ...row });
  return [...out.values()];
}

/**
 * Cross-database rules, checked on the data as it WILL be (current rows plus the change set), before anything is written:
 * every order belongs to an existing customer, every order line to an existing order and an existing product.
 */
export function validatePlan(sources: Sources, change: ChangeSet): string[] {
  const problems: string[] = [];
  const customers = new Set(rowsAfter(sources.reserved.filter((r) => r.target.table === "customers").map((r) => r.row), tableOf(change, "crm", "customers")).map((r) => String(r.id)));
  const products = new Set(rowsAfter(sources.allProducts.map((r) => r.row), tableOf(change, "catalog", "products")).map((r) => Number(r.id)));
  const orders = rowsAfter(sources.accounts.orders ?? [], tableOf(change, "orders", "orders"));
  const lines = rowsAfter(sources.accounts.orderLines ?? [], tableOf(change, "orders", "order_lines"));
  const orderIds = new Set(orders.map((r) => Number(r.id)));
  for (const o of orders) if (!customers.has(String(o.customer_id))) problems.push(`order ${String(o.id)} refers to the missing customer ${String(o.customer_id)}`);
  for (const l of lines) {
    if (!orderIds.has(Number(l.order_id))) problems.push(`order line ${String(l.order_id)}/${String(l.line_no)} refers to a missing order`);
    if (!products.has(Number(l.product_id))) problems.push(`order line ${String(l.order_id)}/${String(l.line_no)} refers to the missing product ${String(l.product_id)}`);
  }
  return problems;
}

/**
 * The same rules, re-checked by mergeBack on the data as it WILL be after the merge, while every file is locked. This catches
 * what validatePlan cannot: a peer that changed a source meanwhile (for example deleted a customer an order now points to)
 * without any row conflict. Returning problems makes mergeBack roll back every database.
 */
export async function crossDatabaseRules(view: MergeValidationView): Promise<string[]> {
  const read = async (db: string, sql: string) => (await view.query(db, sql)) as Row[];
  const customers = new Set((await read("crm", "SELECT id FROM customers")).map((r) => String(r.id)));
  const products = new Set((await read("catalog", "SELECT id FROM products")).map((r) => Number(r.id)));
  const orders = await read("orders", "SELECT id, customer_id FROM orders");
  const orderIds = new Set(orders.map((r) => Number(r.id)));
  const problems: string[] = [];
  for (const o of orders) if (!customers.has(String(o.customer_id))) problems.push(`order ${String(o.id)} refers to the missing customer ${String(o.customer_id)}`);
  for (const l of await read("orders", "SELECT order_id, line_no, product_id FROM order_lines")) {
    if (!orderIds.has(Number(l.order_id))) problems.push(`order line ${String(l.order_id)}/${String(l.line_no)} refers to a missing order`);
    if (!products.has(Number(l.product_id))) problems.push(`order line ${String(l.order_id)}/${String(l.line_no)} refers to the missing product ${String(l.product_id)}`);
  }
  return problems;
}

export interface Plan { statements: SqlStatement[]; counts: { inserts: number; updates: number; deletes: number } }

/** Order the change set (parents first, children deleted first, cross-database rules respected) and turn it into parameterized SQL. */
export function planStatements(change: ChangeSet, mappings: readonly Mapping[]): Plan {
  return { statements: toSql(order(change, mappings, CROSS_DATABASE_ORDER)), counts: countChanges(change) };
}

export interface SaveReport {
  /** Tables that changed in each database's sandbox, as the library reports them. */
  changedTables: Record<string, string[]>;
  mergeOutcomes: string;
}

/**
 * Apply the statements in the sandbox, save, preview and merge back. `beforeMerge` is a seam for tests (a peer changing a source).
 * Any failure (a statement, a conflict) throws before mergeBack changes a source; the caller discards the sandbox.
 */
export async function applyAndMerge(ws: Workspace, statements: readonly SqlStatement[], beforeMerge?: () => Promise<void> | void): Promise<SaveReport> {
  for (const s of statements) await ws.executeInstance(s.db, s.sql, s.params);
  await ws.saveWork("realistic example: orders, catalog and customers");
  await beforeMerge?.();
  const preview = await ws.previewMerge();
  if (!preview.clean) throw new Error("the merge would conflict with changes on a source branch; nothing was merged");
  const changedTables: Record<string, string[]> = {};
  for (const d of await ws.diff()) changedTables[d.instanceId] = d.tables.map((t) => t.name).sort();
  const outcomes = await ws.mergeBack({ validate: crossDatabaseRules }); // re-checked under the locks, on the merged data
  return { changedTables, mergeOutcomes: outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", ") };
}
