// GUIDE.md is the one self-contained document for app builders, so it must stay true. This file (1) checks that it names every
// public name and error code, and (2) runs the flows it teaches, written the way the guide writes them.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { branchHead, branches, rows } from "../support/inspect.js";
import { openDb } from "../support/driver.js";
import * as lib from "../../src/index.js";
import {
  DoltLiteInstance, LibraryError, Workspace, WorkspaceOperationError, compactDatabase, createDatabase, deleteSandboxes, doltliteAdapter,
  listSandboxes, type MergeValidationView, type MergeValidator
} from "../../src/index.js";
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
    for (const name of Object.keys(mapper)) {
      if (["quoteIdentifier", "dependenciesOf", "ValidationError"].includes(name)) continue; // small helpers, covered by the mapper README
      expect(guide, `mapper export ${name}`).toContain(name);
    }
    for (const code of ["INVALID_MAPPING", "MISSING_SOURCE", "MISSING_KEY", "ORPHAN_ROW", "DUPLICATE_ROW", "DANGLING_REFERENCE", "VALIDATION_FAILED", "INVALID_VALUE", "DEPENDENCY_CYCLE"]) {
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
