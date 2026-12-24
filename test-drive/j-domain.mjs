// Helper of section J (tester T4): a desk domain for the mapper. Plain JavaScript classes, the mapping, seeds, and an
// independent flattening of an object graph into rows (so the checks never use the mapper to compare the mapper).
import { defineMapping, field, boolean01, compose, diff, merge, order, toSql, countChanges } from "../dist/mapper/index.js";
import { DoltLiteInstance } from "../dist/index.js";

export class Category { constructor(id, name, parentId) { this.id = id; this.name = name; this.parentId = parentId; } }
export class Product { constructor(id, sku, name, categoryId, priceCents, stock, active) { Object.assign(this, { id, sku, name, categoryId, priceCents, stock, active }); } }
export class Customer { constructor(id, name) { Object.assign(this, { id, name }); } }
export class Order { constructor(id, customerId, customer, status, placedOn) { Object.assign(this, { id, customerId, customer, status, placedOn, lines: [], tags: [] }); } }
export class OrderLine { constructor(lineNo, productId, product, qty, unitPriceCents) { Object.assign(this, { lineNo, productId, product, qty, unitPriceCents }); } }
export class Tag { constructor(name) { this.name = name; } }

export const desk = defineMapping({
  entities: {
    customer: { source: "customers", key: ["id"], reference: true, fromRow: (r) => new Customer(String(r.id), String(r.name)) },
    product: {
      source: "products", key: ["id"],
      fields: { id: "id", sku: "sku", name: "name", categoryId: field("category_id"), priceCents: field("price_cents"), stock: "stock", active: field("active", boolean01) },
      create: (p) => new Product(Number(p.id), String(p.sku), String(p.name), Number(p.categoryId), Number(p.priceCents), Number(p.stock), p.active === true),
      target: { db: "products", table: "products" },
      newKey: (_p, ctx) => ({ id: ctx.nextInt("products", "products", "id") }),
      assignKey: (p, key) => { p.id = Number(key.id); }
    },
    category: {
      source: "categories", key: ["id"],
      fields: { id: "id", name: "name", parentId: field("parent_id") },
      create: (p) => new Category(Number(p.id), String(p.name), p.parentId == null ? null : Number(p.parentId)),
      target: { db: "products", table: "categories" },
      newKey: (_c, ctx) => ({ id: ctx.nextInt("products", "categories", "id") }),
      assignKey: (c, key) => { c.id = Number(key.id); }
    },
    order: {
      source: "orders", key: ["id"],
      fromRow: (r, ctx) => new Order(Number(r.id), String(r.customer_id), ctx.ref("customer", { id: r.customer_id }), String(r.status), String(r.placed_on)),
      toRows: (o) => [{ target: { db: "orders", table: "orders" }, key: { id: o.id }, row: { id: o.id, customer_id: o.customerId, status: o.status, placed_on: o.placedOn } }],
      tables: [{ db: "orders", table: "orders" }],
      keyOf: (o) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("orders", "orders", "id") }),
      assignKey: (o, key) => { o.id = Number(key.id); }
    },
    line: {
      source: "order_lines", key: ["order_id", "line_no"],
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r, ctx) => new OrderLine(Number(r.line_no), Number(r.product_id), ctx.ref("product", { id: r.product_id }), Number(r.qty), Number(r.unit_price_cents)),
      attach: (o, l) => { o.lines.push(l); },
      children: (o) => o.lines,
      toRows: (l) => [{ target: { db: "orders", table: "order_lines" }, key: { order_id: undefined, line_no: l.lineNo }, row: { order_id: undefined, line_no: l.lineNo, product_id: l.productId, qty: l.qty, unit_price_cents: l.unitPriceCents } }],
      tables: [{ db: "orders", table: "order_lines" }],
      orphans: "skip"
    },
    tag: {
      source: "order_tags", key: ["order_id", "tag"],
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r) => new Tag(String(r.tag)),
      attach: (o, t) => { o.tags.push(t); },
      children: (o) => o.tags,
      toRows: (t) => [{ target: { db: "orders", table: "order_tags" }, key: { order_id: undefined, tag: t.name }, row: { order_id: undefined, tag: t.name } }],
      tables: [{ db: "orders", table: "order_tags" }],
      orphans: "skip"
    }
  }
});

/** Rows of the whole desk, as read from the given databases (sandbox or main). `visibleOrders` limits orders (a subset). */
export async function readAll(q, { visibleOrders } = {}) {
  const orderWhere = visibleOrders ? ` WHERE ${visibleOrders}` : "";
  const orders = await q("orders", `SELECT id, customer_id, status, placed_on FROM orders${orderWhere} ORDER BY id`);
  const ids = orders.map((o) => o.id).join(",") || "NULL";
  return {
    customers: await q("customers", "SELECT id, name FROM customers ORDER BY id"),
    products: await q("products", "SELECT id, sku, name, category_id, price_cents, stock, active FROM products ORDER BY id"),
    categories: await q("products", "SELECT id, name, parent_id FROM categories ORDER BY id"),
    orders,
    order_lines: await q("orders", `SELECT order_id, line_no, product_id, qty, unit_price_cents FROM order_lines WHERE order_id IN (${ids}) ORDER BY order_id, line_no`),
    order_tags: await q("orders", `SELECT order_id, tag FROM order_tags WHERE order_id IN (${ids}) ORDER BY order_id, tag`)
  };
}
/** Plain-object view of the rows of a workspace (`ws.queryInstance`), and of a standalone read of main. */
export const wsQuery = (ws) => (inst, sql) => ws.queryInstance(inst, sql);
export function mainQuery(files) {
  return async (inst, sql) => {
    const f = new DoltLiteInstance(files[inst], (await import("../dist/index.js")).doltliteAdapter, { branch: "main" });
    try { return await f.query(sql); } finally { await f.close(); }
  };
}

/** Flattening of an object graph into rows, keyed the way the database keys them. Independent of the mapper. */
export function flatten(roots) {
  const t = { categories: new Map(), products: new Map(), orders: new Map(), order_lines: new Map(), order_tags: new Map() };
  for (const c of roots.category) t.categories.set(String(c.id), JSON.stringify([c.name, c.parentId]));
  for (const p of roots.product) t.products.set(String(p.id), JSON.stringify([p.sku, p.name, p.categoryId, p.priceCents, p.stock, p.active ? 1 : 0]));
  for (const o of roots.order) {
    t.orders.set(String(o.id), JSON.stringify([o.customerId, o.status, o.placedOn]));
    for (const l of o.lines) t.order_lines.set(`${o.id}/${l.lineNo}`, JSON.stringify([l.productId, l.qty, l.unitPriceCents]));
    for (const g of o.tags) t.order_tags.set(`${o.id}/${g.name}`, "[]");
  }
  return t;
}
/** Counts of inserts, updates and deletes between two flattenings, row by row. */
export function expectedCounts(before, after) {
  const c = { inserts: 0, updates: 0, deletes: 0 };
  for (const table of Object.keys(after)) {
    for (const [k, v] of after[table]) { if (!before[table].has(k)) c.inserts++; else if (before[table].get(k) !== v) c.updates++; }
    for (const k of before[table].keys()) if (!after[table].has(k)) c.deletes++;
  }
  return c;
}
export function sameFlat(a, b) {
  for (const table of Object.keys(a)) {
    if (a[table].size !== b[table].size) return `${table}: ${a[table].size} vs ${b[table].size} rows`;
    for (const [k, v] of a[table]) if (b[table].get(k) !== v) return `${table}[${k}]: ${v} vs ${b[table].get(k)}`;
  }
  return null;
}
/** One atomic batch per database, in statement order (as in the guide). */
export async function runBatches(ws, statements) {
  const byDb = new Map();
  for (const s of statements) (byDb.get(s.db) ?? byDb.set(s.db, []).get(s.db)).push({ sql: s.sql, params: s.params });
  for (const [db, batch] of byDb) await ws.executeBatch(db, batch);
  return statements.length;
}
export { compose, diff, merge, order, toSql, countChanges };
