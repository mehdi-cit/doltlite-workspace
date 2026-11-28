// The three databases of the example, created from scratch when missing. All data is synthetic.
//   crm.db      customers (some inactive, with columns the app never reads and so never writes), addresses, interactions (5,000 rows)
//   catalog.db  categories, products, product_categories
//   orders.db   orders, order_lines (customer_id points into crm.db, product_id into catalog.db)
import path from "node:path";
import { LibraryError, compactDatabase, createDatabase, deleteSandboxes, listSandboxes } from "doltlite-workspace";

export interface DatabaseFiles { crm: string; catalog: string; orders: string }

const CRM_SCHEMA = `
CREATE TABLE customers(
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free',
  active INTEGER NOT NULL DEFAULT 1,
  credit_limit_cents INTEGER NOT NULL DEFAULT 0,
  internal_notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE addresses(
  customer_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  region TEXT NOT NULL,
  street TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (customer_id, kind)
);
CREATE TABLE interactions(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, channel TEXT NOT NULL, note TEXT NOT NULL);
INSERT INTO customers(id, display_name, tier, active, credit_limit_cents, internal_notes) VALUES
  ('cust-0001', 'Customer One',   'free',       1, 50000,  'pays late'),
  ('cust-0002', 'Customer Two',   'pro',        1, 120000, 'key account'),
  ('cust-0003', 'Customer Three', 'free',       1, 0,      ''),
  ('cust-0004', 'Customer Four',  'pro',        1, 80000,  'prefers email'),
  ('cust-0005', 'Customer Five',  'free',       1, 0,      ''),
  ('cust-0006', 'Customer Six',   'enterprise', 1, 900000, 'contract renewal in autumn'),
  ('cust-0007', 'Customer Seven', 'pro',        0, 70000,  'account closed'),
  ('cust-0008', 'Customer Eight', 'free',       0, 10000,  'account closed');
INSERT INTO addresses(customer_id, kind, region, street) VALUES
  ('cust-0001', 'default', 'north', 'Example Street 1'), ('cust-0002', 'default', 'south', 'Example Street 2'),
  ('cust-0003', 'default', 'east', 'Example Street 3'),  ('cust-0004', 'default', 'west', 'Example Street 4'),
  ('cust-0005', 'default', 'north', 'Example Street 5'), ('cust-0006', 'default', 'south', 'Example Street 6'),
  ('cust-0007', 'default', 'east', 'Example Street 7'),  ('cust-0008', 'default', 'west', 'Example Street 8'),
  ('cust-0001', 'billing', 'north', 'Billing Street 1');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
INSERT INTO interactions(id, customer_id, channel, note)
  SELECT i, printf('cust-%04d', 1 + (i % 8)), CASE i % 3 WHEN 0 THEN 'mail' WHEN 1 THEN 'phone' ELSE 'chat' END, printf('synthetic note %d', i) FROM n;
`;

const CATALOG_SCHEMA = `
CREATE TABLE categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, price_cents INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE product_categories(product_id INTEGER NOT NULL, category_id INTEGER NOT NULL, PRIMARY KEY (product_id, category_id));
INSERT INTO categories VALUES (1, 'Tools'), (2, 'Lighting'), (3, 'Outdoor');
INSERT INTO products VALUES
  (1, 'sku-000001', 'Anvil', 1000, 1), (2, 'sku-000002', 'Rope', 250, 1), (3, 'sku-000003', 'Lamp', 1800, 1),
  (4, 'sku-000004', 'Hammer', 900, 1), (5, 'sku-000005', 'Chisel', 600, 1), (6, 'sku-000006', 'Bucket', 400, 1);
INSERT INTO product_categories VALUES (1, 1), (2, 1), (2, 3), (3, 2), (4, 1), (5, 1), (6, 3);
`;

const ORDERS_SCHEMA = `
CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, placed_at TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE order_lines(order_id INTEGER NOT NULL, line_no INTEGER NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL, PRIMARY KEY (order_id, line_no));
INSERT INTO orders VALUES
  (100, 'cust-0001', '2025-03-01T10:00:00.000Z', 'new'),
  (101, 'cust-0001', '2025-03-02T10:00:00.000Z', 'cancelled'),
  (102, 'cust-0002', '2025-03-03T10:00:00.000Z', 'shipped'),
  (103, 'cust-0003', '2025-03-04T10:00:00.000Z', 'new'),
  (104, 'cust-0007', '2025-03-05T10:00:00.000Z', 'new'),
  (105, 'cust-0008', '2025-03-06T10:00:00.000Z', 'shipped');
INSERT INTO order_lines VALUES
  (100, 1, 1, 2, 1000), (100, 2, 2, 1, 250),
  (101, 1, 3, 1, 1800),
  (102, 1, 4, 3, 900),
  (103, 1, 5, 1, 600), (103, 2, 6, 2, 400),
  (104, 1, 1, 1, 1000),
  (105, 1, 3, 2, 1800);
`;

const SPECS = [
  { key: "crm", file: "crm.db", schema: CRM_SCHEMA },
  { key: "catalog", file: "catalog.db", schema: CATALOG_SCHEMA },
  { key: "orders", file: "orders.db", schema: ORDERS_SCHEMA }
] as const;

/**
 * "Create if missing": safe to run on every start. A database that is already there is left exactly as it is
 * (createDatabase never overwrites: FILE_EXISTS). The folder must already exist.
 */
export async function ensureDatabases(folder: string): Promise<{ files: DatabaseFiles; created: Record<keyof DatabaseFiles, boolean> }> {
  const files = {} as DatabaseFiles;
  const created = {} as Record<keyof DatabaseFiles, boolean>;
  for (const spec of SPECS) {
    const file = path.join(folder, spec.file);
    files[spec.key] = file;
    try {
      await createDatabase(file, { schema: spec.schema, commitMessage: "schema and seed data", committer: { name: "Realistic Example", email: "example@example.invalid" } });
      created[spec.key] = true;
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error;
      created[spec.key] = false;
    }
  }
  return { files, created };
}

export interface HousekeepingReport { removed: string[]; kept: string[]; compacted: string[] }

/**
 * Startup housekeeping, run before this app attaches anything. This app runs one workspace at a time and none is running yet, so
 * every sandbox branch found now was left by a run that crashed or was killed. Leftovers without work are deleted; any that hold
 * saved-but-unmerged commits or uncommitted changes are kept (deleteSandboxes skips them unless forced), for a person to look at.
 * A file that lost leftovers is then compacted (dolt_gc), which works here because nothing else has it open.
 * An app with several processes would first ask its own records which sandboxes are still in use.
 */
export async function housekeeping(files: DatabaseFiles): Promise<HousekeepingReport> {
  const report: HousekeepingReport = { removed: [], kept: [], compacted: [] };
  for (const [id, file] of Object.entries(files)) {
    const leftovers = await listSandboxes(file);
    if (leftovers.length === 0) continue;
    const results = await deleteSandboxes(file, leftovers.map((s) => s.name));
    for (const r of results) (r.status === "deleted" ? report.removed : report.kept).push(`${id}:${r.name}`);
    if (results.some((r) => r.status === "deleted")) {
      await compactDatabase(file);
      report.compacted.push(id);
    }
  }
  return report;
}
