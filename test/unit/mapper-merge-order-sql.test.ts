import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "../support/t.js";
import {
  ChangeSetConflictError, MapperError, compose, deserializeChangeSet, diff, emptyChangeSet, isEmpty, merge, order, quoteIdentifier,
  rowsInserted, serializeChangeSet, toSql
} from "../../src/mapper/index.js";
import type { ChangeSet, TableChange } from "../../src/mapper/index.js";
import { Customer, Money, Order, Product, accountsMapping, catalogMapping, sampleRows } from "../support/mapper-domain.js";

const table = (db: string, name: string, over: Partial<TableChange> = {}): TableChange => ({ db, table: name, keyColumns: ["id"], inserts: [], updates: [], deletes: [], ...over });
const cs = (...tables: TableChange[]): ChangeSet => ({ version: 1, tables });
const conflicts = (fn: () => unknown): boolean => { try { fn(); return false; } catch (e) { return e instanceof ChangeSetConflictError; } };

describe("merge", () => {
  it("combines disjoint change sets and identical edits", () => {
    const a = cs(table("d", "t", { inserts: [{ id: 1, v: "a" }], updates: [{ key: { id: 5 }, set: { v: "x" } }] }));
    const b = cs(table("d", "t", { inserts: [{ id: 1, v: "a" }, { id: 2, v: "b" }], updates: [{ key: { id: 5 }, set: { w: 1 } }] }), table("d", "u", { deletes: [{ id: 9 }] }));
    const m = merge([a, b]);
    expect(m.tables.map((t) => t.table)).toEqual(["t", "u"]);
    expect(m.tables[0]?.inserts).toEqual([{ id: 1, v: "a" }, { id: 2, v: "b" }]);
    expect(m.tables[0]?.updates).toEqual([{ key: { id: 5 }, set: { v: "x", w: 1 } }]);
    expect(isEmpty(merge([]))).toBe(true);
    expect(isEmpty(emptyChangeSet())).toBe(true);
  });

  it("refuses every contradiction (nothing is resolved silently)", () => {
    const ins = (v: string) => cs(table("d", "t", { inserts: [{ id: 1, v }] }));
    const upd = (v: string) => cs(table("d", "t", { updates: [{ key: { id: 1 }, set: { v } }] }));
    const del = cs(table("d", "t", { deletes: [{ id: 1 }] }));
    expect(conflicts(() => merge([ins("a"), ins("b")]))).toBe(true);
    expect(conflicts(() => merge([upd("a"), upd("b")]))).toBe(true);
    expect(conflicts(() => merge([ins("a"), upd("a")]))).toBe(true);
    expect(conflicts(() => merge([upd("a"), ins("a")]))).toBe(true);
    expect(conflicts(() => merge([upd("a"), del]))).toBe(true);
    expect(conflicts(() => merge([del, upd("a")]))).toBe(true);
    expect(conflicts(() => merge([ins("a"), del]))).toBe(true);
    expect(conflicts(() => merge([del, ins("a")]))).toBe(true);
    expect(conflicts(() => merge([cs(table("d", "t")), cs(table("d", "t", { keyColumns: ["id", "k"] }))]))).toBe(true);
    expect(merge([del, del]).tables[0]?.deletes).toEqual([{ id: 1 }]);
  });

  it("an import that touches a row another graph changed is found as a conflict", () => {
    const { roots, snapshot } = compose<{ product: Product[] }>(catalogMapping, sampleRows());
    (roots.product[0] as Product).price = Money.cents(1111); // graph B edits product 1
    const graph = diff(catalogMapping, snapshot, roots);
    const imported = diff(catalogMapping, undefined, { product: [new Product(1, "sku-000001", "Anvil", Money.cents(2222), true)] }, {
      existing: [{ target: { db: "catalog", table: "products" }, key: { id: 1 }, row: { id: 1, sku: "sku-000001", name: "Anvil", price_cents: 1000, active: 1 } }]
    });
    expect(conflicts(() => merge([graph, imported]))).toBe(true);
  });

  it("rowsInserted lists the rows a change set creates, usable as known/existing rows of another diff", () => {
    const rows = rowsInserted(cs(table("d", "t", { inserts: [{ id: 3, v: "z" }] })));
    expect(rows).toEqual([{ target: { db: "d", table: "t" }, key: { id: 3 }, row: { id: 3, v: "z" } }]);
  });
});

describe("order", () => {
  it("inserts parents first, deletes children first, updates in between", () => {
    const { roots, snapshot } = compose<{ customer: Customer[] }>(accountsMapping, sampleRows());
    const [one, two] = roots.customer as [Customer, Customer];
    one.orders.delete(10); // deletes lines then the order
    const fresh = new Customer(undefined, "Customer Three", "free", "east");
    const o = new Order(undefined, new Date("2025-04-01T00:00:00.000Z"), "new");
    fresh.addOrder(o);
    roots.customer.push(fresh);
    two.upgrade("enterprise");
    const steps = order(diff(accountsMapping, snapshot, roots), [accountsMapping]);
    const idx = (op: string, tableName: string) => steps.findIndex((s) => s.op === op && s.table === tableName);
    expect(idx("insert", "customers")).toBeLessThan(idx("insert", "addresses")); // tables listed in order within an entity
    expect(idx("insert", "customers")).toBeLessThan(idx("insert", "orders")); // a child after its parent
    expect(steps.findIndex((s) => s.op === "update")).toBeGreaterThan(steps.map((s) => s.op).lastIndexOf("insert") - 1);
    expect(idx("delete", "order_lines")).toBeLessThan(idx("delete", "orders")); // children deleted first
    expect(steps.map((s) => s.op).join(",")).toMatch(/^(insert,)+update,(delete,?)+$/);
  });

  it("link rows come after both ends on insert and before them on delete", () => {
    const { roots, snapshot } = compose<{ category: any[]; product: Product[] }>(catalogMapping, sampleRows());
    const p = new Product(undefined, "sku-000004", "Hammer", Money.cents(900), true);
    roots.product.push(p);
    roots.category[0].products.add(p);
    const steps = order(diff(catalogMapping, snapshot, roots), [catalogMapping]);
    expect(steps.findIndex((s) => s.table === "products")).toBeLessThan(steps.findIndex((s) => s.table === "product_categories"));
  });

  it("extra dependencies order tables across mappings, and a cycle is DEPENDENCY_CYCLE", () => {
    const change = cs(table("a", "x", { inserts: [{ id: 1 }] }), table("b", "y", { inserts: [{ id: 1 }] }));
    const steps = order(change, [], [{ table: { db: "a", table: "x" }, after: { db: "b", table: "y" } }]);
    expect(steps.map((s) => s.table)).toEqual(["y", "x"]);
    try {
      order(change, [], [{ table: { db: "a", table: "x" }, after: { db: "b", table: "y" } }, { table: { db: "b", table: "y" }, after: { db: "a", table: "x" } }]);
      expect.unreachable("a cycle must throw");
    } catch (e) {
      expect(e instanceof MapperError && e.code === "DEPENDENCY_CYCLE").toBe(true);
    }
  });
});

describe("toSql", () => {
  it("quotes identifiers and binds every value", () => {
    const sql = toSql([
      { op: "insert", db: "d", table: "t", row: { id: 1, name: "x'); DROP TABLE t;--" } },
      { op: "update", db: "d", table: "t", key: { id: 1 }, set: { name: "y", note: null } },
      { op: "delete", db: "d", table: "t", key: { id: 1, k: "a" } }
    ]);
    expect(sql[0]).toEqual({ db: "d", table: "t", sql: 'INSERT INTO "t" ("id", "name") VALUES (?, ?)', params: [1, "x'); DROP TABLE t;--"] });
    expect(sql[1]?.sql).toBe('UPDATE "t" SET "name" = ?, "note" = ? WHERE "id" = ?');
    expect(sql[1]?.params).toEqual(["y", null, 1]);
    expect(sql[2]?.sql).toBe('DELETE FROM "t" WHERE "id" = ? AND "k" = ?');
    for (const s of sql) expect(s.sql).not.toContain("DROP");
  });

  it("escapes embedded quotes and refuses empty or NUL identifiers and empty statements", () => {
    expect(quoteIdentifier('we"ird')).toBe('"we""ird"');
    expect(() => quoteIdentifier("")).toThrow(MapperError);
    expect(() => quoteIdentifier("a\0b")).toThrow(MapperError);
    expect(() => toSql([{ op: "insert", db: "d", table: "t", row: {} }])).toThrow(MapperError);
    expect(() => toSql([{ op: "update", db: "d", table: "t", key: { id: 1 }, set: {} }])).toThrow(MapperError);
    expect(() => toSql([{ op: "delete", db: "d", table: "t", key: {} }])).toThrow(MapperError);
  });
});

describe("serialize", () => {
  it("round-trips through JSON, including bigint, bytes and dates", () => {
    const original = cs(table("d", "t", {
      inserts: [{ id: 1n, blob: new Uint8Array([1, 2, 255]), at: new Date("2025-01-01T00:00:00.000Z"), s: "x", n: null, big: 9007199254740993n }],
      updates: [{ key: { id: 2 }, set: { v: 1.5 } }],
      deletes: [{ id: 3 }]
    }));
    const back = deserializeChangeSet(JSON.parse(JSON.stringify(serializeChangeSet(original))));
    expect(back).toEqual(original);
    expect(() => deserializeChangeSet({ version: 2, tables: [] })).toThrow(MapperError);
    expect(() => deserializeChangeSet(null)).toThrow(MapperError);
  });
});

describe("independence: the mapper stands on its own", () => {
  const dir = join(process.cwd(), "src", "mapper");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));

  it("imports nothing outside src/mapper and nothing from node:", () => {
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      for (const m of text.matchAll(/(?:import|export)[^;]*?from\s+"([^"]+)"/g)) {
        const spec = m[1] as string;
        expect(spec.startsWith("./"), `${f} imports "${spec}"`).toBe(true);
      }
      expect(text.includes("node:"), `${f} mentions node:`).toBe(false);
      expect(/console\./.test(text), `${f} uses console`).toBe(false);
    }
  });

  it("knows nothing of DoltLite, workspaces or branches", () => {
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8").toLowerCase();
      for (const word of ["doltlite", "workspace", "mergeback", "savework"]) {
        expect(text.includes(word), `${f} mentions ${word}`).toBe(false);
      }
    }
  });
});
