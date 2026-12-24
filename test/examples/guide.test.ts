// GUIDE.md is the one self-contained document for app builders, so it must stay true. This file (1) checks that it names every
// public name and error code, and (2) runs the flows it teaches, written the way the guide writes them.
import { readConflicts as libraryReadConflicts } from "../../src/conflicts.js";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { branchHead, branches, rows } from "../support/inspect.js";
import { openDb } from "../support/driver.js";
import * as lib from "../../src/index.js";
import {
  DoltLiteInstance, LibraryError, Workspace, WorkspaceOperationError, compactDatabase, createDatabase, deleteSandboxes, doltliteAdapter,
  listSandboxes, type MergePreview, type MergeValidationView, type MergeValidator
} from "../../src/index.js";
import type { Mapping, Row } from "../../src/mapper/index.js";
import { LIBRARY_ERROR_CODES } from "../../src/errors.js";
import { TEST_HOOK } from "../../src/internal/test-hooks.js";
import * as mapper from "../../src/mapper/index.js";
import { boolean01, compose, converter, defineMapping, diff, field, merge, order, toSql, type ChangeSet } from "../../src/mapper/index.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const guide = fs.readFileSync(path.join(root, "GUIDE.md"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { files: string[] };

describe("GUIDE.md names everything", () => {
  it("is shipped in the package", () => {
    expect(pkg.files).toContain("GUIDE.md");
  });

  it("mentions every public Workspace method and library export", () => {
    const methods = Object.getOwnPropertyNames(Workspace.prototype).filter((m) => m !== "constructor" && !m.startsWith("_"));
    for (const m of methods) {
      if (["allInstances"].includes(m)) continue; // internal use by the hints module
      expect(guide, `method ${m}`).toContain(m);
    }
    for (const name of Object.keys(lib)) expect(guide, `export ${name}`).toContain(name);
  });

  it("mentions every library error code, every mapper export and mapper error code, and every WorkspaceOperationError field", () => {
    for (const code of LIBRARY_ERROR_CODES) expect(guide, `code ${code}`).toContain(code);
    for (const name of Object.keys(mapper)) expect(guide, `mapper export ${name}`).toContain(name); // the guide must be enough on its own
    for (const code of ["INVALID_MAPPING", "MISSING_SOURCE", "MISSING_KEY", "ORPHAN_ROW", "DUPLICATE_ROW", "DANGLING_REFERENCE", "VALIDATION_FAILED", "INVALID_VALUE", "CHANGESET_CONFLICT", "DEPENDENCY_CYCLE"]) {
      expect(guide, `mapper code ${code}`).toContain(code);
    }
    for (const f of ["operation", "outcomes", "reports", "partial", "problems"]) expect(guide).toContain(`\`${f}\``);
  });

  it("every in-page link points at a heading that exists", () => {
    const slug = (h: string) => h.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-");
    const headings = new Set([...guide.matchAll(/^#{2,4} (.+)$/gm)].map((m) => slug(m[1] as string)));
    for (const m of guide.matchAll(/\]\(#([^)]+)\)/g)) expect(headings.has(m[1] as string), `link #${m[1]}`).toBe(true);
  });
});

const committer = { name: "Guide Test", email: "guide@example.invalid" };

describe("GUIDE.md section 3: the first program", () => {
  it("creates if missing (twice is fine), edits two databases, merges all or nothing; section 8.A's query fits the schema", async () => {
    const dir = makeTempDir("dlw-guide-");
    async function ensure(file: string, schema: string): Promise<void> {
      try {
        await createDatabase(file, { schema, commitMessage: "schema v1", committer });
      } catch (error) {
        if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error;
      }
    }
    const catalog = path.join(dir, "catalog.db");
    const billing = path.join(dir, "billing.db");
    for (let i = 0; i < 2; i++) {
      await ensure(catalog, "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);");
      await ensure(billing, "CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL);");
    }
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("catalog", catalog);
      await ws.attachInstance("billing", billing);
      await ws.executeInstance("catalog", "INSERT INTO products(name, price_cents) VALUES (?, ?)", ["Anvil", 1000]);
      await ws.executeInstance("billing", "INSERT INTO invoices(customer_id, total_cents) VALUES (?, ?)", ["cust-0001", 1000]);
      const found = (await ws.queryInstance("catalog", "SELECT id, name FROM products ORDER BY id")) as { id: number; name: string }[];
      expect(found).toEqual([{ id: 1, name: "Anvil" }]);
      await ws.saveWork("first product and invoice");
      await ws.mergeBack();
      await ws.destroy();
    } catch (error) {
      if (error instanceof WorkspaceOperationError && error.partial) throw error;
      await ws.destroy({ discard: true }).catch(() => undefined);
      throw error;
    }
    expect(rows(catalog, "main", "SELECT id, name, price_cents FROM products WHERE active = 1")).toEqual([{ id: 1, name: "Anvil", price_cents: 1000 }]);
    expect(rows(billing, "main", "SELECT total_cents FROM invoices")).toEqual([{ total_cents: 1000 }]);
  });
});

/** The helper of section 7.1 (plus a test-only `setup` seam). */
async function inWorkspace<T>(files: { [id: string]: string }, message: string, work: (ws: Workspace) => Promise<T>, validate?: MergeValidator, setup?: (ws: Workspace) => void): Promise<T> {
  const ws = new Workspace({ defaultSourceBranch: "main", committer });
  setup?.(ws);
  try {
    for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
    const result = await work(ws);
    await ws.saveWork(message);
    await ws.mergeBack(validate === undefined ? {} : { validate });
    await ws.destroy();
    return result;
  } catch (error) {
    if (error instanceof WorkspaceOperationError && error.partial) throw error;
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}

async function twoDbs(): Promise<{ crm: string; orders: string }> {
  const dir = makeTempDir("dlw-guide-");
  const crm = await createDatabase(path.join(dir, "crm.db"), { schema: "CREATE TABLE customers(id TEXT PRIMARY KEY, name TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'free');", committer });
  const orders = await createDatabase(path.join(dir, "orders.db"), { schema: "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL);", committer });
  return { crm, orders };
}

function peerCommit(file: string, sql: string): void {
  const peer = openDb(file, "main");
  try { peer.exec(sql); peer.prepare("SELECT dolt_commit('-Am', ?)").get("peer"); } finally { peer.close(); }
}

describe("GUIDE.md sections 5 to 7: merging and life cycles", () => {
  it("7.1 inWorkspace merges on success and leaves the real data untouched on failure", async () => {
    const files = await twoDbs();
    await inWorkspace(files, "add", async (ws) => { await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "Customer One"]); });
    expect(rows(files.crm, "main", "SELECT id FROM customers")).toEqual([{ id: "cust-0001" }]);
    const head = branchHead(files.crm, "main");
    await expect(inWorkspace(files, "bad", async (ws) => {
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0002", "Two"]);
      await ws.executeInstance("orders", "INSERT INTO orders(id) VALUES (?)", [1]); // NOT NULL violation
    })).rejects.toThrow();
    expect(branchHead(files.crm, "main")).toBe(head);
    expect(branches(files.crm).map((b) => b.name)).toEqual(["main"]);
  });

  it("7.1 a peer's conflicting change blocks the merge (not partial); the sandboxes are discarded, nothing merged", async () => {
    const files = await twoDbs();
    await inWorkspace(files, "seed", async (ws) => { await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "Customer One"]); });
    const err = await inWorkspace(files, "mine", async (ws) => {
      await ws.executeInstance("crm", "UPDATE customers SET tier = 'pro' WHERE id = ?", ["cust-0001"]);
      peerCommit(files.crm, "UPDATE customers SET tier = 'enterprise' WHERE id = 'cust-0001'");
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceOperationError);
    expect((err as WorkspaceOperationError).partial).toBe(false);
    expect((err as WorkspaceOperationError).reports.find((r) => r.instanceId === "crm")?.dataConflicts[0]?.table).toBe("customers");
    expect(rows(files.crm, "main", "SELECT tier FROM customers")).toEqual([{ tier: "enterprise" }]);
    expect(branches(files.crm).map((b) => b.name)).toEqual(["main"]);
  });

  it("6/7.1 after a partial merge the helper keeps the sandboxes, and mergeBack finishes the job", async () => {
    const files = await twoDbs();
    let kept: Workspace | undefined;
    const err = await inWorkspace(files, "two", async (ws) => {
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "One"]);
      await ws.executeInstance("orders", "INSERT INTO orders(customer_id, status) VALUES (?, 'new')", ["cust-0001"]);
    }, undefined, (ws) => {
      kept = ws;
      (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = (p: string) => { if (p === "beforeCommit:orders") throw new Error("disk hiccup"); };
    }).catch((e: unknown) => e);
    expect((err as WorkspaceOperationError).partial).toBe(true);
    const ws = kept as Workspace;
    (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = () => undefined;
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["skipped", "succeeded"]);
    await ws.destroy();
    expect(rows(files.orders, "main", "SELECT customer_id FROM orders")).toEqual([{ customer_id: "cust-0001" }]);
  });

  it("6/10 the validate hook catches a reference a peer broke without any conflict", async () => {
    const files = await twoDbs();
    await inWorkspace(files, "seed", async (ws) => { await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0042", "N"]); });
    const validate = async (view: MergeValidationView) => {
      const customers = new Set(((await view.query("crm", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
      const orders = (await view.query("orders", "SELECT id, customer_id FROM orders")) as { id: number; customer_id: string }[];
      return orders.filter((o) => !customers.has(o.customer_id)).map((o) => `order ${o.id} refers to the missing customer ${o.customer_id}`);
    };
    const err = await inWorkspace(files, "order", async (ws) => {
      await ws.executeInstance("orders", "INSERT INTO orders(id, customer_id, status) VALUES (7, ?, 'new')", ["cust-0042"]);
      peerCommit(files.crm, "DELETE FROM customers WHERE id = 'cust-0042'");
    }, validate).catch((e: unknown) => e);
    expect((err as WorkspaceOperationError).problems).toEqual(["order 7 refers to the missing customer cust-0042"]);
    expect(rows(files.orders, "main", "SELECT count(*) AS n FROM orders")[0]?.n).toBe(0);
  });

  it("6 conflict rows: in a merge-back preview our_* is the source and their_* the sandbox; a row resolution uses its key", async () => {
    const files = await twoDbs();
    await inWorkspace(files, "seed", async (ws) => { await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "One"]); });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("crm", files.crm);
      await ws.executeInstance("crm", "UPDATE customers SET tier = 'mine' WHERE id = 'cust-0001'");
      await ws.saveWork("mine");
      peerCommit(files.crm, "UPDATE customers SET tier = 'theirs' WHERE id = 'cust-0001'");
      const preview = await ws.previewMerge({ includeRows: true, rowLimit: 20 });
      const row = preview.instances[0]?.dataConflicts[0]?.rows?.[0] as Record<string, unknown>;
      expect([row.base_tier, row.our_tier, row.their_tier, row.our_diff_type]).toEqual(["free", "theirs", "mine", "modified"]);
      await ws.mergeBack({ resolutions: { crm: { tables: { customers: { rows: [{ pk: { id: "cust-0001" }, take: "sandbox" }] } } } } });
      expect(rows(files.crm, "main", "SELECT tier FROM customers")).toEqual([{ tier: "mine" }]);
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("5 the workspace stays usable after mergeBack, and parallel calls are safe", async () => {
    const files = await twoDbs();
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("crm", files.crm);
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES ('cust-0001', 'One')");
      await ws.saveWork("one");
      await ws.mergeBack();
      expect((await ws.status())[0]?.behindSource).toBeGreaterThan(0);
      await Promise.all([2, 3, 4, 5].map((n) => ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, 'N')", [`cust-000${n}`])));
      await ws.saveWork("more");
      expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["succeeded"]);
      expect(rows(files.crm, "main", "SELECT count(*) AS n FROM customers")[0]?.n).toBe(5);
    } finally {
      await ws.destroy();
    }
  });

  it("6 refusals throw from previewMerge instead of returning clean: false", async () => {
    const files = await twoDbs();
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("crm", files.crm);
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES ('cust-0001', 'One')");
      await expect(ws.previewMerge()).rejects.toMatchObject({ code: "UNSAVED_WORK" });
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("7.2 review before merge: diff and preview first, reject discards, approve merges", async () => {
    const files = await twoDbs();
    for (const approved of [false, true]) {
      const ws = new Workspace({ defaultSourceBranch: "main", committer });
      await ws.attachInstance("crm", files.crm);
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", [approved ? "cust-0002" : "cust-0001", "Name"]);
      await ws.saveWork("proposed changes");
      const changes = await ws.diff({ includeRows: true, limit: 50 });
      const preview = await ws.previewMerge({ includeRows: true });
      expect(changes[0]?.tables.map((t) => t.name)).toEqual(["customers"]);
      if (approved && preview.clean) { await ws.mergeBack(); await ws.destroy(); } else await ws.destroy({ discard: true });
    }
    expect(rows(files.crm, "main", "SELECT id FROM customers")).toEqual([{ id: "cust-0002" }]);
  });

  it("7.4 runJob: resumes the sandbox a crashed run left, finishes, records done, and does nothing when done", async () => {
    type JobState = "started" | "merged" | "done";
    interface Job { id: string; sandboxBranchName: string; files: Record<string, string>; sourceBranch: string; state: JobState }
    async function runJob(job: Job, work: (ws: Workspace) => Promise<void>, save: (job: Job) => Promise<void>): Promise<void> {
      if (job.state === "done") return;
      const ws = new Workspace({ defaultSourceBranch: job.sourceBranch, sandboxBranchName: job.sandboxBranchName, committer });
      for (const [id, file] of Object.entries(job.files)) {
        try {
          await ws.attachInstance(id, file);
        } catch (error) {
          if (!(error instanceof LibraryError) || error.code !== "SANDBOX_EXISTS") throw error;
          await ws.attachInstance(id, file, { resume: true });
        }
      }
      if (job.state === "started") {
        await work(ws);
        await ws.saveWork(`job ${job.id}`);
        await ws.mergeBack();
        await save({ ...job, state: "merged" });
      }
      await ws.destroy();
      await save({ ...job, state: "done" });
    }
    const files = await twoDbs();
    let stored: Job = { id: "4711", sandboxBranchName: "ws-job-4711", files, sourceBranch: "main", state: "started" };
    const save = async (j: Job) => { stored = j; };
    const work = async (ws: Workspace) => {
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES ('cust-0001', 'One') ON CONFLICT(id) DO UPDATE SET name = excluded.name");
    };
    // a crashed run left its sandbox on crm, with the work already saved once
    const db = openDb(files.crm, "main");
    try { db.prepare("SELECT dolt_branch('ws-job-4711')").get(); } finally { db.close(); }
    const sb = openDb(files.crm, "ws-job-4711");
    try { sb.exec("INSERT INTO customers(id, name) VALUES ('cust-0001', 'One')"); sb.prepare("SELECT dolt_commit('-Am', 'before the crash')").get(); } finally { sb.close(); }

    await runJob(stored, work, save);
    expect(stored.state).toBe("done");
    expect(rows(files.crm, "main", "SELECT id, name FROM customers")).toEqual([{ id: "cust-0001", name: "One" }]); // the work ran twice, harmlessly
    for (const f of [files.crm, files.orders]) expect(branches(f).map((b) => b.name)).toEqual(["main"]);
    const head = branchHead(files.crm, "main");
    await runJob(stored, work, save);
    expect(branchHead(files.crm, "main")).toBe(head);
  });

  it("7.8 housekeeping: leftovers listed, safe ones deleted, live ones kept, then compacted", async () => {
    const files = await twoDbs();
    const db = openDb(files.crm, "main");
    try { db.prepare("SELECT dolt_branch('ws-dead')").get(); db.prepare("SELECT dolt_branch('ws-live-job')").get(); } finally { db.close(); }
    const live = new Set(["ws-live-job"]);
    const leftovers = (await listSandboxes(files.crm)).filter((x) => !live.has(x.name));
    expect(leftovers.map((x) => x.name)).toEqual(["ws-dead"]);
    expect(await deleteSandboxes(files.crm, leftovers.map((x) => x.name))).toEqual([{ name: "ws-dead", status: "deleted" }]);
    expect(await compactDatabase(files.crm)).toMatch(/chunks/);
    expect(branches(files.crm).map((b) => b.name)).toEqual(["main", "ws-live-job"]);
  });

  it("7.7/13 agentView: the agent works and saves, sees no paths and cannot merge; the host merges", async () => {
    const files = await twoDbs();
    const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "Agent 1", email: "agent1@example.invalid" } });
    try {
      await ws.attachInstance("crm", files.crm);
      const agentApi = ws.agentView();
      await agentApi.executeInstance("crm", "INSERT INTO customers(id, name) VALUES ('cust-0001', 'One')");
      await agentApi.saveWork("agent work");
      expect(JSON.stringify(await agentApi.describe())).not.toContain("crm.db");
      expect("mergeBack" in agentApi).toBe(false);
      await ws.mergeBack();
      expect(rows(files.crm, "main", "SELECT id FROM customers")).toEqual([{ id: "cust-0001" }]);
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("6 retrying helper retries only retryable errors", async () => {
    async function retrying<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
      for (let i = 1; ; i++) {
        try { return await call(); }
        catch (error) {
          const retryable = (error as { retryable?: boolean }).retryable === true ||
            (error instanceof WorkspaceOperationError && error.outcomes.some((o) => o.error?.retryable));
          if (!retryable || i >= attempts) throw error;
        }
      }
    }
    let calls = 0;
    expect(await retrying(async () => { calls++; if (calls < 3) throw Object.assign(new Error("busy"), { retryable: true }); return "ok"; })).toBe("ok");
    calls = 0;
    await expect(retrying(async () => { calls++; throw new Error("permanent"); })).rejects.toThrow("permanent");
    expect(calls).toBe(1);
  });
});

describe("GUIDE.md section 8: connecting a domain model", () => {
  it("8.B a hand-written unit of work produces correct parameterized SQL", async () => {
    type Op =
      | { kind: "insert"; db: string; table: string; row: Record<string, unknown> }
      | { kind: "update"; db: string; table: string; where: Record<string, unknown>; set: Record<string, unknown> }
      | { kind: "delete"; db: string; table: string; where: Record<string, unknown> };
    const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;
    class UnitOfWork {
      private ops: Op[] = [];
      insert(db: string, table: string, row: Record<string, unknown>): void { this.ops.push({ kind: "insert", db, table, row }); }
      update(db: string, table: string, where: Record<string, unknown>, set: Record<string, unknown>): void { this.ops.push({ kind: "update", db, table, where, set }); }
      delete(db: string, table: string, where: Record<string, unknown>): void { this.ops.push({ kind: "delete", db, table, where }); }
      async flush(ws: Workspace): Promise<void> {
        for (const op of this.ops) {
          if (op.kind === "insert") {
            const cols = Object.keys(op.row);
            await ws.executeInstance(op.db, `INSERT INTO ${q(op.table)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => op.row[c]));
          } else if (op.kind === "update") {
            const set = Object.keys(op.set), where = Object.keys(op.where);
            await ws.executeInstance(op.db, `UPDATE ${q(op.table)} SET ${set.map((c) => `${q(c)} = ?`).join(", ")} WHERE ${where.map((c) => `${q(c)} = ?`).join(" AND ")}`, [...set.map((c) => op.set[c]), ...where.map((c) => op.where[c])]);
          } else {
            const where = Object.keys(op.where);
            await ws.executeInstance(op.db, `DELETE FROM ${q(op.table)} WHERE ${where.map((c) => `${q(c)} = ?`).join(" AND ")}`, where.map((c) => op.where[c]));
          }
        }
        this.ops = [];
      }
    }
    const files = await twoDbs();
    await inWorkspace(files, "uow", async (ws) => {
      const uow = new UnitOfWork();
      uow.insert("crm", "customers", { id: "cust-0001", name: "x'); DROP TABLE customers;--" });
      uow.insert("crm", "customers", { id: "cust-0002", name: "Two" });
      uow.update("crm", "customers", { id: "cust-0002" }, { tier: "pro" });
      uow.delete("crm", "customers", { id: "cust-0001" });
      await uow.flush(ws);
    });
    expect(rows(files.crm, "main", "SELECT id, tier FROM customers")).toEqual([{ id: "cust-0002", tier: "pro" }]);
  });

  it("8.C the first mapping: edit objects, diff, apply", async () => {
    class Money { readonly cents: number; private constructor(c: number) { this.cents = c; } static cents(c: number) { return new Money(c); } }
    class Product { id: number | undefined; name: string; price: Money; active: boolean; constructor(id: number | undefined, name: string, price: Money, active: boolean) { this.id = id; this.name = name; this.price = price; this.active = active; } }
    const money = converter<Money, number>((v) => Money.cents(Number(v)), (m) => m.cents);
    const catalog = defineMapping({
      entities: {
        product: {
          source: "products",
          key: ["id"],
          fields: { id: "id", name: "name", price: field("price_cents", money), active: field("active", boolean01) },
          create: (p) => new Product(p.id as number, p.name as string, p.price as Money, p.active as boolean),
          target: { db: "catalog", table: "products" },
          newKey: (_p, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
          assignKey: (p: Product, key) => { p.id = Number(key.id); }
        }
      }
    });
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), {
      schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1); INSERT INTO products VALUES (1, 'Anvil', 1000, 1);",
      committer
    });
    await inWorkspace({ catalog: file }, "mapper", async (ws) => {
      const found = (await ws.queryInstance("catalog", "SELECT id, name, price_cents, active FROM products")) as Record<string, unknown>[];
      const { roots, snapshot } = compose<{ product: Product[] }>(catalog, { products: found });
      roots.product[0]!.price = Money.cents(1100);
      roots.product.push(new Product(undefined, "Rope", Money.cents(250), true));
      const change = diff(catalog, snapshot, roots);
      for (const s of toSql(order(change, [catalog]))) await ws.executeInstance(s.db, s.sql, s.params);
    });
    expect(rows(file, "main", "SELECT id, name, price_cents, active FROM products ORDER BY id")).toEqual([
      { id: 1, name: "Anvil", price_cents: 1100, active: 1 },
      { id: 2, name: "Rope", price_cents: 250, active: 1 }
    ]);
  });

  it("8.D a change set built from events (no snapshot, no toRows) goes through merge, order and toSql", async () => {
    function fromOrderPlaced(event: { orderId: number; customerId: string; lines: { sku: string; qty: number }[] }): ChangeSet {
      return {
        version: 1,
        tables: [
          { db: "orders", table: "orders", keyColumns: ["id"], inserts: [{ id: event.orderId, customer_id: event.customerId, status: "new" }], updates: [], deletes: [] },
          { db: "orders", table: "order_lines", keyColumns: ["order_id", "line_no"], inserts: event.lines.map((l, i) => ({ order_id: event.orderId, line_no: i + 1, sku: l.sku, qty: l.qty })), updates: [], deletes: [] }
        ]
      };
    }
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "orders.db"), {
      schema: "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL); CREATE TABLE order_lines(order_id INTEGER NOT NULL, line_no INTEGER NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL, PRIMARY KEY(order_id, line_no));",
      committer
    });
    const events = [
      { orderId: 1, customerId: "cust-0001", lines: [{ sku: "sku-000001", qty: 2 }, { sku: "sku-000002", qty: 1 }] },
      { orderId: 2, customerId: "cust-0002", lines: [{ sku: "sku-000001", qty: 5 }] }
    ];
    await inWorkspace({ orders: file }, "events", async (ws) => {
      const change = merge(events.map(fromOrderPlaced));
      const steps = order(change, [], [{ table: { db: "orders", table: "order_lines" }, after: { db: "orders", table: "orders" } }]);
      expect(steps.map((s) => s.table).slice(0, 2)).toEqual(["orders", "orders"]);
      for (const s of toSql(steps)) await ws.executeInstance(s.db, s.sql, s.params);
    });
    expect(rows(file, "main", "SELECT count(*) AS n FROM order_lines")[0]?.n).toBe(3);
    expect(() => merge([fromOrderPlaced(events[0]!), { ...fromOrderPlaced({ ...events[0]!, customerId: "other" }) }])).toThrow(mapper.ChangeSetConflictError);
  });
});

// ---- section 6 (what conflicts), 7.9 (resolving in objects), 11 (peer), 4 (standalone instance), 8.C (relations) ----------

/** Section 11's peer helper, as written there. */
async function peerCommits(file: string, statements: string[], message: string): Promise<string> {
  const peer = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer: { name: "Peer", email: "peer@example.invalid" } });
  try {
    for (const sql of statements) await peer.execute(sql);
    await peer.add();
    return await peer.commit(message);
  } finally {
    await peer.close();
  }
}

// 7.9's helper, as written there
type RowChange = "added" | "modified" | "removed";
interface ColumnConflict { column: string; base: unknown; sandbox: unknown; source: unknown; conflicting: boolean }
interface RowConflict {
  instanceId: string; table: string; key: Record<string, unknown>;
  base: Record<string, unknown> | null; sandbox: Record<string, unknown> | null; source: Record<string, unknown> | null;
  sandboxChange: RowChange; sourceChange: RowChange; columns: ColumnConflict[];
}
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
function readConflicts(preview: MergePreview, direction: "merge" | "sync", keyColumns: (instanceId: string, table: string) => readonly string[]): RowConflict[] {
  const sandboxSide = direction === "merge" ? "their" : "our";
  const sourceSide = direction === "merge" ? "our" : "their";
  const out: RowConflict[] = [];
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (t.rows ?? []) as Record<string, unknown>[];
      if (rows.length < t.count) throw new Error(`${report.instanceId}.${t.table}: ${t.count} conflicting rows but only ${rows.length} read; raise rowLimit`);
      for (const r of rows) {
        const cols = Object.keys(r).filter((k) => k.startsWith("base_")).map((k) => k.slice("base_".length));
        const version = (side: string, gone: boolean): Record<string, unknown> | null =>
          gone ? null : Object.fromEntries(cols.map((c) => [c, r[`${side}_${c}`]]));
        const sandboxChange = r[`${sandboxSide}_diff_type`] as RowChange;
        const sourceChange = r[`${sourceSide}_diff_type`] as RowChange;
        const base = version("base", sandboxChange === "added" && sourceChange === "added");
        const sandbox = version(sandboxSide, sandboxChange === "removed");
        const source = version(sourceSide, sourceChange === "removed");
        const some = (sandbox ?? source ?? base) as Record<string, unknown>;
        const key = Object.fromEntries(keyColumns(report.instanceId, t.table).map((c) => [c, some[c]]));
        const columns = cols
          .map((c) => ({ column: c, base: base?.[c] ?? null, sandbox: sandbox?.[c] ?? null, source: source?.[c] ?? null }))
          .filter((x) => !(sameValue(x.base, x.sandbox) && sameValue(x.base, x.source)))
          .map((x) => ({ ...x, conflicting: sandbox !== null && source !== null && !sameValue(x.sandbox, x.base) && !sameValue(x.source, x.base) && !sameValue(x.sandbox, x.source) }));
        out.push({ instanceId: report.instanceId, table: t.table, key, base, sandbox, source, sandboxChange, sourceChange, columns });
      }
    }
  }
  return out;
}

// the products of 8.C's first mapping
class GMoney { readonly cents: number; private constructor(c: number) { this.cents = c; } static cents(c: number) { return new GMoney(c); } }
class GProduct { id: number | undefined; name: string; price: GMoney; active: boolean; constructor(id: number | undefined, name: string, price: GMoney, active: boolean) { this.id = id; this.name = name; this.price = price; this.active = active; } }
const gmoney = converter<GMoney, number>((v) => GMoney.cents(Number(v)), (m) => m.cents);
const gcatalog = defineMapping({
  entities: {
    product: {
      source: "products", key: ["id"],
      fields: { id: "id", name: "name", price: field("price_cents", gmoney), active: field("active", boolean01) },
      create: (p) => new GProduct(p.id as number, p.name as string, p.price as GMoney, p.active as boolean),
      target: { db: "catalog", table: "products" },
      newKey: (_p, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
      assignKey: (p: GProduct, key) => { p.id = Number(key.id); }
    }
  }
});

// 7.9's loop, as written there
type Decision = { take: "mine" } | { take: "theirs" } | { take: "values"; values: Record<string, unknown> };
type Decide = (conflicts: RowConflict[]) => Promise<Decision[]>;
const blockedByConflicts = (e: unknown): e is WorkspaceOperationError =>
  e instanceof WorkspaceOperationError && !e.partial && e.problems.length === 0 && e.reports.some((r) => r.dataConflicts.length > 0);
function setColumn(p: GProduct, column: string, value: unknown): void {
  if (column === "name") p.name = String(value);
  else if (column === "price_cents") p.price = GMoney.cents(Number(value));
  else if (column === "active") p.active = Number(value) === 1;
}
function applyDecision(products: GProduct[], c: RowConflict, d: Decision): void {
  if (d.take === "theirs") return;
  const id = Number(c.key.id);
  let p = products.find((x) => x.id === id);
  if (d.take === "mine" && c.sandbox === null) {
    if (p !== undefined) products.splice(products.indexOf(p), 1);
    return;
  }
  if (p === undefined) {
    const from = (c.sandbox ?? c.base) as Record<string, unknown>;
    p = new GProduct(id, String(from.name), GMoney.cents(Number(from.price_cents)), Number(from.active) === 1);
    products.push(p);
  }
  if (d.take === "mine") {
    for (const col of c.columns) if (!sameValue(col.sandbox, col.base)) setColumn(p, col.column, col.sandbox);
  } else {
    for (const [column, value] of Object.entries(d.values)) setColumn(p, column, value);
  }
}
async function mergeResolvingInObjects(ws: Workspace, decide: Decide, attempts = 3): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await ws.mergeBack(); return; }
    catch (error) { if (!blockedByConflicts(error) || attempt >= attempts) throw error; }
    const preview = await ws.previewMerge({ includeRows: true, rowLimit: 1000 });
    const conflicts = readConflicts(preview, "merge", () => ["id"]);
    const decisions = await decide(conflicts);
    try {
      await ws.syncFromSource({
        conflicts: await libraryReadConflicts(ws, preview),
        resolutions: Object.fromEntries(preview.instances.map((r) => [r.instanceId, { default: "source" as const }]))
      });
    } catch (error) {
      if (error instanceof WorkspaceOperationError && error.conflictsChanged && attempt < attempts) continue;
      throw error;
    }
    const found = (await ws.queryInstance("catalog", "SELECT id, name, price_cents, active FROM products")) as Record<string, unknown>[];
    const { roots, snapshot } = compose<{ product: GProduct[] }>(gcatalog, { products: found });
    conflicts.forEach((c, i) => applyDecision(roots.product, c, decisions[i] ?? { take: "theirs" }));
    for (const s of toSql(order(diff(gcatalog, snapshot, roots), [gcatalog]))) await ws.executeInstance(s.db, s.sql, s.params);
    await ws.saveWork(`resolve ${conflicts.length} merge conflict(s)`);
  }
}

const PRODUCTS = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);";

describe("GUIDE.md section 6 and 7.9: what conflicts, and resolving conflicts in objects", () => {
  it("6 the conflict table: cell-level merge, same value, modify/delete, delete/delete, add/add", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), {
      schema: PRODUCTS + " INSERT INTO products VALUES (1,'a',100,1),(2,'b',200,1),(3,'c',300,1),(4,'d',400,1),(5,'e',500,1);", committer
    });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("catalog", file);
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 110 WHERE id = 1"); // peer: name -> clean
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 222 WHERE id = 2"); // peer: same value -> clean
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 330 WHERE id = 3"); // peer: 333 -> conflict
      await ws.executeInstance("catalog", "UPDATE products SET name = 'd2' WHERE id = 4");       // peer: delete -> conflict
      await ws.executeInstance("catalog", "DELETE FROM products WHERE id = 5");                 // peer: delete -> clean
      await ws.executeInstance("catalog", "INSERT INTO products VALUES (6, 'mine', 600, 1)");   // peer: other id 6 -> conflict
      await ws.saveWork("mine");
      await peerCommits(file, [
        "UPDATE products SET name = 'a-peer' WHERE id = 1", "UPDATE products SET price_cents = 222 WHERE id = 2", "UPDATE products SET price_cents = 333 WHERE id = 3",
        "DELETE FROM products WHERE id = 4", "DELETE FROM products WHERE id = 5", "INSERT INTO products VALUES (6, 'peer', 650, 1)"
      ], "peer");
      const preview = await ws.previewMerge({ includeRows: true });
      const conflicts = readConflicts(preview, "merge", () => ["id"]);
      expect(conflicts.map((c) => [c.key.id, c.sandboxChange, c.sourceChange])).toEqual([[3, "modified", "modified"], [4, "modified", "removed"], [6, "added", "added"]]);
      const c3 = conflicts[0]!;
      expect(c3.columns).toEqual([{ column: "price_cents", base: 300, sandbox: 330, source: 333, conflicting: true }]);
      expect(conflicts[1]!.source).toBeNull();
      expect(conflicts[2]!.base).toBeNull();
      // the same conflicts from a sync preview, oriented the same way by the helper
      const viaSync = readConflicts(await ws.previewSync({ includeRows: true }), "sync", () => ["id"]);
      expect(viaSync.map((c) => [c.key.id, c.sandboxChange, c.sourceChange, c.columns])).toEqual(conflicts.map((c) => [c.key.id, c.sandboxChange, c.sourceChange, c.columns]));
      // a refused mergeBack carries counts only
      const refused = await ws.mergeBack().then(() => undefined, (e: unknown) => e);
      expect(blockedByConflicts(refused)).toBe(true);
      expect((refused as WorkspaceOperationError).reports[0]!.dataConflicts[0]!.rows).toBeUndefined();
      await ws.destroy({ discard: true });
    } catch (error) {
      await ws.destroy({ discard: true }).catch(() => undefined);
      throw error;
    }
  });

  it("6 a plan takes whole rows: take sandbox reverts the peer's edit of another column of that row", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), { schema: PRODUCTS + " INSERT INTO products VALUES (1,'Anvil',1000,1);", committer });
    await inWorkspace({ catalog: file }, "price", async (ws) => {
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 1100 WHERE id = 1");
      await ws.saveWork("price");
      await peerCommits(file, ["UPDATE products SET price_cents = 1200, name = 'Anvil Pro' WHERE id = 1"], "peer");
      await ws.mergeBack({ resolutions: { catalog: { tables: { products: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } } });
    });
    expect(rows(file, "main", "SELECT name, price_cents FROM products")).toEqual([{ name: "Anvil", price_cents: 1100 }]); // the peer's name is gone
  });

  it("7.9 the loop resolves column by column in objects, then merges cleanly; the peer's other changes survive", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), {
      schema: PRODUCTS + " INSERT INTO products VALUES (1,'Anvil',1000,1),(2,'Rope',200,1),(3,'Hammer',300,1),(4,'Nails',400,1),(5,'Saw',500,1);", committer
    });
    const seen: RowConflict[][] = [];
    await inWorkspace({ catalog: file }, "my edits", async (ws) => {
      const found = (await ws.queryInstance("catalog", "SELECT id, name, price_cents, active FROM products")) as Record<string, unknown>[];
      const { roots, snapshot } = compose<{ product: GProduct[] }>(gcatalog, { products: found });
      const byId = (id: number) => roots.product.find((p) => p.id === id)!;
      byId(1).price = GMoney.cents(1100); byId(1).active = false;   // peer: price 1200 and a new name
      byId(2).price = GMoney.cents(250);                              // peer: deletes it
      byId(3).active = false;                                         // peer: changes its price (no conflict)
      byId(4).price = GMoney.cents(4100);                             // peer: 4200
      roots.product.splice(roots.product.indexOf(byId(5)), 1);        // peer: renames it
      for (const s of toSql(order(diff(gcatalog, snapshot, roots), [gcatalog]))) await ws.executeInstance(s.db, s.sql, s.params);
      await ws.saveWork("my edits");
      await peerCommits(file, [
        "UPDATE products SET price_cents = 1200, name = 'Anvil Pro' WHERE id = 1", "DELETE FROM products WHERE id = 2",
        "UPDATE products SET price_cents = 333 WHERE id = 3", "UPDATE products SET price_cents = 4200 WHERE id = 4", "UPDATE products SET name = 'Saw XL' WHERE id = 5"
      ], "peer");
      await mergeResolvingInObjects(ws, async (conflicts) => {
        seen.push(conflicts);
        return conflicts.map((c): Decision => {
          if (c.key.id === 4) return { take: "values", values: { price_cents: 4150 } };
          if (c.key.id === 5) return { take: "theirs" };
          return { take: "mine" };
        });
      });
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.map((c) => c.key.id)).toEqual([1, 2, 4, 5]);
    expect(seen[0]![0]!.columns.map((c) => [c.column, c.conflicting])).toEqual([["name", false], ["price_cents", true], ["active", false]]);
    expect(rows(file, "main", "SELECT id, name, price_cents, active FROM products ORDER BY id")).toEqual([
      { id: 1, name: "Anvil Pro", price_cents: 1100, active: 0 }, // my price and my active, the peer's name
      { id: 2, name: "Rope", price_cents: 250, active: 1 },       // deleted by the peer, restored with my price
      { id: 3, name: "Hammer", price_cents: 333, active: 0 },     // different columns: merged by DoltLite, no conflict
      { id: 4, name: "Nails", price_cents: 4150, active: 1 },     // a third value
      { id: 5, name: "Saw XL", price_cents: 500, active: 1 }      // I deleted it, the peer renamed it: theirs
    ]);
    expect(branches(file).map((b) => b.name)).toEqual(["main"]);
  });

  it("7.9 the loop goes round again when the peer moves during the decision, and gives up after `attempts`", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), { schema: PRODUCTS + " INSERT INTO products VALUES (1,'Anvil',1000,1);", committer });
    // test seam: the peer commits right after the resolution is saved, i.e. between the sync and the next mergeBack
    const peerAfterResolve = (ws: Workspace, times: number): void => {
      const save = ws.saveWork.bind(ws);
      let n = 0;
      ws.saveWork = async (message: string) => {
        const out = await save(message);
        if (message.startsWith("resolve") && n < times) await peerCommits(file, [`UPDATE products SET price_cents = ${1300 + ++n} WHERE id = 1`], "peer moves again");
        return out;
      };
    };
    let rounds = 0;
    await inWorkspace({ catalog: file }, "price", async (ws) => {
      peerAfterResolve(ws, 1);
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 1100 WHERE id = 1");
      await ws.saveWork("price");
      await peerCommits(file, ["UPDATE products SET price_cents = 1200 WHERE id = 1"], "peer 1");
      await mergeResolvingInObjects(ws, async (conflicts) => {
        rounds++;
        return conflicts.map(() => ({ take: "values" as const, values: { price_cents: 1250 + rounds } }));
      });
    });
    expect(rounds).toBe(2);
    expect(rows(file, "main", "SELECT price_cents FROM products")).toEqual([{ price_cents: 1252 }]);

    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      peerAfterResolve(ws, 10);
      await ws.attachInstance("catalog", file);
      await ws.executeInstance("catalog", "UPDATE products SET price_cents = 1 WHERE id = 1");
      await ws.saveWork("again");
      await peerCommits(file, ["UPDATE products SET price_cents = 2 WHERE id = 1"], "peer");
      const failed = await mergeResolvingInObjects(ws, async (c) => c.map(() => ({ take: "mine" as const })), 2).then(() => undefined, (e: unknown) => e);
      expect(blockedByConflicts(failed)).toBe(true);
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("7.9 constraint violations: no rows, sync is refused too; dolt_at_<table>(branch) finds the clash; fix, save, merge", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL); INSERT INTO products VALUES (1, 'sku-1', 'a');", committer });
    await inWorkspace({ catalog: file }, "new product", async (ws) => {
      await ws.executeInstance("catalog", "INSERT INTO products VALUES (2, 'sku-9', 'mine')");
      await ws.saveWork("new product");
      await peerCommits(file, ["INSERT INTO products VALUES (3, 'sku-9', 'peer')"], "peer");
      const refused = (await ws.mergeBack().then(() => undefined, (e: unknown) => e)) as WorkspaceOperationError;
      const report = refused.reports[0]!;
      expect(report.dataConflicts).toEqual([]);
      expect(report.constraintViolations).toEqual([{ table: "products", count: 2 }]);
      expect(await ws.syncFromSource().then(() => "synced", (e: unknown) => (e as WorkspaceOperationError).reports[0]!.constraintViolations.length)).toBe(1);
      const theirs = (await ws.queryInstance("catalog", "SELECT id, sku FROM dolt_at_products(?)", [report.sourceBranch])) as { id: number; sku: string }[];
      const mine = [{ id: 2, sku: "sku-9" }];
      const clash = mine.filter((p) => theirs.some((t) => t.sku === p.sku && t.id !== p.id));
      expect(clash).toEqual([{ id: 2, sku: "sku-9" }]);
      await ws.executeInstance("catalog", "UPDATE products SET sku = ? WHERE id = ?", ["sku-10", 2]); // rename mine
    });
    expect(rows(file, "main", "SELECT id, sku FROM products ORDER BY id")).toEqual([{ id: 1, sku: "sku-1" }, { id: 2, sku: "sku-10" }, { id: 3, sku: "sku-9" }]);

    // adopt theirs: an exact copy of their row (identical inserts merge cleanly), references moved to its key
    await inWorkspace({ catalog: file }, "adopt", async (ws) => {
      await ws.executeInstance("catalog", "INSERT INTO products VALUES (4, 'sku-77', 'mine')");
      await ws.saveWork("mine");
      await peerCommits(file, ["INSERT INTO products VALUES (90, 'sku-77', 'peer')"], "peer");
      const [theirs] = (await ws.queryInstance("catalog", "SELECT id, sku, name FROM dolt_at_products(?) WHERE sku = ?", ["main", "sku-77"])) as { id: number; sku: string; name: string }[];
      await ws.executeInstance("catalog", "DELETE FROM products WHERE id = 4");
      await ws.executeInstance("catalog", "INSERT INTO products VALUES (?, ?, ?)", [theirs!.id, theirs!.sku, theirs!.name]);
      await ws.saveWork("adopt theirs");
      expect((await ws.previewMerge()).clean).toBe(true);
    });
    expect(rows(file, "main", "SELECT id, sku, name FROM products WHERE sku = 'sku-77'")).toEqual([{ id: 90, sku: "sku-77", name: "peer" }]);
  });

  it("4 standalone DoltLiteInstance: committer is recorded, commit returns the hash, status, currentBranch", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "catalog.db"), { schema: PRODUCTS, committer });
    const hash = await peerCommits(file, ["INSERT INTO products(name, price_cents) VALUES ('x', 1)"], "peer adds x");
    expect(hash).toMatch(/^[0-9a-z]{32,40}$/);
    const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    try {
      expect(await db.currentBranch()).toBe("main");
      expect(await db.status()).toEqual([]);
      expect(await db.query("SELECT committer, email, message FROM dolt_log LIMIT 1")).toEqual([{ committer: "Peer", email: "peer@example.invalid", message: "peer adds x" }]);
      expect(await db.query("SELECT dolt_hashof('HEAD') AS h")).toEqual([{ h: hash }]);
    } finally {
      await db.close();
    }
  });
});

describe("GUIDE.md section 8.C: relations, as written there", () => {
  class Product { id: number; sku: string; active: boolean; constructor(id: number, sku: string, active: boolean) { this.id = id; this.sku = sku; this.active = active; } }
  class Line { lineNo: number; qty: number; product: Product; constructor(lineNo: number, qty: number, product: Product) { this.lineNo = lineNo; this.qty = qty; this.product = product; } }
  class Order { id: number; status: string; lines: Line[] = []; constructor(id: number, status: string) { this.id = id; this.status = status; } }
  class Supplier { id: string; name: string; orders = new Map<number, Order>(); constructor(id: string, name: string) { this.id = id; this.name = name; } }
  class Tag { id: number; label: string; constructor(id: number, label: string) { this.id = id; this.label = label; } }
  class CatalogProduct { id: number; tags = new Set<Tag>(); constructor(id: number) { this.id = id; } }

  const purchasing: Mapping = defineMapping({
    entities: {
      product: { source: "products", key: ["id"], reference: true, fromRow: (r: Row) => new Product(Number(r.id), String(r.sku), Number(r.active) === 1) },
      supplier: {
        source: "suppliers", key: ["id"],
        fromRow: (r) => new Supplier(String(r.id), String(r.name)),
        toRows: (s: Supplier) => [{ target: { db: "partners", table: "suppliers" }, key: { id: s.id }, row: { id: s.id, name: s.name } }],
        tables: [{ db: "partners", table: "suppliers" }]
      },
      order: {
        source: "orders", key: ["id"],
        parent: { entity: "supplier", foreignKey: { supplier_id: "id" } },
        fromRow: (r) => new Order(Number(r.id), String(r.status)),
        attach: (s: Supplier, o: Order) => { s.orders.set(o.id, o); },
        children: (s: Supplier) => s.orders.values(),
        toRows: (o: Order) => [{ target: { db: "purchasing", table: "orders" }, key: { id: o.id }, row: { id: o.id, status: o.status } }],
        tables: [{ db: "purchasing", table: "orders" }],
        keyOf: (o: Order) => ({ id: o.id }),
        newKey: (_o, ctx) => ({ id: ctx.nextInt("purchasing", "orders", "id") }),
        assignKey: (o: Order, key) => { o.id = Number(key.id); }
      },
      line: {
        source: "lines", key: ["order_id", "line_no"],
        parent: { entity: "order", foreignKey: { order_id: "id" } },
        fromRow: (r, ctx) => new Line(Number(r.line_no), Number(r.qty), ctx.ref<Product>("product", { id: r.product_id }) as Product),
        attach: (o: Order, l: Line) => { o.lines.push(l); },
        children: (o: Order) => o.lines,
        toRows: (l: Line) => [{ target: { db: "purchasing", table: "lines" }, key: { order_id: undefined, line_no: l.lineNo }, row: { line_no: l.lineNo, qty: l.qty, product_id: l.product.id } }],
        tables: [{ db: "purchasing", table: "lines" }]
      }
    }
  });

  const data = () => ({
    products: [{ id: 1, sku: "sku-1", active: 1 }, { id: 2, sku: "sku-2", active: 1 }],
    suppliers: [{ id: "sup-1", name: "One" }, { id: "sup-2", name: "Two" }],
    orders: [{ id: 10, supplier_id: "sup-1", status: "open" }],
    lines: [{ order_id: 10, line_no: 1, qty: 5, product_id: 1 }, { order_id: 10, line_no: 2, qty: 1, product_id: 1 }]
  });

  it("references are shared and never written; moving, re-pointing, adding and removing children produce the right rows", () => {
    const { roots, snapshot } = compose<{ supplier: Supplier[] }>(purchasing, data());
    const [one, two] = roots.supplier as [Supplier, Supplier];
    const order10 = one.orders.get(10)!;
    expect(order10.lines[0]!.product).toBe(order10.lines[1]!.product); // one instance per key
    order10.lines[0]!.product.sku = "changed";                           // a reference: never written
    order10.lines[1]!.product = new Product(2, "sku-2", true);           // re-point: product_id changes
    order10.lines.push(new Line(3, 7, order10.lines[0]!.product));       // new child: order_id from the parent
    one.orders.delete(10); two.orders.set(10, order10);                 // move to another supplier
    const fresh = new Order(0, "new"); fresh.id = undefined as unknown as number; two.orders.set(-1, fresh); // new order: key from newKey
    const change = diff(purchasing, snapshot, roots);
    const t = (table: string) => change.tables.find((x) => x.table === table);
    expect(t("orders")!.updates).toEqual([{ key: { id: 10 }, set: { supplier_id: "sup-2" } }]);
    expect(t("orders")!.inserts).toEqual([{ id: 11, status: "new", supplier_id: "sup-2" }]);
    expect(t("lines")!.updates).toEqual([{ key: { order_id: 10, line_no: 2 }, set: { product_id: 2 } }]);
    expect(t("lines")!.inserts).toEqual([{ line_no: 3, qty: 7, product_id: 1, order_id: 10 }]);
    expect(change.tables.some((x) => x.table === "products")).toBe(false);
    // removing a parent deletes its children too
    const again = compose<{ supplier: Supplier[] }>(purchasing, data());
    again.roots.supplier[0]!.orders.clear();
    const removed = diff(purchasing, again.snapshot, again.roots);
    expect(removed.tables.find((x) => x.table === "lines")!.deletes).toHaveLength(2);
    expect(removed.tables.find((x) => x.table === "orders")!.deletes).toEqual([{ id: 10 }]);
    expect(() => compose(purchasing, { ...data(), lines: undefined } as never)).toThrow(mapper.MapperError);
  });

  it("links: adding and removing a pair writes link rows; a partner outside the graph is DANGLING_REFERENCE", () => {
    const catalog = defineMapping({
      entities: {
        product: { source: "products", key: ["id"], fields: { id: "id" }, create: (p) => new CatalogProduct(p.id as number), target: { db: "catalog", table: "products" } },
        tag: { source: "tags", key: ["id"], fields: { id: "id", label: "label" }, create: (p) => new Tag(p.id as number, p.label as string), target: { db: "catalog", table: "tags" } },
        productTags: {
          source: "productTags", key: ["product_id", "tag_id"],
          target: { db: "catalog", table: "product_tags" },
          link: {
            left: { entity: "product", foreignKey: { product_id: "id" } },
            right: { entity: "tag", foreignKey: { tag_id: "id" } },
            attach: (p: CatalogProduct, t: Tag) => { p.tags.add(t); },
            pairs: (p: CatalogProduct) => p.tags
          }
        }
      }
    });
    const rowsIn = { products: [{ id: 1 }, { id: 2 }], tags: [{ id: 1, label: "a" }, { id: 2, label: "b" }], productTags: [{ product_id: 1, tag_id: 1 }] };
    const { roots, snapshot } = compose<{ product: CatalogProduct[]; tag: Tag[] }>(catalog, rowsIn);
    const [p1, p2] = roots.product as [CatalogProduct, CatalogProduct];
    const [t1, t2] = roots.tag as [Tag, Tag];
    p1.tags.delete(t1); p2.tags.add(t2);
    const links = diff(catalog, snapshot, roots).tables.find((x) => x.table === "product_tags")!;
    expect(links.inserts).toEqual([{ product_id: 2, tag_id: 2 }]);
    expect(links.deletes).toEqual([{ product_id: 1, tag_id: 1 }]);
    roots.tag.splice(1, 1); // t2 removed from the graph, but p2 still holds it
    const code = (() => { try { diff(catalog, snapshot, roots); return "none"; } catch (e) { return (e as mapper.MapperError).code; } })();
    expect(code).toBe("DANGLING_REFERENCE");
    expect(new mapper.ValidationError("no", "product", { id: 1 }).code).toBe("VALIDATION_FAILED");
    expect(mapper.quoteIdentifier('a"b')).toBe('"a""b"');
    expect(mapper.dependenciesOf([catalog]).length).toBeGreaterThan(0);
  });
});

describe("GUIDE.md: claims added after the readiness review", () => {
  type Refusal = "partial" | "conflicts" | "constraints" | "schema" | "rules" | "other";
  function refusalOf(error: unknown): Refusal {
    if (!(error instanceof WorkspaceOperationError)) return "other";
    if (error.partial) return "partial";
    if (error.problems.length > 0) return "rules";
    if (error.reports.some((r) => r.constraintViolations.length > 0)) return "constraints";
    if (error.reports.some((r) => r.schemaConflicts.length > 0)) return "schema";
    if (error.reports.some((r) => r.dataConflicts.length > 0)) return "conflicts";
    return "other";
  }
  async function primaryKeyOf(ws: Workspace, instanceId: string, table: string): Promise<string[]> {
    const found = (await ws.queryInstance(instanceId, "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [table])) as { name: string }[];
    return found.map((r) => r.name);
  }

  it("7.9 refusalOf classifies rules, constraints and conflicts; primaryKeyOf reads composite keys; dolt_at works through an agent view", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "inv.db"), {
      schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, cost INTEGER NOT NULL); CREATE TABLE stock(warehouse_id TEXT, item_id INTEGER, n INTEGER, PRIMARY KEY (warehouse_id, item_id)); INSERT INTO items VALUES (1, 'a', 10);",
      committer
    });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("inv", file);
      expect(await primaryKeyOf(ws, "inv", "stock")).toEqual(["warehouse_id", "item_id"]);
      await ws.executeInstance("inv", "UPDATE items SET cost = 11 WHERE id = 1");
      await ws.executeInstance("inv", "INSERT INTO items VALUES (2, 'dup', 1)");
      await ws.saveWork("mine");
      expect(refusalOf(await ws.mergeBack({ validate: () => ["no"] }).then(() => undefined, (e: unknown) => e))).toBe("rules");
      await peerCommits(file, ["UPDATE items SET cost = 12 WHERE id = 1", "INSERT INTO items VALUES (3, 'dup', 2)"], "peer");
      expect(refusalOf(await ws.mergeBack().then(() => undefined, (e: unknown) => e))).toBe("constraints");
      expect(await ws.agentView().queryInstance("inv", "SELECT id FROM dolt_at_items(?) WHERE sku = 'dup'", ["main"])).toEqual([{ id: 3 }]);
      await ws.executeInstance("inv", "UPDATE items SET sku = 'dup2' WHERE id = 2");
      await ws.saveWork("rename");
      expect(refusalOf(await ws.mergeBack().then(() => undefined, (e: unknown) => e))).toBe("conflicts");
      expect(refusalOf(new Error("x"))).toBe("other");
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("8.C/8.D a unique value moving between rows needs the deletes first; a key change is delete + insert; leaving a column out never writes it", async () => {
    class Item { id: number | undefined; sku: string; constructor(id: number | undefined, sku: string) { this.id = id; this.sku = sku; } }
    class Level { item: Item; n: number; constructor(item: Item, n: number) { this.item = item; this.n = n; } }
    class Wh { id: string; levels: Level[] = []; constructor(id: string) { this.id = id; } }
    const inv = defineMapping({
      entities: {
        item: { source: "items", key: ["id"], fields: { id: "id", sku: "sku" }, create: (p) => new Item(p.id as number, p.sku as string), target: { db: "inv", table: "items" },
                newKey: (_i, ctx) => ({ id: ctx.nextInt("inv", "items", "id") }), assignKey: (i: Item, k) => { i.id = Number(k.id); } },
        wh: { source: "whs", key: ["id"], fields: { id: "id" }, create: (p) => new Wh(p.id as string), target: { db: "inv", table: "whs" } },
        level: {
          source: "stock", key: ["warehouse_id", "item_id"], parent: { entity: "wh", foreignKey: { warehouse_id: "id" } },
          fromRow: (r, ctx) => new Level(ctx.ref<Item>("item", { id: r.item_id }) as Item, Number(r.n)),
          attach: (w: Wh, l: Level) => { w.levels.push(l); }, children: (w: Wh) => w.levels,
          toRows: (l: Level) => [{ target: { db: "inv", table: "stock" }, key: { warehouse_id: undefined, item_id: l.item.id }, row: { item_id: l.item.id, n: l.n } }],
          tables: [{ db: "inv", table: "stock" }]
        }
      }
    });
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "inv.db"), {
      schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, hidden TEXT NOT NULL DEFAULT 'h'); CREATE TABLE whs(id TEXT PRIMARY KEY); CREATE TABLE stock(warehouse_id TEXT, item_id INTEGER, n INTEGER, PRIMARY KEY (warehouse_id, item_id));" +
        " INSERT INTO items(id, sku, hidden) VALUES (1, 'a', 'secret'), (41, 'sku-9', 'mine'); INSERT INTO whs VALUES ('w1'); INSERT INTO stock VALUES ('w1', 41, 5);",
      committer
    });
    await inWorkspace({ inv: file }, "adopt", async (ws) => {
      const read = async () => compose<{ item: Item[]; wh: Wh[] }>(inv, {
        items: (await ws.queryInstance("inv", "SELECT id, sku FROM items")) as Row[], whs: (await ws.queryInstance("inv", "SELECT id FROM whs")) as Row[],
        stock: (await ws.queryInstance("inv", "SELECT * FROM stock")) as Row[]
      });
      const { roots, snapshot } = await read();
      const mine = roots.item.find((i) => i.sku === "sku-9")!;
      const adopted = new Item(900, "sku-9");
      roots.item.splice(roots.item.indexOf(mine), 1, adopted);
      roots.wh[0]!.levels[0]!.item = adopted;
      roots.item.find((i) => i.id === 1)!.sku = "a2";
      const change = diff(inv, snapshot, roots);
      const stock = change.tables.find((t) => t.table === "stock")!;
      expect(stock.inserts).toEqual([{ item_id: 900, n: 5, warehouse_id: "w1" }]);
      expect(stock.deletes).toEqual([{ warehouse_id: "w1", item_id: 41 }]);
      const steps = order(change, [inv]);
      await expect((async () => { for (const s of toSql(steps)) await ws.executeInstance(s.db, s.sql, s.params); })()).rejects.toThrow(/UNIQUE/);
      const first = steps.filter((s) => s.op === "delete" && s.db === "inv" && s.table === "items");
      for (const s of toSql([...first, ...steps.filter((s) => !first.includes(s))])) await ws.executeInstance(s.db, s.sql, s.params);
      // a second round needs a fresh snapshot: re-diffing against the old one repeats the insert
      await expect((async () => { for (const s of toSql(order(diff(inv, snapshot, roots), [inv]))) await ws.executeInstance(s.db, s.sql, s.params); })()).rejects.toThrow();
      const fresh = await read();
      expect(isEmptyChange(diff(inv, fresh.snapshot, fresh.roots))).toBe(true);
    });
    expect(rows(file, "main", "SELECT id, sku, hidden FROM items ORDER BY id")).toEqual([{ id: 1, sku: "a2", hidden: "secret" }, { id: 900, sku: "sku-9", hidden: "h" }]);
    expect(rows(file, "main", "SELECT * FROM stock")).toEqual([{ warehouse_id: "w1", item_id: 900, n: 5 }]);
  });

  it("8.C the import mapping: known sku -> update of the price only, new sku -> insert; `known` keeps ids apart across change sets", () => {
    interface PriceItem { sku: string; name: string; price: number }
    const importMapping = defineMapping({
      entities: {
        priceItem: {
          source: "products", key: ["id"],
          fromRow: (r): PriceItem => ({ sku: String(r.sku), name: String(r.name), price: Number(r.price_cents) / 100 }),
          toRows: (item: PriceItem, ctx) => {
            const known = ctx.find("catalog", "products", { sku: item.sku });
            const cents = Math.round(item.price * 100);
            if (known !== undefined) return [{ target: { db: "catalog", table: "products" }, key: { id: known.id }, row: { id: known.id, price_cents: cents } }];
            return [{ target: { db: "catalog", table: "products" }, key: { id: undefined }, row: { id: undefined, sku: item.sku, name: item.name, price_cents: cents, active: 1 } }];
          },
          tables: [{ db: "catalog", table: "products" }],
          newKey: (_item, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
          validate: (item: PriceItem) => { if (!(item.price >= 0)) throw new Error(`bad price for ${item.sku}`); }
        }
      }
    });
    const rowsRead = [{ id: 1, sku: "s1", name: "a", price_cents: 100, active: 1 }];
    const graphChanges: ChangeSet = { version: 1, tables: [{ db: "catalog", table: "products", keyColumns: ["id"], inserts: [{ id: 2, sku: "s2", name: "b", price_cents: 5, active: 1 }], updates: [], deletes: [] }] };
    const existing = rowsRead.map((r) => ({ target: { db: "catalog", table: "products" }, key: { id: r.id }, row: r }));
    const parsedItems: PriceItem[] = [{ sku: "s1", name: "ignored", price: 1.5 }, { sku: "s3", name: "c", price: 2 }];
    const imported = diff(importMapping, undefined, { priceItem: parsedItems }, { existing, known: mapper.rowsInserted(graphChanges) });
    const t = mapper.tableOf(imported, "catalog", "products")!;
    expect(t.updates).toEqual([{ key: { id: 1 }, set: { price_cents: 150 } }]);
    expect(t.inserts).toEqual([{ id: 3, sku: "s3", name: "c", price_cents: 200, active: 1 }]);
    expect(mapper.countChanges(merge([graphChanges, imported]))).toEqual({ inserts: 2, updates: 1, deletes: 0 });
    const clash = diff(importMapping, undefined, { priceItem: parsedItems }, { existing }); // without known: id 2 again
    expect(() => merge([graphChanges, clash])).toThrow(mapper.ChangeSetConflictError);
  });

  it("12 compactDatabase changes no head and no table hash", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "a.db"), { schema: "CREATE TABLE audit_log(id INTEGER PRIMARY KEY, note TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO audit_log(id, note) SELECT i, 'note ' || i FROM n;", committer });
    const read = async () => { const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" }); try { return await db.query("SELECT dolt_hashof('HEAD') AS head, dolt_hashof_table('audit_log') AS h, (SELECT count(*) FROM audit_log) AS n"); } finally { await db.close(); } };
    const before = await read();
    await compactDatabase(file);
    expect(await read()).toEqual(before);
    expect((before[0] as { n: number }).n).toBe(5000);
  });
});

const isEmptyChange = (cs: ChangeSet): boolean => mapper.isEmpty(cs);

describe("GUIDE.md: claims added for the exhaustive example", () => {
  it("8.C converters: the table's semantics, nullable on read, write skips the converter for null", () => {
    const codeOf = (fn: () => unknown) => { try { fn(); return "none"; } catch (e) { return (e as mapper.MapperError).code; } };
    expect(mapper.boolean01.read(1n)).toBe(true);
    expect(mapper.isoDate.read("2026-01-02T00:00:00.000Z").toISOString()).toBe("2026-01-02T00:00:00.000Z");
    expect(codeOf(() => mapper.isoDate.read(null))).toBe("INVALID_VALUE");
    expect(mapper.nullable(mapper.isoDate).read(null)).toBeNull();
    expect(mapper.jsonText.write({ b: 1, a: 2 })).toBe('{"b":1,"a":2}');
    const status = mapper.enumOf(["draft", "sent"] as const);
    expect(codeOf(() => status.read("lost"))).toBe("INVALID_VALUE");
    expect(mapper.exactInteger.read(9007199254740993n)).toBe(9007199254740993n);
    expect(mapper.exactInteger.write(5n)).toBe(5);
    expect(mapper.exactInteger.write(9007199254740993n)).toBe(9007199254740993n);
    const b = new Uint8Array([1, 2]);
    expect(mapper.bytes.read(b)).not.toBe(b);
    const m = defineMapping({ entities: { x: { source: "xs", key: ["id"], fields: { id: "id", due: field("due", mapper.nullable(mapper.isoDate)) }, target: { db: "d", table: "xs" } } } });
    const { roots, snapshot } = compose<{ x: { id: number; due: Date | null }[] }>(m, { xs: [{ id: 1, due: null }, { id: 2, due: "2026-01-01T00:00:00.000Z" }] });
    roots.x[1]!.due = null;
    expect(diff(m, snapshot, roots).tables[0]!.updates).toEqual([{ key: { id: 2 }, set: { due: null } }]);
  });

  it("8.C isoDate writes the toISOString form (unedited objects never look changed); visit order: an owner declared after its users gives MISSING_KEY", () => {
    const m = defineMapping({ entities: { o: { source: "os", key: ["id"], fields: { id: "id", at: field("at", mapper.isoDate) }, target: { db: "d", table: "os" } } } });
    const dateOnly = compose<{ o: unknown[] }>(m, { os: [{ id: 1, at: "2026-01-05" }] });
    expect(mapper.isEmpty(diff(m, dateOnly.snapshot, dateOnly.roots))).toBe(true); // the snapshot goes through the same write path
    (dateOnly.roots.o[0] as { at: Date }).at = new Date("2026-03-01T00:00:00.000Z");
    expect(diff(m, dateOnly.snapshot, dateOnly.roots).tables[0]!.updates).toEqual([{ key: { id: 1 }, set: { at: "2026-03-01T00:00:00.000Z" } }]);
    const full = compose<{ o: unknown[] }>(m, { os: [{ id: 1, at: "2026-01-05T00:00:00.000Z" }] });
    expect(mapper.isEmpty(diff(m, full.snapshot, full.roots))).toBe(true);

    class It { id: number | undefined; constructor(id: number | undefined) { this.id = id; } }
    class Lv { item: It; constructor(item: It) { this.item = item; } }
    class W { id: string; levels: Lv[] = []; constructor(id: string) { this.id = id; } }
    const def = (itemFirst: boolean) => {
      const item = { source: "items", key: ["id"], fields: { id: "id" }, create: (p: Record<string, unknown>) => new It(p.id as number), target: { db: "d", table: "items" },
        newKey: (_i: unknown, ctx: { nextInt(db: string, t: string, c: string): number }) => ({ id: ctx.nextInt("d", "items", "id") }), assignKey: (i: It, k: Record<string, unknown>) => { i.id = Number(k.id); } };
      const wh = { source: "whs", key: ["id"], fields: { id: "id" }, create: (p: Record<string, unknown>) => new W(p.id as string), target: { db: "d", table: "whs" } };
      const level = { source: "stock", key: ["warehouse_id", "item_id"], parent: { entity: "wh", foreignKey: { warehouse_id: "id" } },
        fromRow: (r: Row, ctx: { ref<T>(e: string, k: Record<string, unknown>): T | undefined }) => new Lv(ctx.ref<It>("item", { id: r.item_id }) as It),
        attach: (w: W, l: Lv) => { w.levels.push(l); }, children: (w: W) => w.levels,
        toRows: (l: Lv) => [{ target: { db: "d", table: "stock" }, key: { warehouse_id: undefined, item_id: l.item.id }, row: { item_id: l.item.id } }], tables: [{ db: "d", table: "stock" }] };
      return defineMapping({ entities: itemFirst ? { item, wh, level } : { wh, item, level } } as never);
    };
    const run = (itemFirst: boolean) => {
      const mm = def(itemFirst);
      const { roots, snapshot } = compose<{ item: It[]; wh: W[] }>(mm, { items: [{ id: 1 }], whs: [{ id: "w" }], stock: [] });
      const fresh = new It(undefined);
      roots.item.push(fresh);
      roots.wh[0]!.levels.push(new Lv(fresh));
      try { return diff(mm, snapshot, roots).tables.find((t) => t.table === "stock")!.inserts; } catch (e) { return (e as mapper.MapperError).code; }
    };
    expect(run(true)).toEqual([{ item_id: 2, warehouse_id: "w" }]);
    expect(run(false)).toBe("MISSING_KEY");
  });

  it("4/6 ws.diff lists only the sandbox's own changes; a dirty source does not stop a sync; a standalone merge commits and returns success", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "a.db"), { schema: "CREATE TABLE p(id INTEGER PRIMARY KEY, n INTEGER); CREATE TABLE q(id INTEGER PRIMARY KEY); INSERT INTO p VALUES (1, 1), (2, 2);", committer });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("x", file);
      await ws.executeInstance("x", "UPDATE p SET n = 10 WHERE id = 1");
      await ws.saveWork("mine");
      await peerCommits(file, ["UPDATE p SET n = 20 WHERE id = 2", "INSERT INTO q VALUES (1)"], "peer");
      expect((await ws.diff()).flatMap((d) => d.tables.map((t) => t.name))).toEqual(["p"]);
      const dirty = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
      try { await dirty.execute("UPDATE p SET n = 30 WHERE id = 2"); } finally { await dirty.close(); }
      await ws.syncFromSource();
      expect(await ws.queryInstance("x", "SELECT n FROM p WHERE id = 2")).toEqual([{ n: 20 }]); // committed work only
    } finally {
      await ws.destroy({ discard: true });
    }
    const admin = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer });
    try {
      await admin.add(); await admin.commit("the dirty edit, committed by its owner");
      await admin.branch("staging");
      await admin.checkout("staging");
      await admin.execute("UPDATE p SET n = 99 WHERE id = 1"); await admin.add(); await admin.commit("on staging");
      await admin.checkout("main");
      expect(await admin.merge("staging")).toEqual({ success: true });
      expect(await admin.status()).toEqual([]);
    } finally {
      await admin.close();
    }
    expect(rows(file, "main", "SELECT n FROM p ORDER BY id")).toEqual([{ n: 99 }, { n: 30 }]);
  });

  it("8.C scope complete: every existing row no object produced is deleted", () => {
    const m = defineMapping({ entities: { wh: { source: "whs", key: ["id"], fields: { id: "id", name: "name" }, target: { db: "inv", table: "warehouses" } } } });
    const existing = [{ id: "wh-north", name: "North" }, { id: "wh-old", name: "Old" }].map((r) => ({ target: { db: "inv", table: "warehouses" }, key: { id: r.id }, row: r }));
    const list = [{ id: "wh-north", name: "North!" }, { id: "wh-west", name: "West" }];
    const t = diff(m, undefined, { wh: list }, { existing, scope: "complete" }).tables[0]!;
    expect([t.inserts, t.updates, t.deletes]).toEqual([[{ id: "wh-west", name: "West" }], [{ key: { id: "wh-north" }, set: { name: "North!" } }], [{ id: "wh-old" }]]);
  });

  it("5/12 values: unsafe integers are bigint, BLOBs Uint8Array, toJsonValue encodes them; a staging source branch", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "a.db"), { schema: "CREATE TABLE p(id INTEGER PRIMARY KEY, big INTEGER, img BLOB); INSERT INTO p VALUES (1, 9007199254740993, x'0102');", committer });
    const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    try { await db.branch("staging"); } finally { await db.close(); }
    await inWorkspace({ a: file }, "staging", async (ws) => {
      const found = (await ws.queryInstance("a", "SELECT big, img FROM p")) as { big: bigint; img: Uint8Array }[];
      expect(found[0]!.big).toBe(9007199254740993n);
      expect(found[0]!.img).toBeInstanceOf(Uint8Array);
      expect(lib.toJsonValue(found)).toEqual([{ big: "9007199254740993", img: { $base64: "AQI=" } }]);
      await ws.executeInstance("a", "INSERT INTO p(id, big) VALUES (2, ?)", [9007199254740995n]);
    });
    const ws = new Workspace({ committer }); // no default source branch: the instance names it
    await ws.attachInstance("a", file, { sourceBranch: "staging" });
    await ws.executeInstance("a", "UPDATE p SET big = 7 WHERE id = 1");
    await ws.saveWork("on staging");
    await ws.mergeBack();
    await ws.destroy();
    expect(rows(file, "staging", "SELECT big FROM p WHERE id = 1")).toEqual([{ big: 7 }]);
    expect(rows(file, "main", "SELECT count(*) AS n FROM p WHERE id = 2")).toEqual([{ n: 1 }]);
  });

  it("12 schema merges: different columns clean, same column different definition is a schemaConflict, fixed by undo + redo; the migration snippet is idempotent", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "orders.db"), {
      schema: "CREATE TABLE schema_version(v INTEGER PRIMARY KEY); CREATE TABLE order_lines(id INTEGER PRIMARY KEY, qty INTEGER); INSERT INTO order_lines VALUES (1, 1);", committer
    });
    const migrate = async (ws: Workspace) => {
      const found = (await ws.queryInstance("orders", "SELECT coalesce(max(v), 1) AS v FROM schema_version")) as { v: number }[];
      const v = found[0]?.v ?? 1;
      if (v < 2) await ws.executeInstance("orders", "ALTER TABLE order_lines ADD COLUMN note TEXT NOT NULL DEFAULT ''; INSERT INTO schema_version(v) VALUES (2);");
    };
    await inWorkspace({ orders: file }, "v2", migrate);
    await inWorkspace({ orders: file }, "v2 again", migrate); // nothing to do
    expect(rows(file, "main", "SELECT v FROM schema_version")).toEqual([{ v: 2 }]);

    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("orders", file);
      await ws.executeInstance("orders", "ALTER TABLE order_lines ADD COLUMN memo TEXT NOT NULL DEFAULT ''; UPDATE order_lines SET qty = 5, memo = 'm' WHERE id = 1");
      await ws.saveWork("mine");
      await peerCommits(file, ["ALTER TABLE order_lines ADD COLUMN memo INTEGER"], "peer");
      const refused = (await ws.mergeBack().then(() => undefined, (e: unknown) => e)) as WorkspaceOperationError;
      expect(refused.reports[0]!.schemaConflicts[0]!.description).toContain("different definitions");
      expect(await ws.syncFromSource().then(() => "ok", () => "refused")).toBe("refused");
      await ws.executeInstance("orders", "ALTER TABLE order_lines DROP COLUMN memo");
      await ws.saveWork("undo my column");
      await ws.mergeBack();
      await ws.syncFromSource();
      await ws.executeInstance("orders", "ALTER TABLE order_lines ADD COLUMN remark TEXT NOT NULL DEFAULT ''; UPDATE order_lines SET remark = 'm' WHERE id = 1");
      await ws.saveWork("redo");
      await ws.mergeBack();
      await ws.destroy();
    } catch (error) {
      await ws.destroy({ discard: true }).catch(() => undefined);
      throw error;
    }
    expect(rows(file, "main", "SELECT id, qty, note, memo, remark FROM order_lines")).toEqual([{ id: 1, qty: 5, note: "", memo: null, remark: "m" }]);
  });

  it("13 hints: a second workspace's save gives sandbox-overlap, its merge source-moved; 7.9 policy plan, SOURCE_DIRTY and force", async () => {
    const { enableHints } = await import("../../src/hints/index.js");
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "inv.db"), { schema: "CREATE TABLE stock(id INTEGER PRIMARY KEY, n INTEGER); CREATE TABLE items(id INTEGER PRIMARY KEY, cost INTEGER); INSERT INTO stock VALUES (1, 1); INSERT INTO items VALUES (1, 10);", committer });
    const a = new Workspace({ defaultSourceBranch: "main", committer });
    const b = new Workspace({ defaultSourceBranch: "main", committer: { name: "Colleague" } });
    try {
      await a.attachInstance("inventory", file);
      await b.attachInstance("inventory", file);
      const hints = enableHints(a);
      const kinds: string[][] = [];
      hints.on("conflict-risk", (list) => kinds.push(list.map((h) => `${h.kind}/${h.level}`)));
      await a.executeInstance("inventory", "UPDATE stock SET n = 2 WHERE id = 1; UPDATE items SET cost = 11 WHERE id = 1");
      await a.saveWork("a");
      await b.executeInstance("inventory", "UPDATE stock SET n = 3 WHERE id = 1; UPDATE items SET cost = 12 WHERE id = 1");
      const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };
      await b.saveWork("b");
      await until(() => kinds.length > 0);
      expect(kinds.at(-1)).toContain("sandbox-overlap/row");
      await b.mergeBack();
      await until(() => kinds.some((k) => k.includes("source-moved/row")));
      expect(kinds.at(-1)).toContain("source-moved/row");
      hints.stop();
      await b.destroy();
      // policy: stock by rule (sandbox), the rest from the source; then my item cost re-applied would be the question in 7.9
      await a.syncFromSource({ resolutions: { inventory: { default: "source", tables: { stock: "sandbox" } } } });
      expect(await a.queryInstance("inventory", "SELECT (SELECT n FROM stock) AS n, (SELECT cost FROM items) AS cost")).toEqual([{ n: 2, cost: 12 }]);
      // SOURCE_DIRTY: a colleague leaves uncommitted edits on main
      const p = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
      await p.execute("UPDATE items SET cost = 13 WHERE id = 1");
      await p.close();
      expect((await a.status())[0]!.sourceDirty).toBe(true);
      expect(await a.mergeBack().then(() => "merged", (e: unknown) => (e as LibraryError).code)).toBe("SOURCE_DIRTY");
      const p2 = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
      await p2.add(); await p2.commit("finally committed"); await p2.close();
      // force: the sandbox wins every conflicting row
      await a.executeInstance("inventory", "UPDATE items SET cost = 99 WHERE id = 1");
      await a.saveWork("mine wins");
      await a.mergeBack({ force: true });
      await a.destroy();
    } catch (error) {
      await b.destroy({ discard: true }).catch(() => undefined);
      await a.destroy({ discard: true }).catch(() => undefined);
      throw error;
    }
    expect(rows(file, "main", "SELECT (SELECT n FROM stock) AS n, (SELECT cost FROM items) AS cost")).toEqual([{ n: 2, cost: 99 }]);
  });
});

describe("GUIDE.md: fixes after the Sonnet experiment", () => {
  it("4 instanceId on listInstances/status (and the agent view), typed log commits", async () => {
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "a.db"), { schema: "CREATE TABLE p(id INTEGER PRIMARY KEY);", committer });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("crm", file);
      expect((await ws.listInstances())[0]!.instanceId).toBe("crm");
      expect((await ws.status())[0]!.instanceId).toBe("crm");
      expect((await ws.agentView().status())[0]!.instanceId).toBe("crm");
      await ws.executeInstance("crm", "INSERT INTO p VALUES (1)");
      await ws.saveWork("one");
      const [commit] = (await ws.log())[0]!.commits;
      const typed: lib.LogCommit = commit!;
      expect([typed.message, typed.committer, typeof typed.commit_hash, typeof typed.date, typeof typed.email]).toEqual(["one", "Guide Test", "string", "string", "string"]);
    } finally {
      await ws.destroy({ discard: true });
    }
  });

  it("8.C ChangeSetConflictError names the database; compose's lookup and objectsOf reach references nobody points at", () => {
    const set = (cost: number): ChangeSet => ({ version: 1, tables: [{ db: "inventory", table: "items", keyColumns: ["id"], inserts: [], updates: [{ key: { id: 10 }, set: { cost } }], deletes: [] }] });
    try { merge([set(1), set(2)]); throw new Error("no conflict"); } catch (e) {
      const c = e as mapper.ChangeSetConflictError;
      expect([c.db, c.table, c.key]).toEqual(["inventory", "items", { id: 10 }]);
      expect(c.message).toContain("inventory.items");
    }
    class Product { id: number; constructor(id: number) { this.id = id; } }
    class Line { product: Product; constructor(product: Product) { this.product = product; } }
    class Order { id: number; lines: Line[] = []; constructor(id: number) { this.id = id; } }
    const m = defineMapping({
      entities: {
        product: { source: "products", key: ["id"], reference: true, fromRow: (r: Row) => new Product(Number(r.id)) },
        order: { source: "orders", key: ["id"], fromRow: (r) => new Order(Number(r.id)),
                 toRows: (o: Order) => [{ target: { db: "d", table: "orders" }, key: { id: o.id }, row: { id: o.id } }], tables: [{ db: "d", table: "orders" }] },
        line: { source: "lines", key: ["order_id", "line_no"], parent: { entity: "order", foreignKey: { order_id: "id" } },
                fromRow: (r, ctx) => new Line(ctx.ref<Product>("product", { id: r.product_id }) as Product),
                attach: (o: Order, l: Line) => { o.lines.push(l); }, children: (o: Order) => o.lines,
                toRows: (l: Line) => [{ target: { db: "d", table: "lines" }, key: { order_id: undefined, line_no: 1 }, row: { line_no: 1, product_id: l.product.id } }], tables: [{ db: "d", table: "lines" }] }
      }
    });
    const result = compose<{ order: Order[] }>(m, { products: [{ id: 7 }, { id: 25 }], orders: [{ id: 1 }], lines: [{ order_id: 1, line_no: 1, product_id: 7 }] });
    const p7 = result.lookup<Product>("product", { id: 7 });
    expect(p7).toBe(result.roots.order[0]!.lines[0]!.product);         // the identity map's instance
    expect(result.lookup<Product>("product", { id: 25 })!.id).toBe(25); // nobody points at it, still reachable
    expect(result.lookup("product", { id: 99 })).toBeUndefined();
    expect(result.objectsOf<Product>("product").map((p) => p.id)).toEqual([7, 25]);
    expect(result.objectsOf("line")).toHaveLength(1);
    expect(() => result.lookup("nope", { id: 1 })).toThrow(mapper.MapperError);
    result.roots.order[0]!.lines[0]!.product = result.lookup<Product>("product", { id: 25 })!;
    expect(diff(m, result.snapshot, result.roots).tables[0]!.updates).toEqual([{ key: { order_id: 1, line_no: 1 }, set: { product_id: 25 } }]);
  });

  it("8.C converters called by hand in callback style; 7.9 previewSync reports a constraint violation without throwing", async () => {
    expect(mapper.nullable(mapper.isoDate).write(null)).toBeNull();
    expect(mapper.isoDate.write(mapper.isoDate.read("2026-03-01T00:00:00.000Z"))).toBe("2026-03-01T00:00:00.000Z");
    const dir = makeTempDir("dlw-guide-");
    const file = await createDatabase(path.join(dir, "a.db"), { schema: "CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE);", committer });
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("x", file);
      await ws.executeInstance("x", "INSERT INTO p VALUES (1, 'dup')");
      await ws.saveWork("mine");
      await peerCommits(file, ["INSERT INTO p VALUES (2, 'dup')"], "peer");
      const preview = await ws.previewSync();
      expect(preview.clean).toBe(false);
      expect(preview.instances[0]!.constraintViolations).toEqual([{ table: "p", count: 2 }]);
    } finally {
      await ws.destroy({ discard: true });
    }
  });
});

describe("GUIDE.md section 16: the skeleton and section 11: verification", () => {
  it("startup cleans leftovers; runTask merges on approval, rejects with no change, refuses broken references; verify reads the real branch", async () => {
    const files = await twoDbs();
    const db = openDb(files.crm, "main");
    try { db.prepare("SELECT dolt_branch('ws-crashed')").get(); } finally { db.close(); }
    await deleteSandboxes(files.crm, (await listSandboxes(files.crm)).map((x) => x.name)); // the startup step
    expect(branches(files.crm).map((b) => b.name)).toEqual(["main"]);

    async function references(view: MergeValidationView): Promise<string[]> {
      const customers = new Set(((await view.query("crm", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
      const orders = (await view.query("orders", "SELECT id, customer_id FROM orders")) as { id: number; customer_id: string }[];
      return orders.filter((o) => !customers.has(o.customer_id)).map((o) => `order ${o.id} refers to the missing customer ${o.customer_id}`);
    }
    async function runTask(task: (ws: Workspace) => Promise<void>, approve: (summary: unknown) => Promise<boolean> | boolean = () => true): Promise<"merged" | "rejected"> {
      const ws = new Workspace({ defaultSourceBranch: "main", committer });
      try {
        for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
        await task(ws);
        await ws.saveWork("task");
        if (!(await approve({ diff: await ws.diff(), log: await ws.log() }))) { await ws.destroy({ discard: true }); return "rejected"; }
        await ws.mergeBack({ validate: references });
        await ws.destroy();
        return "merged";
      } catch (error) {
        if (error instanceof WorkspaceOperationError && error.partial) throw error;
        await ws.destroy({ discard: true }).catch(() => undefined);
        throw error;
      }
    }
    const add = (id: string) => async (ws: Workspace) => {
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", [id, "N"]);
      await ws.executeInstance("orders", "INSERT INTO orders(customer_id, status) VALUES (?, 'new')", [id]);
    };
    expect(await runTask(add("cust-0001"), () => false)).toBe("rejected");
    expect(rows(files.crm, "main", "SELECT count(*) AS n FROM customers")[0]?.n).toBe(0);
    expect(await runTask(add("cust-0001"))).toBe("merged");
    await expect(runTask(async (ws) => { await ws.executeInstance("orders", "INSERT INTO orders(customer_id, status) VALUES ('cust-9999', 'new')"); })).rejects.toThrow(/missing customer cust-9999/);
    const real = new DoltLiteInstance(files.crm, doltliteAdapter, { branch: "main" });
    try { expect(await real.query("SELECT id, tier FROM customers ORDER BY id")).toEqual([{ id: "cust-0001", tier: "free" }]); } finally { await real.close(); }
    for (const f of [files.crm, files.orders]) expect(branches(f).map((b) => b.name)).toEqual(["main"]);
  });
});
