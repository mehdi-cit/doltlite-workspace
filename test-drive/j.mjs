// Section J (domain objects through the mapper), tester T4. Expected results are written before each run.
import fs from "node:fs";
import path from "node:path";
import { here, tempDir, scenario, main, same, raw, L, rng, checkFile, commitOn } from "./lib.mjs";
import { desk, readAll, mainQuery, flatten, expectedCounts, sameFlat, runBatches, compose, diff, merge, order, toSql, countChanges, Category, Product, Customer, Order, OrderLine, Tag } from "./j-domain.mjs";

const SCHEMAS = {
  products: "CREATE TABLE categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent_id INTEGER); CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category_id INTEGER NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER NOT NULL, active INTEGER NOT NULL);",
  customers: "CREATE TABLE customers(id TEXT PRIMARY KEY, name TEXT NOT NULL);",
  orders: "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL, placed_on TEXT NOT NULL); CREATE TABLE order_lines(order_id INTEGER NOT NULL, line_no INTEGER NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL, PRIMARY KEY(order_id, line_no)); CREATE TABLE order_tags(order_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(order_id, tag));"
};
const COMMITTER = { name: "Desk", email: "desk@example.invalid" };
const SEED1 = {
  products: "INSERT INTO categories(id,name,parent_id) VALUES (1,'Tools',NULL),(2,'Garden',NULL),(3,'Drills',1); INSERT INTO products(id,sku,name,category_id,price_cents,stock,active) VALUES (1,'SKU-1','Hammer',1,1000,20,1),(2,'SKU-2','Rake',2,800,8,1),(3,'SKU-3','Drill',3,4000,3,1),(5,'SKU-5','Hose',2,1500,4,0),(7,'SKU-7','Level',1,1599,9,1);",
  customers: "INSERT INTO customers(id,name) VALUES ('cust-0001','Ann'),('cust-0002','Ben'),('cust-0003','Cy');",
  orders: "INSERT INTO orders(id,customer_id,status,placed_on) VALUES (1,'cust-0001','closed','2026-10-01'),(2,'cust-0002','open','2026-10-02'),(3,'cust-0003','open','2026-10-03'),(4,'cust-0001','open','2026-10-04'); INSERT INTO order_lines(order_id,line_no,product_id,qty,unit_price_cents) VALUES (1,1,1,2,1000),(2,1,7,3,1599),(3,1,3,1,4000),(4,1,2,1,800),(4,2,1,1,1000); INSERT INTO order_tags(order_id,tag) VALUES (1,'gift'),(3,'bulk'),(4,'vip');"
};
/** Creates the three files of the desk in dir and seeds main (committed, as a colleague would). */
async function seedFiles(dir, seeds) {
  const files = { products: path.join(dir, "products.db"), customers: path.join(dir, "customers.db"), orders: path.join(dir, "orders.db") };
  for (const [k, f] of Object.entries(files)) await L.createDatabase(f, { schema: SCHEMAS[k], committer: COMMITTER });
  for (const [k, f] of Object.entries(files)) if (seeds[k]) commitOn(f, "main", seeds[k], "seed");
  return files;
}
async function openWs(files, opts = {}) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, ...opts });
  for (const [k, f] of Object.entries(files)) await ws.attachInstance(k, f);
  return ws;
}
const q = (ws) => (inst, sql) => ws.queryInstance(inst, sql);

// J1: a real aggregate. Load, edit, diff, save, merge, load again: the graph equals the edited one, and the writes are exactly the changes.
scenario("J1", "A real aggregate: orders, lines, tags, customers, products, a category tree", async (note) => {
  // EXPECT: the edits below give 5 inserts (1 category, 1 order, 2 lines, 1 tag), 4 updates (order status, line qty, product price,
  // category parent) and 2 deletes (1 line, 1 tag). The counts from the change set equal the counts computed from the rows.
  // After save and merge, a fresh load equals the edited graph row by row.
  const dir = tempDir("j1");
  const files = await seedFiles(dir, SEED1);
  const ws = await openWs(files);
  const rows = await readAll(q(ws));
  const { roots, snapshot, lookup } = compose(desk, rows);
  const before = flatten(roots);
  roots.order.find((o) => o.id === 2).status = "shipped";
  roots.order.find((o) => o.id === 2).lines.find((l) => l.lineNo === 1).qty = 4;
  roots.order.find((o) => o.id === 2).lines.push(new OrderLine(2, 5, lookup("product", { id: 5 }), 1, 900));
  const o4 = roots.order.find((o) => o.id === 4); o4.lines.splice(o4.lines.findIndex((l) => l.lineNo === 1), 1);
  roots.order.find((o) => o.id === 3).tags.push(new Tag("rush"));
  const o1 = roots.order.find((o) => o.id === 1); o1.tags.splice(o1.tags.findIndex((t) => t.name === "gift"), 1);
  roots.product.find((p) => p.id === 2).priceCents = 1100;
  roots.category.find((c) => c.id === 3).parentId = 2;
  roots.category.push(new Category(undefined, "Paint", 2));
  const fresh = new Order(undefined, "cust-0002", lookup("customer", { id: "cust-0002" }), "open", "2026-12-01");
  fresh.lines.push(new OrderLine(1, 7, lookup("product", { id: 7 }), 1, 1599));
  roots.order.push(fresh);
  const cs = diff(desk, snapshot, roots);
  const counts = countChanges(cs);
  const statements = toSql(order(cs, [desk]));
  const after = flatten(roots);
  note("change set", counts);
  same(counts, { inserts: 5, updates: 4, deletes: 2 }, "change set counts equal the edits");
  same(counts, expectedCounts(before, after), "change set counts equal the row-by-row count");
  try { same(counts, { inserts: 5, updates: 3, deletes: 2 }, "control"); } catch (x) { note("control", "expected 3 updates instead of 4: " + String(x.message).split("\n")[0]); }
  const n = await runBatches(ws, statements);
  note("statements", n);
  await ws.saveWork("desk edits");
  await ws.mergeBack();
  await ws.destroy();
  const ws2 = await openWs(files);
  const reloaded = flatten(compose(desk, await readAll(q(ws2))).roots);
  await ws2.destroy();
  const diffText = sameFlat(after, reloaded);
  if (diffText) throw new Error("reloaded graph differs: " + diffText);
  note("reloaded rows equal the edited graph", true);
  const newOrderId = raw(files.orders, "SELECT id FROM orders WHERE customer_id = 'cust-0002' AND placed_on = '2026-12-01'");
  same(newOrderId, [{ id: 5 }], "new order gets the next id on main");
  if (JSON.stringify(checkFile(files.orders, { ended: true })) !== "[]" || checkFile(files.products, { ended: true }).length) throw new Error("rules I1/I2");
}, { timeoutMs: 300_000 });

// J2: 1,000 seeded random graphs and random edits. Each seed: a random starting graph, random edits, save, merge, reload.
scenario("J2", "1,000 seeded random graphs with random edits", async (note) => {
  // EXPECT for every seed: the reloaded graph equals the edited graph; the change set counts equal the row-by-row counts (no needless
  // updates); integrity holds (checkFile). Seeds are printed on failure.
  const root = tempDir("j2");
  const tally = { seeds: 0, edits: 0, inserts: 0, updates: 0, deletes: 0 };
  const STAT = ["open", "shipped", "closed"];
  for (let seed = 1; seed <= 1000; seed++) {
    try {
      const r = rng(seed);
      const dir = path.join(root, "s" + seed); fs.mkdirSync(dir);
      // random starting data
      const nCat = 2 + r.int(3), nProd = 3 + r.int(4), nCust = 2 + r.int(2), nOrd = 2 + r.int(3);
      let p = "", c = "", o = "";
      for (let i = 1; i <= nCat; i++) p += `INSERT INTO categories(id,name,parent_id) VALUES (${i},'c${i}',${i > 1 && r.chance(0.5) ? 1 + r.int(i - 1) : "NULL"}); `;
      for (let i = 1; i <= nProd; i++) p += `INSERT INTO products(id,sku,name,category_id,price_cents,stock,active) VALUES (${i},'SKU-${i}','p${i}',${1 + r.int(nCat)},${100 + r.int(5000)},${r.int(30)},${r.chance(0.8) ? 1 : 0}); `;
      for (let i = 1; i <= nCust; i++) c += `INSERT INTO customers(id,name) VALUES ('cust-${String(i).padStart(4, "0")}','n${i}'); `;
      let lineKeys = [];
      for (let i = 1; i <= nOrd; i++) {
        o += `INSERT INTO orders(id,customer_id,status,placed_on) VALUES (${i},'cust-${String(1 + r.int(nCust)).padStart(4, "0")}','${r.pick(STAT)}','2026-11-0${1 + (i % 9)}'); `;
        const nl = r.int(4);
        for (let l = 1; l <= nl; l++) o += `INSERT INTO order_lines(order_id,line_no,product_id,qty,unit_price_cents) VALUES (${i},${l},${1 + r.int(nProd)},${1 + r.int(5)},${100 + r.int(5000)}); `;
        for (const t of ["a", "b", "c"].filter(() => r.chance(0.3))) o += `INSERT INTO order_tags(order_id,tag) VALUES (${i},'${t}'); `;
      }
      const files = await seedFiles(dir, { products: p, customers: c, orders: o });
      const ws = await openWs(files);
      const rows = await readAll(q(ws));
      const { roots, snapshot, lookup } = compose(desk, rows);
      const before = flatten(roots);
      const ops = 1 + r.int(8);
      for (let k = 0; k < ops; k++) {
        const kind = r.int(9);
        const ords = roots.order;
        if (kind === 0 && ords.length) r.pick(ords).status = r.pick(STAT);
        else if (kind === 1 && ords.length) { const o1 = r.pick(ords); const nxt = o1.lines.reduce((m, l) => Math.max(m, l.lineNo), 0) + 1; o1.lines.push(new OrderLine(nxt, 0, null, 1 + r.int(4), 100 + r.int(900))); const pr = r.pick(roots.product); const last = o1.lines[o1.lines.length - 1]; last.productId = pr.id; last.product = pr; }
        else if (kind === 2 && ords.length) { const ls = r.pick(ords).lines; if (ls.length) r.pick(ls).qty = 1 + r.int(9); }
        else if (kind === 3 && ords.length) { const o1 = r.pick(ords); if (o1.lines.length) o1.lines.splice(r.int(o1.lines.length), 1); }
        else if (kind === 4 && ords.length) { const o1 = r.pick(ords); const t = r.pick(["a", "b", "c", "d"]); if (!o1.tags.some((x) => x.name === t)) o1.tags.push(new Tag(t)); }
        else if (kind === 5 && ords.length) { const o1 = r.pick(ords); if (o1.tags.length) o1.tags.splice(r.int(o1.tags.length), 1); }
        else if (kind === 6) { const pr = r.pick(roots.product); pr.priceCents = 100 + r.int(5000); }
        else if (kind === 7) { roots.category.push(new Category(undefined, "new" + k, r.chance(0.5) ? r.pick(roots.category).id : null)); }
        else if (kind === 8 && ords.length && r.chance(0.5)) { const victim = r.pick(ords); victim.lines.length = 0; victim.tags.length = 0; roots.order.splice(roots.order.indexOf(victim), 1); }
        else if (kind === 8) { const no = new Order(undefined, "cust-0001", lookup("customer", { id: "cust-0001" }), "open", "2026-12-02"); no.lines.push(new OrderLine(1, roots.product[0].id, roots.product[0], 1, roots.product[0].priceCents)); roots.order.push(no); }
      }
      const cs = diff(desk, snapshot, roots);
      const counts = countChanges(cs);
      const statements = toSql(order(cs, [desk]));
      const after = flatten(roots);
      const exp = expectedCounts(before, after);
      if (JSON.stringify(counts) !== JSON.stringify(exp)) throw new Error(`counts ${JSON.stringify(counts)} vs rows ${JSON.stringify(exp)}`);
      await runBatches(ws, statements);
      await ws.saveWork("random edits " + seed);
      await ws.mergeBack();
      await ws.destroy();
      const ws2 = await openWs(files);
      const reloaded = flatten(compose(desk, await readAll(q(ws2))).roots);
      await ws2.destroy();
      const d = sameFlat(after, reloaded);
      if (d) throw new Error("reloaded graph differs: " + d);
      const left = checkFile(files.orders).concat(checkFile(files.products), checkFile(files.customers));
      if (left.length) throw new Error("rules: " + left.join("; "));
      if (seed === 1) { const tampered = { ...reloaded, orders: new Map([...reloaded.orders, ["999999", "[]"]]) }; const why = sameFlat(after, tampered); if (!why) throw new Error("control did not fail"); note("control", "seed 1 with one extra order row: " + why); }
      tally.seeds++; tally.edits += ops; tally.inserts += counts.inserts; tally.updates += counts.updates; tally.deletes += counts.deletes;
    } catch (e) {
      throw new Error(`seed ${seed}: ${String(e.message).slice(0, 600)}`);
    }
  }
  note("tally", tally);
  same(tally.seeds, 1000, "all seeds ran");
}, { timeoutMs: 1_500_000 });

// J3: two people, one aggregate. The mapper's merge of change sets and mergeBack must agree: both report the conflict, or both merge.
scenario("J3", "Two people edit one aggregate: mapper merge and mergeBack agree", async (note) => {
  // EXPECT: (1) same edit by both coalesces into one update; (2) different tags and identical status edits merge; (3) the same cell
  // changed differently, or the same new line key with different values, is a ChangeSetConflictError in merge AND a conflicts refusal
  // in mergeBack. The merged result on main equals the graph with both edits.
  const dir = tempDir("j3");
  const files = await seedFiles(dir, SEED1);
  const w1 = await openWs(files), w2 = await openWs(files);
  const rowsA = await readAll(q(w1)), rowsB = await readAll(q(w2));
  await w1.destroy({ discard: true }); await w2.destroy({ discard: true });
  const gA = compose(desk, rowsA), gB = compose(desk, rowsB);
  // (2) non-conflicting, plus identical edits
  gA.roots.order.find((o) => o.id === 4).status = "closed";
  gB.roots.order.find((o) => o.id === 4).status = "closed";
  gB.roots.order.find((o) => o.id === 3).tags.push(new Tag("urgent"));
  const csA = diff(desk, gA.snapshot, gA.roots), csB = diff(desk, gB.snapshot, gB.roots);
  const merged = merge([csA, csB]);
  note("merged counts", countChanges(merged));
  same(countChanges(merged), { inserts: 1, updates: 1, deletes: 0 }, "identical edit coalesces; the tag is one insert");
  const ext = await openWs(files);
  await runBatches(ext, toSql(order(merged, [desk])));
  await ext.saveWork("merged by the mapper"); await ext.mergeBack(); await ext.destroy();
  const expectedAfterMerge = (() => { const g = compose(desk, rowsA); g.roots.order.find((o) => o.id === 4).status = "closed"; g.roots.order.find((o) => o.id === 3).tags.push(new Tag("urgent")); return flatten(g.roots); })();
  const check1 = await openWs(files);
  const onMain = flatten(compose(desk, await readAll(q(check1))).roots);
  await check1.destroy();
  const d1 = sameFlat(expectedAfterMerge, onMain);
  if (d1) throw new Error("mapper merge result on main differs: " + d1);
  // (3) conflicting edits, with the mapper and with mergeBack, from the same starting point
  const start = await openWs(files);
  const rowsS = await readAll(q(start));
  await start.destroy();
  const cA = compose(desk, rowsS), cB = compose(desk, rowsS);
  cA.roots.order.find((o) => o.id === 2).status = "shipped";
  cB.roots.order.find((o) => o.id === 2).status = "cancelled";
  let mapperConflict = null;
  try { merge([diff(desk, cA.snapshot, cA.roots), diff(desk, cB.snapshot, cB.roots)]); } catch (e) { mapperConflict = e.constructor.name; }
  note("mapper merge of the two edits", mapperConflict);
  same(mapperConflict, "ChangeSetConflictError", "mapper: the same cell changed differently is a conflict");
  try { same(mapperConflict, "NoConflict", "control"); } catch (x) { note("control", "expected NoConflict: " + String(x.message).split("\n")[0]); }
  // the same pair through two workspaces on main
  const a = await openWs(files), b = await openWs(files);
  await a.executeInstance("orders", "UPDATE orders SET status = 'shipped' WHERE id = 2");
  await b.executeInstance("orders", "UPDATE orders SET status = 'cancelled' WHERE id = 2");
  await a.saveWork("A"); await b.saveWork("B");
  await a.mergeBack();
  let refusal = null;
  try { await b.mergeBack(); } catch (e) { refusal = (await import("../dist/index.js")).refusalOf(e); }
  note("mergeBack of the second edit", refusal);
  same(refusal, "conflicts", "mergeBack: the same cell changed differently is a conflicts refusal");
  await b.destroy({ discard: true }); await a.destroy();
  if (checkFile(files.orders).length) throw new Error("rules I1/I2 after the conflict");
  // the non-conflicting pair through mergeBack: both merge, both edits are on main
  const c = await openWs(files), d = await openWs(files);
  await c.executeInstance("orders", "UPDATE orders SET status = 'closed' WHERE id = 3");
  await d.executeInstance("orders", "INSERT INTO order_tags(order_id, tag) VALUES (1, 'urgent')");
  await c.saveWork("C"); await d.saveWork("D");
  await c.mergeBack(); await d.mergeBack();
  await c.destroy(); await d.destroy();
  same(raw(files.orders, "SELECT id, status FROM orders WHERE id = 3"), [{ id: 3, status: "closed" }], "non-conflicting: status on main");
  same(raw(files.orders, "SELECT tag FROM order_tags WHERE order_id = 1 ORDER BY tag"), [{ tag: "gift" }, { tag: "urgent" }], "non-conflicting: tag on main");
}, { timeoutMs: 300_000 });

// J4: partial loads. Only the open orders are read; hidden orders and their lines must never change; a new id must not collide.
scenario("J4", "Partial loads: hidden orders are never changed or deleted, new ids avoid them", async (note) => {
  // EXPECT: visible open orders 1 and 3 (ids of 2, 4, 5 hidden, closed). Without `known` a new order would get id 4 (a collision);
  // with `known` it gets 6. Afterwards main holds the hidden rows byte for byte as seeded, the visible edits, order 3 deleted, order 6 new.
  const dir = tempDir("j4");
  const seeds = {
    products: SEED1.products, customers: SEED1.customers,
    orders: "INSERT INTO orders(id,customer_id,status,placed_on) VALUES (1,'cust-0001','open','2026-10-01'),(2,'cust-0002','closed','2026-10-02'),(3,'cust-0003','open','2026-10-03'),(4,'cust-0001','closed','2026-10-04'),(5,'cust-0002','closed','2026-10-05'); INSERT INTO order_lines(order_id,line_no,product_id,qty,unit_price_cents) VALUES (1,1,1,2,1000),(2,1,7,3,1599),(3,1,3,1,4000),(4,1,2,1,800),(5,1,1,1,1000);"
  };
  const files = await seedFiles(dir, seeds);
  const hiddenBefore = raw(files.orders, "SELECT id, status FROM orders WHERE id IN (2,4,5) ORDER BY id");
  const hiddenLines = raw(files.orders, "SELECT order_id, line_no, product_id, qty FROM order_lines WHERE order_id IN (2,4,5) ORDER BY order_id");
  const ws = await openWs(files);
  const allIds = await ws.queryInstance("orders", 'SELECT "id" AS k FROM "orders"');
  const hidden = allIds.map((r) => r.k).filter((k) => ![1, 3].includes(Number(k)));
  const rows = await readAll(q(ws), { visibleOrders: "status = 'open'" });
  const { roots, snapshot, lookup } = compose(desk, rows);
  const knownRows = hidden.map((k) => ({ target: { db: "orders", table: "orders" }, key: { id: k }, row: { id: k } }));
  // without known: what a new id would be
  const dry = compose(desk, rows); const newNo = new Order(undefined, "cust-0002", lookup("customer", { id: "cust-0002" }), "open", "2026-12-03");
  dry.roots.order.push(newNo); diff(desk, dry.snapshot, dry.roots);
  note("id without known", newNo.id);
  roots.order.find((o) => o.id === 1).status = "shipped";
  const o3 = roots.order.find((o) => o.id === 3); o3.lines.length = 0; roots.order.splice(roots.order.indexOf(o3), 1);
  const fresh = new Order(undefined, "cust-0002", lookup("customer", { id: "cust-0002" }), "open", "2026-12-03");
  fresh.lines.push(new OrderLine(1, 7, lookup("product", { id: 7 }), 2, 1599));
  roots.order.push(fresh);
  const cs = diff(desk, snapshot, roots, { known: knownRows });
  note("new id with known", fresh.id);
  same(fresh.id, 6, "new id avoids the hidden rows");
  try { same(fresh.id, 4, "control"); } catch (x) { note("control", "expected id 4 (a collision with hidden order 4): " + String(x.message).split("\n")[0]); }
  await runBatches(ws, toSql(order(cs, [desk])));
  await ws.saveWork("visible edits"); await ws.mergeBack(); await ws.destroy();
  same(raw(files.orders, "SELECT id, status FROM orders WHERE id IN (2,4,5) ORDER BY id"), hiddenBefore, "hidden orders unchanged on main");
  same(raw(files.orders, "SELECT order_id, line_no, product_id, qty FROM order_lines WHERE order_id IN (2,4,5) ORDER BY order_id"), hiddenLines, "hidden lines unchanged on main");
  same(raw(files.orders, "SELECT id, status FROM orders ORDER BY id"), [{ id: 1, status: "shipped" }, { id: 2, status: "closed" }, { id: 4, status: "closed" }, { id: 5, status: "closed" }, { id: 6, status: "open" }], "orders on main");
  same(raw(files.orders, "SELECT order_id, line_no FROM order_lines WHERE order_id IN (3, 6) ORDER BY order_id, line_no"), [{ order_id: 6, line_no: 1 }], "order 3's line gone, order 6's line present");
  if (checkFile(files.orders).length) throw new Error("rules I1/I2");
}, { timeoutMs: 300_000 });
main("j");
