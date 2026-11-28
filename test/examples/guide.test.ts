// GUIDE.md is the one self-contained document for app builders, so it must stay true. This file (1) checks that it names every
// public name and error code, and (2) runs the flows it teaches, written the way the guide writes them.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { branchHead, branches, rows } from "../support/inspect.js";
import { openDb } from "../support/driver.js";
import * as lib from "../../src/index.js";
import { DoltLiteInstance, LibraryError, Workspace, WorkspaceOperationError, createDatabase, doltliteAdapter } from "../../src/index.js";
import { LIBRARY_ERROR_CODES } from "../../src/errors.js";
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

  it("mentions every library error code and every mapper export and mapper error code", () => {
    for (const code of LIBRARY_ERROR_CODES) expect(guide, `code ${code}`).toContain(code);
    for (const name of Object.keys(mapper)) {
      if (["quoteIdentifier", "dependenciesOf", "ValidationError"].includes(name)) continue; // small helpers, covered by the mapper README
      expect(guide, `mapper export ${name}`).toContain(name);
    }
    for (const code of ["INVALID_MAPPING", "MISSING_SOURCE", "MISSING_KEY", "ORPHAN_ROW", "DUPLICATE_ROW", "DANGLING_REFERENCE", "VALIDATION_FAILED", "INVALID_VALUE", "DEPENDENCY_CYCLE"]) {
      expect(guide, `mapper code ${code}`).toContain(code);
    }
  });

  it("every in-page link points at a heading that exists", () => {
    const slug = (h: string) => h.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ /g, "-");
    const headings = new Set([...guide.matchAll(/^#{2,4} (.+)$/gm)].map((m) => slug(m[1] as string)));
    for (const m of guide.matchAll(/\]\(#([^)]+)\)/g)) expect(headings.has(m[1] as string), `link #${m[1]}`).toBe(true);
  });
});

const committer = { name: "Guide Test", email: "guide@example.invalid" };

describe("GUIDE.md section 3: the first program", () => {
  it("creates if missing (twice is fine), edits two databases, merges all or nothing", async () => {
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
      await ensure(catalog, "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL);");
      await ensure(billing, "CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL);");
    }
    const ws = new Workspace({ defaultSourceBranch: "main", committer });
    try {
      await ws.attachInstance("catalog", catalog);
      await ws.attachInstance("billing", billing);
      await ws.executeInstance("catalog", "INSERT INTO products(name, price_cents) VALUES (?, ?)", ["Anvil", 1000]);
      await ws.executeInstance("billing", "INSERT INTO invoices(customer_id, total_cents) VALUES (?, ?)", ["cust-0001", 1000]);
      const found = await ws.queryInstance("catalog", "SELECT id, name FROM products ORDER BY id");
      expect(found).toEqual([{ id: 1, name: "Anvil" }]);
      await ws.saveWork("first product and invoice");
      const preview = await ws.previewMerge();
      expect(preview.clean).toBe(true);
      await ws.mergeBack();
      await ws.destroy();
    } catch (error) {
      await ws.destroy({ discard: true }).catch(() => undefined);
      throw error;
    }
    expect(rows(catalog, "main", "SELECT name FROM products")).toEqual([{ name: "Anvil" }]);
    expect(rows(billing, "main", "SELECT total_cents FROM invoices")).toEqual([{ total_cents: 1000 }]);
  });
});

/** The helper of section 7.1 */
class ConflictError extends Error { readonly preview: unknown; constructor(preview: unknown) { super("the merge would conflict"); this.preview = preview; } }
async function inWorkspace<T>(files: { [id: string]: string }, message: string, work: (ws: Workspace) => Promise<T>): Promise<T> {
  const ws = new Workspace({ defaultSourceBranch: "main", committer });
  try {
    for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
    const result = await work(ws);
    await ws.saveWork(message);
    const preview = await ws.previewMerge();
    if (!preview.clean) throw new ConflictError(preview);
    await ws.mergeBack();
    await ws.destroy();
    return result;
  } catch (error) {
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

describe("GUIDE.md section 7: life cycles", () => {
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

  it("7.1 a peer's conflicting change is a ConflictError, nothing merged", async () => {
    const files = await twoDbs();
    await inWorkspace(files, "seed", async (ws) => { await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "Customer One"]); });
    await expect(inWorkspace(files, "mine", async (ws) => {
      await ws.executeInstance("crm", "UPDATE customers SET tier = 'pro' WHERE id = ?", ["cust-0001"]);
      const peer = openDb(files.crm, "main"); // a peer changes the same row on main meanwhile
      try { peer.exec("UPDATE customers SET tier = 'enterprise' WHERE id = 'cust-0001'"); peer.prepare("SELECT dolt_commit('-Am', ?)").get("peer"); } finally { peer.close(); }
    })).rejects.toBeInstanceOf(ConflictError);
    expect(rows(files.crm, "main", "SELECT tier FROM customers")).toEqual([{ tier: "enterprise" }]);
  });

  it("7.2 review before merge: diff and preview first, reject discards, approve merges", async () => {
    const files = await twoDbs();
    for (const approved of [false, true]) {
      const ws = new Workspace({ defaultSourceBranch: "main", committer });
      await ws.attachInstance("crm", files.crm);
      await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", [approved ? "cust-0002" : "cust-0001", "Name"]);
      await ws.saveWork("proposed changes");
      const changes = await ws.diff({ includeRows: true, limit: 50 });
      const preview = await ws.previewMerge();
      expect(changes[0]?.tables.map((t) => t.name)).toEqual(["customers"]);
      if (approved && preview.clean) { await ws.mergeBack(); await ws.destroy(); } else await ws.destroy({ discard: true });
    }
    expect(rows(files.crm, "main", "SELECT id FROM customers")).toEqual([{ id: "cust-0002" }]); // only the approved one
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
      expect(steps.map((s) => s.table).slice(0, 2)).toEqual(["orders", "orders"]); // parents first
      for (const s of toSql(steps)) await ws.executeInstance(s.db, s.sql, s.params);
    });
    expect(rows(file, "main", "SELECT count(*) AS n FROM order_lines")[0]?.n).toBe(3);
    expect(() => merge([fromOrderPlaced(events[0]!), { ...fromOrderPlaced({ ...events[0]!, customerId: "other" }) }])).toThrow(mapper.ChangeSetConflictError);
  });
});

describe("GUIDE.md section 16: the skeleton and section 11: verification", () => {
  it("runTask merges on approval, rejects with no change, and verify reads the real branch with a standalone instance", async () => {
    const files = await twoDbs();
    async function runTask(task: (ws: Workspace) => Promise<void>, approve: (summary: unknown) => Promise<boolean> | boolean = () => true): Promise<"merged" | "rejected"> {
      const ws = new Workspace({ defaultSourceBranch: "main", committer });
      try {
        for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
        await task(ws);
        await ws.saveWork("task");
        const summary = { diff: await ws.diff(), preview: await ws.previewMerge() };
        if (!summary.preview.clean || !(await approve(summary))) { await ws.destroy({ discard: true }); return "rejected"; }
        await ws.mergeBack();
        await ws.destroy();
        return "merged";
      } catch (error) {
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
    const real = new DoltLiteInstance(files.crm, doltliteAdapter, { branch: "main" });
    try { expect(await real.query("SELECT id, tier FROM customers ORDER BY id")).toEqual([{ id: "cust-0001", tier: "free" }]); } finally { await real.close(); }
    for (const f of [files.crm, files.orders]) expect(branches(f).map((b) => b.name)).toEqual(["main"]);
  });
});
