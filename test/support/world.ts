// The three fixture databases of the scenario suite (PROMPT 9.6). All data is synthetic. Built with the raw driver.
import { makeTempDir, onCleanup } from "./tmp.js";
import { createDoltliteDb } from "./fixtures.js";
import { openDb } from "./driver.js";
import * as inspect from "./inspect.js";
import { Workspace } from "../../src/workspace.js";
import type { WorkspaceOptions } from "../../src/types.js";

export interface World {
  dir: string;
  catalog: string;
  crm: string;
  billing: string;
}

/** Tables the application never touches, per database (PROMPT 9.6, D41). */
export const IGNORED: Record<"catalog" | "crm" | "billing", string[]> = {
  catalog: [],
  crm: ["interactions", "campaigns"],
  billing: ["ledger", "exports"]
};

const n = (limit: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${limit})`;

const CATALOG_SCHEMA = `
CREATE TABLE categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, price_cents INTEGER NOT NULL CHECK(price_cents >= 0), image BLOB);
CREATE TABLE product_categories(product_id INTEGER REFERENCES products(id), category_id INTEGER REFERENCES categories(id), PRIMARY KEY(product_id, category_id));`;

const CATALOG_SEED = `
${n(20)} INSERT INTO categories SELECT i, 'Category ' || printf('%02d', i) FROM n;
${n(500)} INSERT INTO products SELECT i, 'sku-' || printf('%06d', i), 'Product ' || printf('%04d', i), (i * 37) % 9000 + 100, CASE WHEN i % 10 = 0 THEN CAST('img-' || i AS BLOB) ELSE NULL END FROM n;
${n(800)} INSERT INTO product_categories SELECT ((i - 1) % 500) + 1, CASE WHEN i <= 500 THEN ((i - 1) % 10) + 1 ELSE 10 + ((i - 1) % 10) + 1 END FROM n;`;

const CRM_SCHEMA = `
CREATE TABLE customers(id TEXT PRIMARY KEY, display_name TEXT NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('free','pro','enterprise')), active INTEGER NOT NULL);
CREATE TABLE interactions(id INTEGER PRIMARY KEY, customer_id TEXT, kind TEXT, at TEXT);
CREATE TABLE campaigns(id INTEGER PRIMARY KEY, title TEXT, budget_cents INTEGER);`;

const CRM_SEED = `
${n(300)} INSERT INTO customers SELECT 'cust-' || printf('%04d', i), 'Customer ' || printf('%04d', i), CASE WHEN i % 3 = 0 THEN 'pro' ELSE 'free' END, CASE WHEN i % 7 = 0 THEN 0 ELSE 1 END FROM n;
${n(5000)} INSERT INTO interactions SELECT i, 'cust-' || printf('%04d', (i % 300) + 1), CASE WHEN i % 2 = 0 THEN 'call' ELSE 'mail' END, '2025-01-01' FROM n;
${n(50)} INSERT INTO campaigns SELECT i, 'Campaign ' || printf('%02d', i), i * 1000 FROM n;`;

const BILLING_SCHEMA = `
CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','sent','paid')));
CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, note TEXT);
CREATE TABLE exports(id INTEGER PRIMARY KEY, payload BLOB);`;

const BILLING_SEED = `
${n(1000)} INSERT INTO invoices SELECT i, 'cust-' || printf('%04d', (i % 300) + 1), i * 100, CASE WHEN i % 3 = 0 THEN 'paid' WHEN i % 3 = 1 THEN 'draft' ELSE 'sent' END FROM n;
${n(2000)} INSERT INTO ledger SELECT i, CASE WHEN i % 100 = 0 THEN 9007199254740993 + i ELSE i * 100 END, 'entry ' || i FROM n;
${n(10)} INSERT INTO exports SELECT i, CAST('payload-' || i AS BLOB) FROM n;`;

/** Create the three databases (catalog, crm, billing) in a fresh temp directory. */
export function createWorld(): World {
  const dir = makeTempDir();
  return {
    dir,
    catalog: createDoltliteDb(dir, "catalog.db", { schema: CATALOG_SCHEMA, seed: CATALOG_SEED }),
    crm: createDoltliteDb(dir, "crm.db", { schema: CRM_SCHEMA, seed: CRM_SEED }),
    billing: createDoltliteDb(dir, "billing.db", { schema: BILLING_SCHEMA, seed: BILLING_SEED })
  };
}

/** A workspace with the three databases attached under the ids catalog, crm, billing; destroyed (discard) after the test. */
export async function attachWorld(world: World, options: WorkspaceOptions = {}, order: ("catalog" | "crm" | "billing")[] = ["catalog", "crm", "billing"]): Promise<Workspace> {
  const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  for (const id of order) await ws.attachInstance(id, world[id]);
  return ws;
}

export const fileOf = (world: World, id: "catalog" | "crm" | "billing") => world[id];

/** dolt_hashof_table of each table on a branch (ground truth, raw driver). */
export function tableHashes(file: string, branch: string, tables: string[]): Record<string, unknown> {
  return Object.fromEntries(tables.map((t) => [t, inspect.tableHash(file, branch, t)]));
}

/** Hashes of the ignored tables of every database, on the source branch and (when given) on the sandbox. */
export function ignoredSnapshot(world: World, sandbox?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of ["catalog", "crm", "billing"] as const) {
    out[`${id}@main`] = tableHashes(world[id], "main", IGNORED[id]);
    if (sandbox !== undefined) out[`${id}@${sandbox}`] = tableHashes(world[id], sandbox, IGNORED[id]);
  }
  return out;
}

/** Heads, working-set hashes, dirty flags and branch lists of all three files, for "nothing changed" checks. */
export function worldState(world: World): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of ["catalog", "crm", "billing"] as const) {
    out[id] = {
      branches: inspect.branches(world[id]).map((b) => `${b.name}@${b.hash}:${b.dirty}`),
      working: inspect.branches(world[id]).map((b) => inspect.scalar(world[id], String(b.name), "SELECT dolt_hashof_db('WORKING')"))
    };
  }
  return out;
}

/** A peer committing directly on a branch (someone else changed the source). */
export function peerCommit(file: string, branch: string, sql: string, message: string): void {
  const c = openDb(file, branch);
  try { c.exec(sql); c.prepare("SELECT dolt_commit('-Am', ?)").get(message); } finally { c.close(); }
}

export function peerEditUncommitted(file: string, branch: string, sql: string): () => void {
  const c = openDb(file, branch);
  c.exec(sql);
  return () => c.close();
}

export { inspect };
