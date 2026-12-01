// End-to-end test of examples/realistic: real files, real merge, and the integrity claims of the example's README.
// In-process runs use the package sources (vitest aliases the package name); the spawned runs use the built package on this Node.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll } from "../support/t.js";
import { vi } from "vitest";

// Spawns real processes; see sophisticated.test.ts for the timeout rationale.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
import { openDb } from "../support/driver.js";
import { branchHead, branches, rows } from "../support/inspect.js";
import { makeTempDir } from "../support/tmp.js";
import { run } from "../../examples/realistic/main.ts";
import type { DatabaseFiles } from "../../examples/realistic/databases.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const quiet = () => undefined;
const NAMES = ["crm", "catalog", "orders"] as const;

const heads = (files: DatabaseFiles) => Object.fromEntries(NAMES.map((n) => [n, branchHead(files[n], "main")]));
const filesIn = (dir: string): DatabaseFiles => ({ crm: path.join(dir, "crm.db"), catalog: path.join(dir, "catalog.db"), orders: path.join(dir, "orders.db") });

/** Create the folder's databases by running the example once with a harmless failure, so a later run starts from the seed state. */
async function seedOnly(dir: string): Promise<DatabaseFiles> {
  await expect(run({ dataDir: dir, log: quiet, priceList: "[]", hooks: { editStatements: () => [{ db: "orders", table: "orders", sql: "INSERT INTO orders(id) VALUES (?)", params: [1] }] } })).rejects.toThrow();
  return filesIn(dir);
}

describe("examples/realistic: the example application", () => {
  it("creates the three databases, applies every change, and passes all integrity checks", async () => {
    const lines: string[] = [];
    const dir = makeTempDir("dlw-real-");
    const result = await run({ dataDir: dir, log: (l) => lines.push(l) });
    expect(result.created).toEqual({ crm: true, catalog: true, orders: true });
    expect(result.counts).toEqual({ inserts: 14, updates: 8, deletes: 5 });
    expect(result.statements).toBe(27);
    expect(result.checks.length).toBeGreaterThanOrEqual(16);
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(lines).toContain("databases: crm=created, catalog=created, orders=created");
    expect(lines).toContain("mergeBack: crm=succeeded, catalog=succeeded, orders=succeeded");
    expect(lines).toContain(`all ${result.checks.length} integrity checks passed`);
  });

  it("proves, with raw reads, that hidden data is untouched and the new rows are right", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = filesIn(dir);
    await run({ dataDir: dir, log: quiet });
    const get = (n: (typeof NAMES)[number], sql: string) => rows(files[n], "main", sql);
    expect(get("crm", "SELECT count(*) AS n FROM interactions")[0]?.n).toBe(5000);
    expect(get("crm", "SELECT id, active, credit_limit_cents, internal_notes FROM customers WHERE id IN ('cust-0002','cust-0007','cust-0008') ORDER BY id")).toEqual([
      { id: "cust-0002", active: 1, credit_limit_cents: 120000, internal_notes: "key account" },
      { id: "cust-0007", active: 0, credit_limit_cents: 70000, internal_notes: "account closed" },
      { id: "cust-0008", active: 0, credit_limit_cents: 10000, internal_notes: "account closed" }
    ]);
    expect(get("crm", "SELECT tier FROM customers WHERE id = 'cust-0002'")[0]?.tier).toBe("enterprise");
    // closed through the view (a column the view filters on), hidden columns kept; deleted outright; both leave the subset
    expect(get("crm", "SELECT active, credit_limit_cents, internal_notes FROM customers WHERE id = 'cust-0004'")).toEqual([{ active: 0, credit_limit_cents: 80000, internal_notes: "prefers email" }]);
    expect(get("crm", "SELECT count(*) AS n FROM customers WHERE id = 'cust-0005'")[0]?.n).toBe(0);
    expect(get("crm", "SELECT count(*) AS n FROM interactions WHERE customer_id = 'cust-0005'")[0]?.n).toBeGreaterThan(0); // hidden history of a deleted customer is not ours to remove
    expect(get("crm", "SELECT id, active, credit_limit_cents, internal_notes FROM customers WHERE id = 'cust-0009'")).toEqual([{ id: "cust-0009", active: 1, credit_limit_cents: 0, internal_notes: "" }]);
    expect(get("orders", "SELECT id, customer_id FROM orders WHERE id IN (104, 105, 106) ORDER BY id")).toEqual([
      { id: 104, customer_id: "cust-0007" },
      { id: 105, customer_id: "cust-0008" },
      { id: 106, customer_id: "cust-0009" }
    ]);
    expect(get("catalog", "SELECT price_cents FROM products WHERE id = 2")[0]?.price_cents).toBe(275); // the import
    expect(get("catalog", "SELECT name FROM products WHERE id = 4")[0]?.name).toBe("Claw Hammer"); // graph B
    // the sandbox branches are gone and the history shows one merge-back commit per changed database
    for (const n of NAMES) expect(branches(files[n]).map((b) => b.name)).toEqual(["main"]);
  });

  it("is idempotent on a folder: a second start finds the databases already there and changes nothing", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = filesIn(dir);
    await run({ dataDir: dir, log: quiet });
    const before = heads(files);
    const lines: string[] = [];
    const second = await run({ dataDir: dir, log: (l) => lines.push(l) });
    expect(second.created).toEqual({ crm: false, catalog: false, orders: false });
    expect(lines.some((l) => l.includes("already applied"))).toBe(true);
    expect(heads(files)).toEqual(before);
  });

  it("startup housekeeping removes sandboxes a crashed run left behind, keeps any that hold unmerged work, and the run still succeeds", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    // a crashed run left two sandboxes on crm: one empty, one with saved work that was never merged
    const db = openDb(files.crm, "main");
    try { db.prepare("SELECT dolt_branch('ws-crashed-empty')").get(); db.prepare("SELECT dolt_branch('ws-crashed-work')").get(); } finally { db.close(); }
    const w = openDb(files.crm, "ws-crashed-work");
    try { w.exec("UPDATE customers SET tier = 'pro' WHERE id = 'cust-0003'"); w.prepare("SELECT dolt_commit('-Am', 'unmerged')").get(); } finally { w.close(); }
    const lines: string[] = [];
    const result = await run({ dataDir: dir, log: (l) => lines.push(l) });
    expect(lines).toContain("housekeeping: removed 1 leftover sandbox(es), kept 1 that hold unmerged work (crm:ws-crashed-work); compacted crm");
    expect(result.checks.filter((c) => !c.ok)).toEqual([]);
    expect(branches(files.crm).map((b) => b.name)).toEqual(["main", "ws-crashed-work"]);
    expect(branches(files.orders).map((b) => b.name)).toEqual(["main"]);
  });

  it("is repeatable: two fresh folders give the same statements and the same counts", async () => {
    const a = await run({ log: quiet });
    const b = await run({ log: quiet });
    expect([a.statements, a.counts]).toEqual([b.statements, b.counts]);
  });

  it("all or nothing: a failing statement leaves every source branch where it was, and no sandbox behind", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    const before = heads(files);
    await expect(run({ dataDir: dir, log: quiet, hooks: { editStatements: (s) => [...s, { db: "catalog", table: "products", sql: "INSERT INTO products(id) VALUES (?)", params: [1] }] } })).rejects.toThrow();
    expect(heads(files)).toEqual(before);
    for (const n of NAMES) expect(branches(files[n]).map((b) => b.name)).toEqual(["main"]);
  });

  it("all or nothing: a peer changing the same row on a source blocks the whole merge, and the other databases do not move", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    const before = heads(files);
    let peerHead: unknown;
    await expect(
      run({
        dataDir: dir,
        log: quiet,
        hooks: {
          beforeMerge: (f) => {
            const db = openDb(f.catalog, "main");
            try {
              db.exec("UPDATE products SET price_cents = 1234 WHERE id = 1");
              db.prepare("SELECT dolt_commit('-Am', ?)").get("peer price change");
            } finally {
              db.close();
            }
            peerHead = branchHead(f.catalog, "main");
          }
        }
      })
    ).rejects.toThrow(/conflict/i);
    expect(branchHead(files.crm, "main")).toBe(before.crm);
    expect(branchHead(files.orders, "main")).toBe(before.orders);
    expect(branchHead(files.catalog, "main")).toBe(peerHead); // only the peer's own commit is there
    expect(rows(files.catalog, "main", "SELECT price_cents FROM products WHERE id = 1")[0]?.price_cents).toBe(1234);
    for (const n of NAMES) expect(branches(files[n]).map((b) => b.name)).toEqual(["main"]);
  });

  it("mergeBack's validate hook refuses a merge that would break a reference between databases although nothing conflicts", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    const before = heads(files);
    let peerHead: unknown;
    await expect(
      run({
        dataDir: dir,
        log: quiet,
        hooks: {
          beforeMerge: (f) => {
            // a peer deletes cust-0001 on crm's main; order 100 in orders.db still points to it. No row conflicts anywhere.
            const db = openDb(f.crm, "main");
            try {
              db.exec("DELETE FROM addresses WHERE customer_id = 'cust-0001'; DELETE FROM customers WHERE id = 'cust-0001'");
              db.prepare("SELECT dolt_commit('-Am', ?)").get("peer removes a customer");
            } finally {
              db.close();
            }
            peerHead = branchHead(f.crm, "main");
          }
        }
      })
    ).rejects.toThrow(/validate hook.*order 100 refers to the missing customer cust-0001/);
    expect(branchHead(files.orders, "main")).toBe(before.orders);
    expect(branchHead(files.catalog, "main")).toBe(before.catalog);
    expect(branchHead(files.crm, "main")).toBe(peerHead);
    for (const n of NAMES) expect(branches(files[n]).map((b) => b.name)).toEqual(["main"]);
  });

  it("the merge step refuses an import that contradicts graph B, before anything is written", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    const before = heads(files);
    // graph B sets product 1 to 11.00; this list says 99.00 for the same row
    await expect(run({ dataDir: dir, log: quiet, priceList: JSON.stringify([{ sku: "sku-000001", name: "Anvil", price: 99 }]) })).rejects.toThrow(/price_cents/);
    expect(heads(files)).toEqual(before);
  });

  it("rejects a malformed or hostile price list at the trust boundary", async () => {
    const dir = makeTempDir("dlw-real-");
    const files = await seedOnly(dir);
    const before = heads(files);
    for (const bad of ["not json", "{}", '[{"sku":1}]', '[{"sku":"x\'); DROP TABLE products;--","name":"n","price":1}]', '[{"sku":"sku-000020","name":"n","price":-1}]']) {
      await expect(run({ dataDir: dir, log: quiet, priceList: bad })).rejects.toThrow();
    }
    expect(heads(files)).toEqual(before);
    expect(rows(files.catalog, "main", "SELECT count(*) AS n FROM products")[0]?.n).toBe(6);
  });
});

describe("examples/realistic: run as a consumer would (built package, plain node)", () => {
  beforeAll(() => {
    const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(cli)) execFileSync(process.execPath, [cli, "run", "build"], { cwd: root, stdio: "pipe" });
    else execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe", shell: process.platform === "win32" });
  });

  const stripFlags = Number(process.versions.node.split(".")[0]) >= 24 ? [] : ["--experimental-strip-types"];

  it("node examples/realistic/main.ts prints the integrity report and exits 0, with and without --data", () => {
    for (const extra of [[], ["--data", makeTempDir("dlw-real-")]]) {
      const r = spawnSync(process.execPath, [...stripFlags, path.join("examples", "realistic", "main.ts"), ...extra], { cwd: root, encoding: "utf8" });
      const stderr = r.stderr.split(/\r?\n/).filter((l) => l.trim() !== "" && !l.includes("(node:") && !l.includes("--trace-warnings")).join("\n");
      expect(stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("databases: crm=created, catalog=created, orders=created");
      expect(r.stdout).toContain("housekeeping: no leftover sandboxes");
      expect(r.stdout).toContain("change set: 14 inserts, 8 updates, 5 deletes in 7 tables, 27 statements");
      expect(r.stdout).toContain("all 16 integrity checks passed");
    }
  });

  it("a missing --data folder is an error, not a silent creation", () => {
    const r = spawnSync(process.execPath, [...stripFlags, path.join("examples", "realistic", "main.ts"), "--data", path.join(makeTempDir("dlw-real-"), "nope")], { cwd: root, encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("does not exist");
  });
});
