// Shared by g.mjs and g-client.mjs: the order-entry domain of G1.
import { L, retry } from "./lib.mjs";

export const SCHEMAS = {
  stock: "CREATE TABLE products(id INTEGER PRIMARY KEY, received INTEGER, stock INTEGER); INSERT INTO products VALUES (1,60,60),(2,60,60),(3,60,60),(4,5,5),(5,60,60),(6,60,60)",
  orders: "CREATE TABLE orders(id INTEGER PRIMARY KEY, client INTEGER); CREATE TABLE lines(order_id INTEGER, product INTEGER, qty INTEGER, PRIMARY KEY(order_id, product))",
  invoices: "CREATE TABLE invoices(order_id INTEGER PRIMARY KEY, items INTEGER)"
};
export const PRICE = 10;
export const rules = async (view) => {
  const p = await view.query("stock", "SELECT * FROM products"), o = await view.query("orders", "SELECT * FROM orders"), l = await view.query("orders", "SELECT * FROM lines"), inv = await view.query("invoices", "SELECT * FROM invoices");
  const bad = [];
  const ids = new Set(p.map((x) => x.id)), orders = new Set(o.map((x) => x.id));
  for (const x of l) { if (!ids.has(x.product)) bad.push(`line of order ${x.order_id}: unknown product ${x.product}`); if (!orders.has(x.order_id)) bad.push(`line without order ${x.order_id}`); }
  for (const x of p) { const used = l.filter((y) => y.product === x.id).reduce((s, y) => s + y.qty, 0); if (x.stock < 0) bad.push(`stock of ${x.id} below zero`); if (x.stock !== x.received - used) bad.push(`stock of ${x.id} is ${x.stock}, should be ${x.received - used}`); }
  for (const id of orders) { const items = l.filter((y) => y.order_id === id).reduce((s, y) => s + y.qty, 0), i = inv.find((y) => y.order_id === id); if (!i) bad.push(`order ${id} has no invoice`); else if (i.items !== items) bad.push(`invoice of ${id} says ${i.items}, lines ${items}`); }
  for (const x of inv) if (!orders.has(x.order_id)) bad.push(`invoice without order ${x.order_id}`);
  return bad;
};
export const orderFlaw = (r) => (r.chance(0.3) ? r.pick(["overdraw", "unknown product", "wrong invoice", "no stock update", "no invoice"]) : "none");

/** One order of one client: retried from a fresh workspace on a conflict or a busy database. Returns what happened. */
export async function placeOrder(files, id, client, r, stats) {
  const flaw = orderFlaw(r);
  const picked = [...new Set([1 + r.int(6), 1 + r.int(6)])].map((product) => ({ product, qty: 1 + r.int(3) }));
  if (flaw === "overdraw") picked[0].qty = 1000;
  if (flaw === "unknown product") picked[0].product = 99;
  for (let attempt = 1; attempt <= 60; attempt++) {
    const ws = new L.Workspace({ defaultSourceBranch: "main" });
    try {
      for (const [k, f] of Object.entries(files)) await retry(() => ws.attachInstance(k, f));
      await ws.executeInstance("orders", "INSERT INTO orders VALUES (?, ?)", [id, client]);
      for (const l of picked) {
        await ws.executeInstance("orders", "INSERT INTO lines VALUES (?, ?, ?)", [id, l.product, l.qty]);
        if (flaw !== "no stock update") await ws.executeInstance("stock", "UPDATE products SET stock = stock - ? WHERE id = ?", [l.qty, l.product]);
      }
      if (flaw !== "no invoice") await ws.executeInstance("invoices", "INSERT INTO invoices VALUES (?, ?)", [id, picked.reduce((s, l) => s + l.qty, 0) + (flaw === "wrong invoice" ? 1 : 0)]);
      await retry(() => ws.saveWork(`order ${id}`));
      await retry(() => ws.mergeBack({ validate: rules }));
      stats.merged = (stats.merged ?? 0) + 1;
      return { id, flaw, picked, merged: true, attempt };
    } catch (e) {
      const why = L.refusalOf(e);
      stats[why] = (stats[why] ?? 0) + 1;
      // a rule refusal of a sound order can be a stale decrement (somebody merged meanwhile): try again from fresh
      if (why === "rules" && flaw !== "none") return { id, flaw, picked, merged: false, attempt, problems: e.problems.slice(0, 3) };
      if (why === "rules" && picked.some((l) => l.product === 4)) { if (attempt > 8) return { id, flaw: "sold out", picked, merged: false, attempt }; }
      else if (why !== "conflicts" && why !== "rules" && !(e.retryable || e.outcomes?.some((o) => o.error?.retryable))) throw e;
    } finally { await retry(() => ws.destroy({ discard: true })); }
  }
  throw new Error(`order ${id} (${flaw}) never landed`);
}
