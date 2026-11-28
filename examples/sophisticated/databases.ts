// The three databases: schemas, seed data, "create if missing" and housekeeping (GUIDE sections 3, 7.8, 12).
import * as path from "node:path";
import { LibraryError, compactDatabase, createDatabase, deleteSandboxes, listSandboxes } from "doltlite-workspace";

export const COMMITTER = { name: "Sophisticated App", email: "app@example.invalid" } as const;

export const DB_IDS = ["partners", "inventory", "purchasing"] as const;
export type DbId = (typeof DB_IDS)[number];
export type Files = Record<DbId, string>;

export function filesIn(folder: string): Files {
  const base = path.resolve(folder);
  return {
    partners: path.join(base, "partners.db"),
    inventory: path.join(base, "inventory.db"),
    purchasing: path.join(base, "purchasing.db")
  };
}

/** The active suppliers of section 4.3, in order. */
export const ACTIVE_SUPPLIER_NUMBERS = [1, 2, 3, 5, 6, 7, 8, 10, 11, 12] as const;

const seq = (name: string, to: number, from = 1): string =>
  `${name}(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM ${name} WHERE i < ${to})`;

// All identifiers and numbers below come from this file's code; there is no input in these strings.
const PARTNERS_SCHEMA = `
CREATE TABLE schema_version(v INTEGER PRIMARY KEY, note TEXT NOT NULL DEFAULT '');
INSERT INTO schema_version(v, note) VALUES (1, 'v1');
CREATE TABLE suppliers(
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  rating TEXT NOT NULL CHECK (rating IN ('A','B','C')),
  active INTEGER NOT NULL DEFAULT 1,
  payment_terms_days INTEGER NOT NULL DEFAULT 30,
  bank_ref TEXT NOT NULL DEFAULT ''
);
CREATE TABLE supplier_sites(
  supplier_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  region TEXT NOT NULL,
  PRIMARY KEY (supplier_id, kind)
);
CREATE TABLE audit_log(id INTEGER PRIMARY KEY, supplier_id TEXT NOT NULL, at TEXT NOT NULL, note TEXT NOT NULL);
WITH RECURSIVE ${seq("n", 12)}
INSERT INTO suppliers(id, display_name, rating, active, payment_terms_days, bank_ref)
SELECT 'sup-' || printf('%04d', i), 'Supplier ' || printf('%02d', i), substr('ABC', ((i - 1) % 3) + 1, 1),
       CASE WHEN i IN (4, 9) THEN 0 ELSE 1 END, 30 + (i % 3) * 15, 'REF-' || printf('%04d', i)
FROM n;
WITH RECURSIVE ${seq("n", 12)}
INSERT INTO supplier_sites(supplier_id, kind, region)
SELECT 'sup-' || printf('%04d', i), 'main',
       CASE (i - 1) % 4 WHEN 0 THEN 'north' WHEN 1 THEN 'south' WHEN 2 THEN 'east' ELSE 'west' END
FROM n;
WITH RECURSIVE ${seq("n", 12)}
INSERT INTO supplier_sites(supplier_id, kind, region)
SELECT 'sup-' || printf('%04d', i), 'returns', 'central' FROM n WHERE i % 2 = 0;
WITH RECURSIVE ${seq("n", 5000)}
INSERT INTO audit_log(id, supplier_id, at, note)
SELECT i, 'sup-' || printf('%04d', (i % 12) + 1), '2026-01-01', 'event ' || i FROM n;
`;

const INVENTORY_SCHEMA = `
CREATE TABLE schema_version(v INTEGER PRIMARY KEY, note TEXT NOT NULL DEFAULT '');
INSERT INTO schema_version(v, note) VALUES (1, 'v1');
CREATE TABLE items(
  id INTEGER PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  unit_cost_cents INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE warehouses(id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE stock(
  warehouse_id TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  on_hand INTEGER NOT NULL,
  reorder_level INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (warehouse_id, item_id)
);
CREATE TABLE tags(id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE);
CREATE TABLE item_tags(item_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY (item_id, tag_id));
WITH RECURSIVE ${seq("n", 40)}
INSERT INTO items(id, sku, name, unit_cost_cents, active)
SELECT i, 'sku-' || printf('%06d', i), 'Item ' || printf('%02d', i), 100 * i, 1 FROM n;
INSERT INTO warehouses(id, name) VALUES ('wh-north', 'North'), ('wh-south', 'South'), ('wh-east', 'East'), ('wh-old', 'Old');
WITH RECURSIVE ${seq("n", 40)}, k(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM k WHERE k < 2)
INSERT INTO stock(warehouse_id, item_id, on_hand, reorder_level)
SELECT CASE k WHEN 0 THEN 'wh-north' WHEN 1 THEN 'wh-south' ELSE 'wh-east' END, i, (i * 7 + k * 13) % 50 + 1, 5
FROM n, k WHERE (i + k) % 4 != 0;
WITH RECURSIVE ${seq("n", 5)}
INSERT INTO tags(id, label) SELECT i, 'tag-' || i FROM n;
WITH RECURSIVE ${seq("n", 40)}
INSERT INTO item_tags(item_id, tag_id) SELECT i, ((i - 1) % 5) + 1 FROM n;
WITH RECURSIVE ${seq("n", 40)}
INSERT INTO item_tags(item_id, tag_id) SELECT i, (i % 5) + 1 FROM n WHERE i % 3 = 0;
`;

const supplierCase = `CASE (i - 1) % 10 ${ACTIVE_SUPPLIER_NUMBERS.map((s, idx) => `WHEN ${idx} THEN ${s}`).join(" ")} END`;

const PURCHASING_SCHEMA = `
CREATE TABLE schema_version(v INTEGER PRIMARY KEY, note TEXT NOT NULL DEFAULT '');
INSERT INTO schema_version(v, note) VALUES (1, 'v1');
CREATE TABLE purchase_orders(
  id INTEGER PRIMARY KEY,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','sent','received','cancelled')),
  ordered_at TEXT NOT NULL
);
CREATE TABLE po_lines(
  po_id INTEGER NOT NULL,
  line_no INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_cents INTEGER NOT NULL,
  PRIMARY KEY (po_id, line_no)
);
WITH RECURSIVE ${seq("n", 30)}
INSERT INTO purchase_orders(id, supplier_id, status, ordered_at)
SELECT i, 'sup-' || printf('%04d', ${supplierCase}),
       CASE WHEN i % 7 = 0 THEN 'cancelled' WHEN i % 5 = 0 THEN 'received' WHEN i % 3 = 0 THEN 'sent' ELSE 'draft' END,
       '2026-01-' || printf('%02d', i) || 'T00:00:00.000Z'
FROM n;
WITH RECURSIVE ${seq("n", 30)}, k(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM k WHERE k < 4)
INSERT INTO po_lines(po_id, line_no, item_id, qty, unit_cost_cents)
SELECT po, k, item, (po + k) % 9 + 1, 100 * item FROM (
  SELECT po, k, CASE WHEN b = 12 THEN 13 WHEN b = 17 THEN 18 ELSE b END AS item FROM (
    SELECT n.i AS po, k.k AS k, ((n.i * 3 + k.k * 5) % 40) + 1 AS b FROM n, k WHERE k.k <= (n.i % 4) + 1
  )
);
INSERT INTO purchase_orders(id, supplier_id, status, ordered_at) VALUES
  (31, 'sup-0004', 'draft', '2026-02-01T00:00:00.000Z'), (32, 'sup-0004', 'draft', '2026-02-01T00:00:00.000Z');
INSERT INTO po_lines(po_id, line_no, item_id, qty, unit_cost_cents) VALUES (31, 1, 1, 1, 100), (32, 1, 1, 1, 100);
`;

export const SCHEMAS: Record<DbId, string> = { partners: PARTNERS_SCHEMA, inventory: INVENTORY_SCHEMA, purchasing: PURCHASING_SCHEMA };

/** "Create if missing" (GUIDE 3): safe on every start. Returns what happened per database. */
export async function ensureDatabases(files: Files): Promise<Record<DbId, "created" | "already there">> {
  const result = {} as Record<DbId, "created" | "already there">;
  for (const id of DB_IDS) {
    try {
      await createDatabase(files[id], { schema: SCHEMAS[id], commitMessage: "schema v1 and seed data", committer: COMMITTER });
      result[id] = "created";
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error;
      result[id] = "already there";
    }
  }
  return result;
}

export interface HousekeepingReport { leftovers: number; deleted: number; skipped: number }

/**
 * GUIDE 7.8: remove sandboxes nobody owns, then compact. `live` holds the sandbox names that our own
 * records still need (a job that is resumable); nothing else may have the files open while this runs.
 */
export async function housekeeping(files: Files, live: ReadonlySet<string>, ids: readonly DbId[] = DB_IDS): Promise<HousekeepingReport> {
  const report: HousekeepingReport = { leftovers: 0, deleted: 0, skipped: 0 };
  for (const id of ids) {
    const leftovers = (await listSandboxes(files[id])).filter((s) => !live.has(s.name));
    report.leftovers += leftovers.length;
    if (leftovers.length > 0) {
      for (const r of await deleteSandboxes(files[id], leftovers.map((s) => s.name))) {
        if (r.status === "deleted") report.deleted++;
        else report.skipped++;
      }
    }
    await compactDatabase(files[id]);
  }
  return report;
}
