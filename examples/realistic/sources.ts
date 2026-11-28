// The queries. crm.db is a SUBSET: the app READS only two views of it (Q1 and Q2), but what it sees it may change, add or delete.
// It never selects inactive customers,
// credit_limit_cents, internal_notes or the interactions table. Everything is a plain SELECT through the workspace's read-only query.
import type { Row, RowTarget, RowsBySource } from "doltlite-workspace/mapper";
import type { Workspace } from "doltlite-workspace";

/** Q1: id, name and tier of the ACTIVE customers (filters rows and columns). */
export const Q1_ACTIVE_CUSTOMERS = "SELECT id, display_name, tier FROM customers WHERE active = 1 ORDER BY id";
/** Q2: the default address region of those same customers (a join). */
export const Q2_CUSTOMER_REGIONS =
  "SELECT a.customer_id, a.region FROM addresses a JOIN customers c ON c.id = a.customer_id WHERE c.active = 1 AND a.kind = 'default' ORDER BY a.customer_id";

export interface Sources {
  /** Rows for graph A (customers with their orders; products as references). */
  accounts: RowsBySource;
  /** Rows for graph B (the catalog: categories, products, links). */
  catalog: RowsBySource;
  /** Every product row, for resolving an import by sku. */
  allProducts: RowTarget[];
  /**
   * Rows that exist but graph A does not own, so a new id never collides with them. Only ids are asked for: the hidden customers' content
   * is never read (their ids are needed because a new customer must not take one of them), and orders.db is read in full.
   */
  reserved: RowTarget[];
}

const rows = async (ws: Workspace, db: string, sql: string): Promise<Row[]> => (await ws.queryInstance(db, sql)) as Row[];

export async function readSources(ws: Workspace): Promise<Sources> {
  const [customers, regions, usedCustomerIds, products, categories, links, orders, lines] = await Promise.all([
    rows(ws, "crm", Q1_ACTIVE_CUSTOMERS),
    rows(ws, "crm", Q2_CUSTOMER_REGIONS),
    rows(ws, "crm", "SELECT id FROM customers"),
    rows(ws, "catalog", "SELECT id, sku, name, price_cents, active FROM products ORDER BY id"),
    rows(ws, "catalog", "SELECT id, name FROM categories ORDER BY id"),
    rows(ws, "catalog", "SELECT product_id, category_id FROM product_categories ORDER BY category_id, product_id"),
    rows(ws, "orders", "SELECT id, customer_id, placed_at, status FROM orders ORDER BY id"),
    rows(ws, "orders", "SELECT order_id, line_no, product_id, qty, unit_price_cents FROM order_lines ORDER BY order_id, line_no")
  ]);
  const reserved: RowTarget[] = [
    ...usedCustomerIds.map((r): RowTarget => ({ target: { db: "crm", table: "customers" }, key: { id: r.id }, row: { id: r.id } })),
    ...orders.map((r): RowTarget => ({ target: { db: "orders", table: "orders" }, key: { id: r.id }, row: { id: r.id } }))
  ];
  return {
    accounts: { activeCustomers: customers, customerRegions: regions, products, orders, orderLines: lines },
    catalog: { products, categories, productCategories: links },
    allProducts: products.map((r): RowTarget => ({ target: { db: "catalog", table: "products" }, key: { id: r.id }, row: { ...r } })),
    reserved
  };
}
