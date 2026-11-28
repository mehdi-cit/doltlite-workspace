// The integrity proof. It reads the databases with plain SQL (no mapper) and compares them with a hand-written list of what the
// scenario is supposed to have changed, so a bug in the mapper cannot hide from it.
import type { Row } from "doltlite-workspace/mapper";

export type Query = (db: string, sql: string) => Promise<Row[]>;
export type Dump = Record<string, Row[]>;

/** Every table the example touches or must not touch, with a deterministic order. interactions is compared by hash instead. */
const TABLES: { db: string; table: string; order: string }[] = [
  { db: "crm", table: "customers", order: "id" },
  { db: "crm", table: "addresses", order: "customer_id, kind" },
  { db: "orders", table: "orders", order: "id" },
  { db: "orders", table: "order_lines", order: "order_id, line_no" },
  { db: "catalog", table: "categories", order: "id" },
  { db: "catalog", table: "products", order: "id" },
  { db: "catalog", table: "product_categories", order: "product_id, category_id" }
];

export interface State { dump: Dump; interactionsHash: string; interactionsCount: number }

export async function readState(query: Query): Promise<State> {
  const dump: Dump = {};
  for (const t of TABLES) dump[`${t.db}.${t.table}`] = await query(t.db, `SELECT * FROM ${t.table} ORDER BY ${t.order}`);
  const hash = await query("crm", "SELECT dolt_hashof_table('interactions') AS h");
  const count = await query("crm", "SELECT count(*) AS n FROM interactions");
  return { dump, interactionsHash: String(hash[0]?.h), interactionsCount: Number(count[0]?.n) };
}

interface Ops { inserts?: Row[]; updates?: { key: Row; set: Row }[]; deletes?: Row[] }

/** What the scenario must have changed, written out by hand (not derived from the mapper). */
export const EXPECTED: Record<string, Ops> = {
  "crm.customers": { inserts: [{ id: "cust-0009", display_name: "Customer Nine", tier: "free", active: 1, credit_limit_cents: 0, internal_notes: "" }], updates: [{ key: { id: "cust-0002" }, set: { tier: "enterprise" } }, { key: { id: "cust-0004" }, set: { active: 0 } }], deletes: [{ id: "cust-0005" }] },
  "crm.addresses": { inserts: [{ customer_id: "cust-0009", kind: "default", region: "east", street: "" }], updates: [{ key: { customer_id: "cust-0003", kind: "default" }, set: { region: "south" } }], deletes: [{ customer_id: "cust-0005", kind: "default" }] },
  "orders.orders": { inserts: [{ id: 106, customer_id: "cust-0009", placed_at: "2025-04-01T09:00:00.000Z", status: "new" }], deletes: [{ id: 101 }] },
  "orders.order_lines": {
    inserts: [
      { order_id: 100, line_no: 3, product_id: 5, qty: 1, unit_price_cents: 600 },
      { order_id: 106, line_no: 1, product_id: 2, qty: 2, unit_price_cents: 250 },
      { order_id: 106, line_no: 2, product_id: 4, qty: 1, unit_price_cents: 900 }
    ],
    deletes: [{ order_id: 101, line_no: 1 }]
  },
  "catalog.categories": { inserts: [{ id: 4, name: "Garden" }] },
  "catalog.products": {
    inserts: [
      { id: 7, sku: "sku-000007", name: "Spade", price_cents: 1200, active: 1 },
      { id: 8, sku: "sku-000008", name: "Rake", price_cents: 1100, active: 1 },
      { id: 9, sku: "sku-000009", name: "Shovel", price_cents: 1500, active: 1 },
      { id: 10, sku: "sku-000010", name: "Gloves", price_cents: 320, active: 1 }
    ],
    updates: [
      { key: { id: 1 }, set: { price_cents: 1100 } },
      { key: { id: 2 }, set: { price_cents: 275 } },
      { key: { id: 3 }, set: { price_cents: 1700 } },
      { key: { id: 4 }, set: { name: "Claw Hammer" } },
      { key: { id: 6 }, set: { active: 0 } }
    ]
  },
  "catalog.product_categories": {
    inserts: [{ product_id: 5, category_id: 3 }, { product_id: 7, category_id: 4 }, { product_id: 8, category_id: 4 }],
    deletes: [{ product_id: 2, category_id: 1 }]
  }
};

export const EXPECTED_CHANGED_TABLES: Record<string, string[]> = {
  crm: ["addresses", "customers"],
  orders: ["order_lines", "orders"],
  catalog: ["categories", "product_categories", "products"]
};

const same = (a: Row, b: Row): boolean => Object.keys(b).every((k) => Number(a[k]) === Number(b[k]) || String(a[k]) === String(b[k]));

function apply(rows: readonly Row[], ops: Ops): Row[] {
  let out = rows.map((r) => ({ ...r }));
  for (const key of ops.deletes ?? []) out = out.filter((r) => !same(r, key));
  for (const u of ops.updates ?? []) for (const r of out) if (same(r, u.key)) Object.assign(r, u.set);
  return [...out, ...(ops.inserts ?? []).map((r) => ({ ...r }))];
}

const canonical = (rows: readonly Row[]): string[] => rows.map((r) => JSON.stringify(Object.fromEntries(Object.keys(r).sort().map((k) => [k, typeof r[k] === "bigint" ? Number(r[k]) : r[k]])))).sort();

export interface Check { name: string; ok: boolean; detail: string }

export function verify(before: State, after: State, changedTables: Record<string, string[]>): Check[] {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail = ""): void => { checks.push({ name, ok, detail }); };

  // 1. each database got exactly its own changes
  for (const [db, tables] of Object.entries(EXPECTED_CHANGED_TABLES)) {
    const got = changedTables[db] ?? [];
    add(`${db}: only ${tables.join(", ")} changed`, JSON.stringify(got) === JSON.stringify(tables), `changed: ${got.join(", ") || "none"}`);
  }

  // 2. exact end state of every table
  for (const key of Object.keys(before.dump)) {
    const want = canonical(apply(before.dump[key] ?? [], EXPECTED[key] ?? {}));
    const got = canonical(after.dump[key] ?? []);
    add(`${key}: rows are exactly as expected`, JSON.stringify(want) === JSON.stringify(got), `${got.length} rows, expected ${want.length}`);
  }

  // 3. hidden data untouched
  add("crm.interactions: untouched (same table hash, same row count)", before.interactionsHash === after.interactionsHash && before.interactionsCount === after.interactionsCount, `${after.interactionsCount} rows`);
  // columns the view never writes stay as they were, for every customer that still exists (cust-0005 was deleted, cust-0009 is new)
  const hiddenOf = (s: State): string[] => canonical((s.dump["crm.customers"] ?? []).filter((r) => !["cust-0005", "cust-0009"].includes(String(r.id))).map((r) => ({ id: r.id, credit_limit_cents: r.credit_limit_cents, internal_notes: r.internal_notes })));
  add("crm.customers: credit_limit_cents and internal_notes of every surviving customer unchanged", JSON.stringify(hiddenOf(before)) === JSON.stringify(hiddenOf(after)));
  // `active` changed for exactly one customer: the one the scenario closed
  const activeOf = (s: State): string[] => canonical((s.dump["crm.customers"] ?? []).filter((r) => String(r.id) !== "cust-0009" && String(r.id) !== "cust-0005").map((r) => ({ id: r.id, active: String(r.id) === "cust-0004" ? "expected to change" : r.active })));
  add("crm.customers: active unchanged except for the customer that was closed", JSON.stringify(activeOf(before)) === JSON.stringify(activeOf(after)));
  const inactiveIds = (before.dump["crm.customers"] ?? []).filter((r) => Number(r.active) === 0).map((r) => String(r.id));
  const inactive = (s: State) => canonical((s.dump["crm.customers"] ?? []).filter((r) => inactiveIds.includes(String(r.id))));
  add("crm: customers that were already inactive (never read) unchanged", JSON.stringify(inactive(before)) === JSON.stringify(inactive(after)));
  const hiddenOrders = (s: State) => canonical((s.dump["orders.orders"] ?? []).filter((r) => ["cust-0007", "cust-0008"].includes(String(r.customer_id))));
  add("orders: orders of the hidden customers unchanged", JSON.stringify(hiddenOrders(before)) === JSON.stringify(hiddenOrders(after)));

  // 4. referential integrity across databases, re-checked on the merged data
  const customers = new Set((after.dump["crm.customers"] ?? []).map((r) => String(r.id)));
  const products = new Set((after.dump["catalog.products"] ?? []).map((r) => Number(r.id)));
  const orders = new Set((after.dump["orders.orders"] ?? []).map((r) => Number(r.id)));
  const badOrders = (after.dump["orders.orders"] ?? []).filter((r) => !customers.has(String(r.customer_id)));
  const badLines = (after.dump["orders.order_lines"] ?? []).filter((r) => !orders.has(Number(r.order_id)) || !products.has(Number(r.product_id)));
  add("references across databases are intact (orders to customers, lines to orders and products)", badOrders.length === 0 && badLines.length === 0, `${badOrders.length + badLines.length} broken`);
  return checks;
}
