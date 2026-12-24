// Section K (tester T3): data fidelity. Run all: node test-drive/k.mjs   One: node test-drive/k.mjs K1
import fs from "node:fs";
import path from "node:path";
import { L, tempDir, scenario, main, checkFile, same, rng, commitOn, here } from "./lib.mjs";
import { COMMITTER, exact, plainRows, control, expectCode, setupDb, codeOf } from "./f-helpers.mjs";

const VALS = "CREATE TABLE vals (id INTEGER PRIMARY KEY, i INTEGER, r REAL, s TEXT, b BLOB, d TEXT);";
const seeded = rng(20261224);
const bytesOf = (n) => Buffer.from(Array.from({ length: n }, () => seeded.int(256)));
const BIG1 = bytesOf(1 << 20), BIG2 = bytesOf(64 << 10), BIG3 = bytesOf(1024);
const ALL = Buffer.from(Array.from({ length: 256 }, (_, k) => k));
// [id, i, r, s, b, d]: every value written by hand
const ROWS = [
  [1, 0n, 0.1, "héllo", Buffer.alloc(0), "2026-12-24"],
  [2, 9007199254740993n, 1e308, "😀👩🏽‍💻", Buffer.from([0, 255, 128]), null],
  [3, 9223372036854775807n, 5e-324, "e\u0301", BIG1, "2026-02-29"],
  [4, -9223372036854775808n, -2.5, "", ALL, null],
  [5, null, null, null, null, null],
  [6, -9007199254740993n, 0.30000000000000004, "a".repeat(100000), BIG2, "1999-12-31"],
];
const COLS = ["id", "i", "r", "s", "b", "d"];
// id is an INTEGER PRIMARY KEY read with big integers switched on, so it is a bigint too
const vrow = (r) => Object.fromEntries(COLS.map((c, k) => [c, c === "id" ? BigInt(r[k]) : r[k]]));
const EXPECT = ROWS.map(vrow);
// The library's encoding (guide section 5): integers inside the safe range are numbers, others bigint
const libView = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" && v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v])));
const readExact = (target) => exact(target, "SELECT id, i, r, s, b, d FROM vals ORDER BY id");
const sqlFor = (row) => ["INSERT INTO vals (id, i, r, s, b, d) VALUES (?, ?, ?, ?, ?, ?)", row];

// ---------------------------------------------------------------- K1
scenario("K1", "Every type through every path", async (note) => {
  const dir = tempDir("k1");
  const file = await setupDb(dir, "values.db", VALS);
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1insert" });
  await ws.attachInstance("vals", file);
  const sb = ws.sandboxBranchName;

  // Insert: some rows one by one, two in one batch, all values as parameters
  for (const idx of [0, 4, 3, 5]) { const [sql, p] = sqlFor(ROWS[idx]); await ws.executeInstance("vals", sql, p); }
  await ws.executeBatch("vals", [{ sql: sqlFor(ROWS[1])[0], params: sqlFor(ROWS[1])[1] }, { sql: sqlFor(ROWS[2])[0], params: sqlFor(ROWS[2])[1] }]);
  same(readExact(`${file}@${sb}`), EXPECT, "insert + batch: the sandbox holds every value byte for byte (exact read)");
  same(await ws.queryInstance("vals", "SELECT id, i, r, s, b, d FROM vals ORDER BY id"), libView(EXPECT), "the library reads every value byte for byte (guide section 5: bigint only outside the safe range)");

  // Diff, with rows, before saving: change only the integer of row 2
  await ws.executeInstance("vals", "UPDATE vals SET i = ? WHERE id = ?", [9223372036854775807n, 2]);
  // Nothing is committed yet: the default diff lists no tables (the guide does not say what includeUncommitted defaults to)
  note("default_diff_tables_before_save", JSON.stringify((await ws.diff({ includeRows: true })).map((x) => x.tables.map((t) => t.name))));
  const diff = await ws.diff({ includeRows: true, limit: 100, includeUncommitted: true });
  const t = diff[0].tables.find((x) => x.name === "vals");
  // Uncommitted: six added rows (main's table is empty); row 2 has its updated integer; integers as decimal strings
  same([t.rows.length, t.rows.every((x) => x.diff_type === "added" && x.from_id === null)], [6, true], "diff with rows and uncommitted: six added rows");
  const drow = t.rows.find((x) => x.to_id === 2);
  same([drow.to_i, drow.to_s], ["9223372036854775807", "😀👩🏽‍💻"], "row 2 as diffed: updated integer, decimal string (JSON encoding of section 5)");
  control(note, "K1", "diff to_i", drow.to_i, "9223372036854775806");

  // Merge: save and merge back; main equals the sandbox
  await ws.saveWork("k1 insert and update");
  same((await ws.mergeBack()).map((o) => o.status), ["succeeded"], "merge of the first load");
  const afterFirst = EXPECT.map((r) => (r.id === 2n ? { ...r, i: 9223372036854775807n } : r));
  same(readExact(`${file}@main`), afterFirst, "merge: main holds every value byte for byte");

  // Sync: a colleague changes row 1 on main; the sandbox takes it in
  const prev = exact(`${file}@main`, "SELECT commit_hash FROM dolt_log LIMIT 1")[0].commit_hash;
  commitOn(file, "main", "UPDATE vals SET i = 9007199254740993 WHERE id = 1", "colleague: integer above 2^53");
  const afterPeer = afterFirst.map((r) => (r.id === 1n ? { ...r, i: 9007199254740993n } : r));
  await ws.previewSync();
  await ws.syncFromSource();
  same(readExact(`${file}@${sb}`), afterPeer, "sync: the sandbox holds the colleague's value exactly");
  // The sandbox only synced: destroy refuses until the sync commit is merged (remark R-K1), so merge it, then end it
  await ws.mergeBack();
  await ws.destroy();

  // Compare with a revision before the colleague's change
  const before = (await L.compareRevisions(file, prev, "main", { includeRows: true, limit: 50 })).tables[0];
  same([before.rowsModified, before.rowsAdded, before.rowsRemoved], [1, 0, 0], "compare: one modified row");
  same(before.rows.find((x) => x.to_id === 1).to_i, "9007199254740993", "compare: the big integer as a decimal string");
  same(before.rows.find((x) => x.to_id === 1).to_s, "héllo", "compare: the unchanged text of the changed row is there, both sides");

  // Resolve: two sandboxes change row 3 differently; the plan takes the sandbox's whole row
  const w2 = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1resolveA" });
  const w3 = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1resolveB" });
  await w2.attachInstance("vals", file);
  await w3.attachInstance("vals", file);
  await w2.executeInstance("vals", "UPDATE vals SET s = ?, b = ?, i = ? WHERE id = 3", ["sandbox: e\u0301😀", BIG3, 9223372036854775806n]);
  await w3.executeInstance("vals", "UPDATE vals SET s = 'peer' WHERE id = 3");
  await w2.saveWork("k1 resolve A");
  await w2.mergeBack();
  await w2.destroy();
  await w3.saveWork("k1 resolve B");
  const refused = await w3.mergeBack().then(() => null, (e) => e);
  same(refused ? refused.constructor.name : "none", "WorkspaceOperationError", "a row changed differently on both sides is refused");
  // Plan shape of the guide: instance id, then tables, then table name, then rows
  const plan = { vals: { tables: { vals: { rows: [{ pk: { id: 3 }, take: "sandbox" }] } } } };
  same((await w3.mergeBack({ resolutions: plan })).map((o) => o.status), ["succeeded"], "resolve with take sandbox");
  const expectRow3 = { id: 3n, i: 9223372036854775807n, r: 5e-324, s: "peer", b: BIG1, d: "2026-02-29" };
  const final = afterPeer.map((r) => (r.id === 3n ? expectRow3 : r));
  same(readExact(`${file}@main`), final, "resolve: main holds the sandbox's whole row 3, exactly");
  same(await w3.queryInstance("vals", "SELECT count(*) AS n FROM vals"), [{ n: 6 }], "the workspace is still usable after the resolution");
  await w3.destroy();
  same(checkFile(file), [], "I1 and I2 after every path");
});

// ---------------------------------------------------------------- K2
const SHOP = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, tier TEXT NOT NULL CHECK (tier IN ('std', 'gold')));
CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL CHECK (qty > 0), price_cents INTEGER NOT NULL, total_cents INTEGER GENERATED ALWAYS AS (qty * price_cents) STORED,
  status TEXT NOT NULL DEFAULT 'open');
CREATE INDEX ix_open ON orders (customer_id) WHERE status = 'open';
CREATE INDEX ix_qty_price ON orders (qty * price_cents);
CREATE VIEW gold_orders AS SELECT o.id AS id, c.email AS email, o.total_cents AS total_cents FROM orders o JOIN customers c ON c.id = o.customer_id WHERE c.tier = 'gold';
CREATE TABLE audit (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, note TEXT NOT NULL);
CREATE TRIGGER trg_orders_audit AFTER INSERT ON orders BEGIN INSERT INTO audit (order_id, note) VALUES (NEW.id, 'created'); END;
CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT) STRICT;
`;
const ORDER_COLS = "SELECT id, customer_id, qty, price_cents, total_cents, status FROM orders ORDER BY id";
const CUST_COLS = "SELECT id, email, tier FROM customers ORDER BY id";
const orderRow = (id, cust, qty, price, status = "open") => ({ id, customer_id: cust, qty, price_cents: price, total_cents: qty * price, status });
const snapshot = (file) => ({
  customers: plainRows(exact(`${file}@main`, CUST_COLS)),
  orders: plainRows(exact(`${file}@main`, ORDER_COLS)),
  audit: plainRows(exact(`${file}@main`, "SELECT id, order_id, note FROM audit ORDER BY id")),
  tickets: plainRows(exact(`${file}@main`, "SELECT id, body FROM tickets ORDER BY id")),
});

scenario("K2", "Rich schemas", async (note) => {
  // Checks that record their failure and go on; the scenario fails at the end if any failed
  const fails = [];
  const soft = (label, fn) => { try { fn(); } catch (e) { fails.push(`${label}: ${String(e.message).split("\n").slice(0, 2).join(" / ")}`); } };
  const dir = tempDir("k2");
  const file = await setupDb(dir, "shop.db", "CREATE TABLE placeholder (x INTEGER);");
  // Build the real schema on main (one statement batch, committed by a colleague's tool)
  commitOn(file, "main", SHOP, "rich schema");
  commitOn(file, "main", "INSERT INTO customers (id, email, tier) VALUES (1, 'a@x.invalid', 'gold'), (2, 'b@x.invalid', 'std'); INSERT INTO orders (id, customer_id, qty, price_cents) VALUES (1, 1, 2, 500), (2, 2, 1, 100);", "seed");
  const seeded = {
    customers: [{ id: 1, email: "a@x.invalid", tier: "gold" }, { id: 2, email: "b@x.invalid", tier: "std" }],
    orders: [orderRow(1, 1, 2, 500), orderRow(2, 2, 1, 100)],
    audit: [{ id: 1, order_id: 1, note: "created" }, { id: 2, order_id: 2, note: "created" }],
    tickets: [],
  };
  same(snapshot(file), { ...seeded, tickets: [] }, "seed: generated column, trigger and tables as written by hand");

  // A and B are attached before A merges. A adds a customer and an order (the trigger writes an audit row).
  // B adds a customer whose email differs from A's only by case: UNIQUE ... COLLATE NOCASE must refuse it.
  const a = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k2a" });
  const b = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k2b" });
  await a.attachInstance("shop", file);
  await b.attachInstance("shop", file);
  await a.executeInstance("shop", "INSERT INTO customers (id, email, tier) VALUES (3, 'c@x.invalid', 'std')");
  await a.executeInstance("shop", "INSERT INTO orders (customer_id, qty, price_cents) VALUES (3, 3, 200)");
  await b.executeInstance("shop", "INSERT INTO customers (id, email, tier) VALUES (4, 'C@X.INVALID', 'std')");
  await a.saveWork("A: customer 3 and order 3");
  same((await a.mergeBack()).map((o) => o.status), ["succeeded"], "A merges: the trigger's audit row comes with it");
  await a.destroy();
  const afterA = snapshot(file);
  same(afterA.orders.map((o) => [o.id, o.total_cents, o.status]), [[1, 1000, "open"], [2, 100, "open"], [3, 600, "open"]], "orders after A: generated total and default status");
  same(afterA.audit.map((x) => x.order_id), [1, 2, 3], "audit row for order 3 written by the trigger in A's sandbox");
  same(plainRows(exact(`${file}@main`, "SELECT count(*) AS n FROM orders INDEXED BY ix_open WHERE status = 'open'")), [{ n: 3 }], "partial index agrees with the data");
  same(plainRows(exact(`${file}@main`, "SELECT count(*) AS n FROM orders INDEXED BY ix_qty_price WHERE qty * price_cents > 0")), [{ n: 3 }], "expression index agrees with the data");

  await b.saveWork("B: customer 4 with a case variant of A's email");
  const pv = await b.previewMerge({ includeRows: true, rowLimit: 10 });
  same([pv.clean, pv.instances[0].dataConflicts.length, pv.instances[0].constraintViolations.map((c) => c.table)], [false, 0, ["customers"]],
    "preview: a NOCASE unique clash is a constraint violation, not a data conflict");
  same(pv.instances[0].constraintViolations[0].rows.map((r) => r.email).sort(), ["C@X.INVALID", "c@x.invalid"], "preview names both clashing rows");
  const refusal = await b.mergeBack().then(() => null, (e) => e);
  same(refusal && L.refusalOf ? L.refusalOf(refusal) : "none", "constraints", "mergeBack refused with the classification 'constraints'");
  same(snapshot(file), afterA, "refused merge changed nothing on main (I4)");
  await b.executeInstance("shop", "UPDATE customers SET email = 'd@x.invalid' WHERE id = 4");
  await b.saveWork("B: fixed email");
  same((await b.mergeBack()).map((o) => o.status), ["succeeded"], "B merges after the fix");
  await b.destroy();
  same(plainRows(exact(`${file}@main`, CUST_COLS)).map((c) => c.email), ["a@x.invalid", "b@x.invalid", "c@x.invalid", "d@x.invalid"], "customers on main: four, the NOCASE rule kept");

  // AUTOINCREMENT: two sandboxes insert into one table; both get id 1 (the counter is per sandbox)
  const g = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k2g" });
  const h = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k2h" });
  await g.attachInstance("shop", file);
  await h.attachInstance("shop", file);
  await g.executeInstance("shop", "INSERT INTO tickets (body) VALUES ('from G')");
  await h.executeInstance("shop", "INSERT INTO tickets (body) VALUES ('from H')");
  await g.saveWork("G ticket");
  await h.saveWork("H ticket");
  await g.mergeBack();
  await g.destroy();
  // Expected by hand: H's sandbox started from main (counter 0), so H's row is id 1 too: both added, a conflict.
  const hp = await h.previewMerge({ includeRows: true, rowLimit: 10 });
  const tRow = hp.instances[0].dataConflicts.find((c) => c.table === "tickets")?.rows?.[0];
  soft("same autoincrement id: both added, a data conflict", () => same([hp.clean, tRow?.our_body, tRow?.their_body, tRow?.our_diff_type, tRow?.their_diff_type], [false, "from G", "from H", "added", "added"], "same autoincrement id: both added, a data conflict"));
  note("tickets_preview_clean", hp.clean);
  note("tickets_H_ids_on_sandbox", JSON.stringify(plainRows(exact(`${file}@${h.sandboxBranchName}`, "SELECT id, body FROM tickets ORDER BY id"))));
  if (!hp.clean) {
    const kinds = (await L.readConflicts(h, hp)).map((c) => [c.table, c.kind, c.key.id]);
    soft("readConflicts: both-added on id 1", () => same(kinds, [["tickets", "both-added", 1]], "readConflicts: both-added on id 1"));
    const plan = { shop: { tables: { tickets: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } };
    same((await h.mergeBack({ resolutions: plan })).map((o) => o.status), ["succeeded"], "resolve the clash by the sandbox's row");
  } else {
    same((await h.mergeBack()).map((o) => o.status), ["succeeded"], "clean merge of H (see the failed check above)");
  }
  await h.destroy();
  soft("tickets on main: H's row exactly", () => same(plainRows(exact(`${file}@main`, "SELECT id, body FROM tickets ORDER BY id")), [{ id: 1, body: "from H" }], "tickets on main: H's row exactly"));

  // One workspace: a foreign-key cascade, a check, a strict table, a status change; all merged together
  const f = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k2f" });
  await f.attachInstance("shop", file);
  await f.executeInstance("shop", "PRAGMA foreign_keys = ON");
  await f.executeInstance("shop", "DELETE FROM customers WHERE id = 2");
  const checkErr = await f.executeInstance("shop", "INSERT INTO orders (customer_id, qty, price_cents) VALUES (1, 0, 5)").then(() => null, (e) => e);
  same(!!checkErr && checkErr.constructor.name !== "LibraryError" && /CHECK/.test(String(checkErr.message)), true, "CHECK refuses qty 0 with a native error");
  const strictErr = await f.executeInstance("shop", "INSERT INTO tags (id, name) VALUES ('x', 'a')").then(() => null, (e) => e);
  same([!!strictErr, strictErr?.instanceId, strictErr?.retryable], [true, "shop", false], "STRICT refuses TEXT in an INTEGER column: native error with instanceId and retryable");
  await f.executeInstance("shop", "INSERT INTO tags (id, name) VALUES (1, 'ok')");
  await f.executeInstance("shop", "UPDATE orders SET status = 'shipped' WHERE id = 1");
  await f.saveWork("F: cascade, status, tag");
  same((await f.mergeBack()).map((o) => o.status), ["succeeded"], "F merges");
  await f.destroy();

  const end = snapshot(file);
  same(end.customers.map((c) => c.id), [1, 3, 4], "cascade: customer 2 is gone");
  same(end.orders.map((o) => [o.id, o.customer_id, o.total_cents, o.status]), [[1, 1, 1000, "shipped"], [3, 3, 600, "open"]], "cascade: order 2 is gone with its customer; status changed");
  same(plainRows(exact(`${file}@main`, "SELECT count(*) AS n FROM orders INDEXED BY ix_open WHERE status = 'open'")), [{ n: 1 }], "partial index after the status change: only order 3");
  same(plainRows(exact(`${file}@main`, "SELECT id, email, total_cents FROM gold_orders")), [{ id: 1, email: "a@x.invalid", total_cents: 1000 }], "view: gold orders from the join");
  same(end.audit.map((x) => x.order_id), [1, 2, 3], "audit rows are not cascaded (no foreign key on audit)");
  same(plainRows(exact(`${file}@main`, "SELECT id, name FROM tags")), [{ id: 1, name: "ok" }], "strict table holds its valid row only");
  same(exact(`${file}@main`, "PRAGMA integrity_check")[0].integrity_check, "ok", "I1: integrity_check ok on main");
  same(exact(`${file}@main`, "PRAGMA foreign_key_check"), [], "I1: foreign_key_check empty on main");
  same(orderRow(1, 1, 2, 500).total_cents, 1000, "sanity of the hand-written total");
  control(note, "K2", "partial index count", 1, 2);
  soft("I1 and I2 at the end", () => same(checkFile(file), [], "I1 and I2 at the end"));
  note("failed_checks", fails.length);
  if (fails.length) throw new Error("CHECK FAILED: " + fails.join(" ; "));
});

// ---------------------------------------------------------------- K3
const K3_SCHEMA = `
CREATE TABLE stat (id INTEGER PRIMARY KEY, v TEXT, n INTEGER);
CREATE TABLE summary (id INTEGER PRIMARY KEY, v TEXT, n INTEGER);
CREATE TABLE "order" (id INTEGER PRIMARY KEY, v TEXT, n INTEGER);
CREATE TABLE "my table" (id INTEGER PRIMARY KEY, v TEXT, n INTEGER);
CREATE TABLE "it""s" (id INTEGER PRIMARY KEY, v TEXT, n INTEGER);
`;
const K3_MAIN = {
  stat: [[1, "a1", 1], [2, "a2", 2], [3, "a3", 3]],
  summary: [[1, "b1", 1], [2, "b2", 2], [3, "b3", 3]],
  order: [[1, "c1", 1], [2, "c2", 2], [3, "c3", 3]],
  "my table": [[1, "m1", 1], [2, "m2", 2]],
};
const ins = (table, rows) => `INSERT INTO ${table} (id, v, n) VALUES ${rows.map((r) => `(${r[0]}, '${r[1]}', ${r[2]})`).join(", ")};`;
const k3Main = (file, table) => plainRows(exact(`${file}@main`, `SELECT id, v, n FROM "${table}" ORDER BY id`));
const k3Rows = (rows) => rows.map((r) => ({ id: r[0], v: r[1], n: r[2] }));
/** Diff rows reduced to what the test checks, sorted by id. */
const proj = (rows) => rows.map((r) => ({ type: r.diff_type, id: r.to_id ?? r.from_id, from_v: r.from_v ?? null, to_v: r.to_v ?? null })).sort((x, y) => x.id - y.id);

scenario("K3", "Awkward table names", async (note) => {
  const fails = [];
  const soft = (label, fn) => { try { fn(); } catch (e) { fails.push(`${label}: ${String(e.message).split("\n").slice(0, 2).join(" / ")}`); } };
  const dir = tempDir("k3");
  const file = await setupDb(dir, "names.db", K3_SCHEMA);
  commitOn(file, "main", Object.entries(K3_MAIN).map(([t, rows]) => ins(`"${t}"`, rows)).join("\n") + "\n", "seed");
  const mainBefore = Object.fromEntries(Object.keys(K3_MAIN).map((t) => [t, k3Main(file, t)]));
  same(mainBefore.stat, k3Rows(K3_MAIN.stat), "seed: stat as written by hand");

  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k3names" });
  await ws.attachInstance("k3", file);
  const sb = ws.sandboxBranchName;
  await ws.executeInstance("k3", "INSERT INTO stat (id, v, n) VALUES (4, 'a4', 4)");
  await ws.executeInstance("k3", "UPDATE stat SET v = 'a2x', n = 22 WHERE id = 2");
  await ws.executeInstance("k3", "DELETE FROM stat WHERE id = 3");
  await ws.executeInstance("k3", "UPDATE summary SET v = 'b1x' WHERE id = 1");
  await ws.executeInstance("k3", "INSERT INTO summary (id, v, n) VALUES (4, 'b4', 4)");
  await ws.executeInstance("k3", `UPDATE "order" SET v = 'c1x' WHERE id = 1`);
  await ws.executeInstance("k3", `INSERT INTO "it""s" (id, v, n) VALUES (9, 'q', 9)`);

  // Expected diff by hand: stat (modified 2, removed 3, added 4), summary (modified 1, added 4), order (modified 1), it"s (added 9); "my table" unchanged
  const EXPECT_DIFF = {
    stat: [{ type: "modified", id: 2, from_v: "a2", to_v: "a2x" }, { type: "removed", id: 3, from_v: "a3", to_v: null }, { type: "added", id: 4, from_v: null, to_v: "a4" }],
    summary: [{ type: "modified", id: 1, from_v: "b1", to_v: "b1x" }, { type: "added", id: 4, from_v: null, to_v: "b4" }],
    order: [{ type: "modified", id: 1, from_v: "c1", to_v: "c1x" }],
    'it"s': [{ type: "added", id: 9, from_v: null, to_v: "q" }],
  };
  const NO_ROWS = new Set(["stat", "summary"]);
  const diff = await ws.diff({ includeRows: true, limit: 100, includeUncommitted: true });
  const dt = diff[0].tables;
  soft("diff: the changed tables, exactly", () => same(dt.map((t) => t.name).sort(), Object.keys(EXPECT_DIFF).sort(), "diff: the changed tables, exactly"));
  for (const [name, expect] of Object.entries(EXPECT_DIFF)) {
    const t = dt.find((x) => x.name === name);
    // documented since the fix of k-4 and k-5: the driver cannot give rows for tables named stat or summary, and the result says so
    if (NO_ROWS.has(name)) soft(`diff rows of ${name}: unavailable`, () => same([t?.rowsUnavailable, t?.rows === undefined], [true, true], name));
    else soft(`diff rows of ${name}`, () => same(proj(t?.rows ?? []), expect, `diff rows of ${name}`));
  }
  const stT = dt.find((x) => x.name === "stat");
  soft("diff: stat counts of stat", () => same([stT?.stat?.rows_added, stT?.stat?.rows_deleted, stT?.stat?.rows_modified], [1, 1, 1], "diff: stat counts of stat"));
  control(note, "K3", "diff rows of order (type of id 1)", proj(dt.find((x) => x.name === "order").rows)[0].type, "added");
  note("diff_stat_block_keys", JSON.stringify(Object.keys(stT?.stat ?? {})));

  // Save, then compare two commits; stat and summary: counts only (rowsUnavailable)
  await ws.saveWork("k3 changes");
  const cmp = await L.compareRevisions(file, "main", sb, { includeRows: true, limit: 50 });
  const byName = Object.fromEntries(cmp.tables.map((t) => [t.name, t]));
  soft("compare: the changed tables", () => same(Object.keys(byName).sort(), Object.keys(EXPECT_DIFF).sort(), "compare: the changed tables"));
  soft("compare: stat counts, rows unavailable", () => same([byName.stat?.rowsAdded, byName.stat?.rowsRemoved, byName.stat?.rowsModified, byName.stat?.rowsUnavailable ?? false, byName.stat?.rows === undefined], [1, 1, 1, true, true], "compare: stat counts, rows unavailable"));
  soft("compare: summary counts, rows unavailable", () => same([byName.summary?.rowsAdded, byName.summary?.rowsRemoved, byName.summary?.rowsModified, byName.summary?.rowsUnavailable ?? false], [1, 0, 1, true], "compare: summary counts, rows unavailable"));
  soft("compare: order rows", () => same((byName.order?.rows ?? []).map((r) => [r.from_v, r.to_v]), [["c1", "c1x"]], "compare: order rows"));
  soft("compare: it\"s rows", () => same((byName['it"s']?.rows ?? []).map((r) => [r.from_id, r.to_id, r.to_v]), [[null, 9, "q"]], "compare: it\"s rows"));
  const dAfter = await ws.diff({ includeRows: true, limit: 100 });
  soft("diff after save still lists the same changes", () => same(dAfter[0].tables.map((t) => t.name).sort(), Object.keys(EXPECT_DIFF).sort(), "diff after save"));
  // The committed path (after saveWork) must list the same row changes, not another result
  for (const [name, expect] of Object.entries(EXPECT_DIFF)) {
    const t = dAfter[0].tables.find((x) => x.name === name);
    if (NO_ROWS.has(name)) soft(`diff rows after save: ${name}: unavailable`, () => same([t?.rowsUnavailable, t?.rows === undefined], [true, true], name));
    else soft(`diff rows after save, committed path: ${name}`, () => same(proj(t?.rows ?? []), expect, `diff rows after save, committed path: ${name}`));
  }

  // A colleague changes stat row 2 and summary row 1 on main, where the sandbox changed them too
  commitOn(file, "main", "UPDATE stat SET v = 'a2peer' WHERE id = 2; UPDATE summary SET v = 'b1peer' WHERE id = 1;", "colleague");
  const pv = await ws.previewMerge({ includeRows: true, rowLimit: 20 });
  const inst = pv.instances[0];
  soft("preview: clean is false", () => same(pv.clean, false, "preview: clean is false"));
  soft("preview: conflicts in stat and summary only", () => same(inst.dataConflicts.map((c) => [c.table, c.count]), [["stat", 1], ["summary", 1]], "preview: conflicts in stat and summary only"));
  const rs = inst.dataConflicts.find((c) => c.table === "stat")?.rows?.[0];
  soft("preview rows of stat: merge orientation (our = source, their = sandbox)", () => same([rs?.id ?? rs?.base_id, rs?.our_v, rs?.their_v, rs?.base_v], [2, "a2peer", "a2x", "a2"], "preview rows of stat"));
  const rsum = inst.dataConflicts.find((c) => c.table === "summary")?.rows?.[0];
  soft("preview rows of summary", () => same([rsum?.base_id, rsum?.our_v, rsum?.their_v], [1, "b1peer", "b1x"], "preview rows of summary"));
  const conflicts = await L.readConflicts(ws, pv);
  soft("readConflicts: two both-modified rows", () => same(conflicts.map((c) => [c.table, c.key.id, c.kind, c.sandbox.v, c.source.v]), [["stat", 2, "both-modified", "a2x", "a2peer"], ["summary", 1, "both-modified", "b1x", "b1peer"]], "readConflicts: two both-modified rows"));
  const refusal = await ws.mergeBack().then(() => null, (e) => e);
  soft("mergeBack refused: classification conflicts", () => same(refusal ? L.refusalOf(refusal) : "none", "conflicts", "mergeBack refused: classification conflicts"));
  soft("refused merge changed no table on main", () => same(Object.fromEntries(Object.keys(K3_MAIN).map((t) => [t, k3Main(file, t)])),
    { stat: k3Rows([[1, "a1", 1], [2, "a2peer", 2], [3, "a3", 3]]), summary: k3Rows([[1, "b1peer", 1], [2, "b2", 2], [3, "b3", 3]]), order: k3Rows(K3_MAIN.order), "my table": k3Rows(K3_MAIN["my table"]) }, "refused merge changed no table on main"));

  // Resolve per row: stat takes the sandbox, summary takes the source
  const plan = { k3: { tables: { stat: { rows: [{ pk: { id: 2 }, take: "sandbox" }] }, summary: { rows: [{ pk: { id: 1 }, take: "source" }] } } } };
  const outcomes = await ws.mergeBack({ resolutions: plan });
  soft("resolved merge succeeds", () => same(outcomes.map((o) => o.status), ["succeeded"], "resolved merge succeeds"));
  soft("main after the resolution: stat", () => same(k3Main(file, "stat"), k3Rows([[1, "a1", 1], [2, "a2x", 22], [4, "a4", 4]]), "main after the resolution: stat"));
  soft("main after the resolution: summary", () => same(k3Main(file, "summary"), k3Rows([[1, "b1peer", 1], [2, "b2", 2], [3, "b3", 3], [4, "b4", 4]]), "main after the resolution: summary"));
  soft("main after the resolution: order, my table, it\"s", () => same([k3Main(file, "order"), k3Main(file, "my table"), plainRows(exact(`${file}@main`, `SELECT id, v, n FROM "it""s" ORDER BY id`))],
    [k3Rows([[1, "c1x", 1], [2, "c2", 2], [3, "c3", 3]]), k3Rows(K3_MAIN["my table"]), k3Rows([[9, "q", 9]])], "main after the resolution: order, my table, it\"s"));
  await ws.destroy();

  // Naming rules: a case variant of an existing table is the same name; the library passes the error on
  const w2 = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k3case" });
  await w2.attachInstance("k3", file);
  const caseErr = await w2.executeInstance("k3", "CREATE TABLE Stat (id INTEGER PRIMARY KEY)").then(() => null, (e) => e);
  soft("CREATE TABLE Stat is refused (same name in any case)", () => same([!!caseErr, /already exists/i.test(String(caseErr?.message))], [true, true], "CREATE TABLE Stat is refused"));
  const dolt = await w2.executeInstance("k3", "CREATE TABLE dolt_x (id INTEGER PRIMARY KEY)").then(() => "created", (e) => `refused: ${e.code ?? e.message}`);
  note("dolt_x_outcome", dolt);
  await w2.destroy({ discard: true });
  soft("main still has its five tables", () => same(plainRows(exact(`${file}@main`, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name).filter((n) => !n.startsWith("dolt_")), ["it\"s", "my table", "order", "stat", "summary"].sort(), "main still has its five tables"));
  soft("I1 and I2", () => same(checkFile(file), [], "I1 and I2"));
  note("failed_checks", fails.length);
  if (fails.length) throw new Error("CHECK FAILED: " + fails.join(" ; "));
});

// ---------------------------------------------------------------- K4
const K4_SCHEMA = "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER);";
const K4_SEED = "INSERT INTO items (id, name, qty) VALUES (1, 'apple', 3), (2, 'pear', 5), (3, 'plum', 7);";
const cols = (file, table) => plainRows(exact(`${file}@main`, `SELECT name, pk FROM pragma_table_info('${table}') ORDER BY cid`));
const tablesOn = (file) => plainRows(exact(`${file}@main`, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name);
const rowsOn = (file, table, sel) => plainRows(exact(`${file}@main`, `SELECT ${sel} FROM "${table}" ORDER BY id`));

scenario("K4", "Schema changes in a sandbox", async (note) => {
  const fails = [];
  const soft = (label, fn) => { try { fn(); } catch (e) { fails.push(`${label}: ${String(e.message).split("\n").slice(0, 2).join(" / ")}`); } };
  const dir = tempDir("k4");
  const file = await setupDb(dir, "stock.db", K4_SCHEMA);
  commitOn(file, "main", K4_SEED, "seed");
  const mk = (name) => new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: name });

  // A: add a column in its sandbox; a colleague changes qty of row 2 on main meanwhile. Compatible: must merge.
  const a = mk("ws-k4a");
  await a.attachInstance("stock", file);
  commitOn(file, "main", "UPDATE items SET qty = qty + 10 WHERE id = 2", "colleague: qty of pear");
  await a.executeInstance("stock", "ALTER TABLE items ADD COLUMN note TEXT");
  await a.executeInstance("stock", "UPDATE items SET note = 'fresh' WHERE id = 1");
  await a.saveWork("A: note column");
  same((await a.mergeBack()).map((o) => o.status), ["succeeded"], "A: adding a column merges with the colleague's row change");
  await a.destroy();
  // Expected by hand after A
  const afterA = [{ id: 1, name: "apple", qty: 3, note: "fresh" }, { id: 2, name: "pear", qty: 15, note: null }, { id: 3, name: "plum", qty: 7, note: null }];
  same(rowsOn(file, "items", "id, name, qty, note"), afterA, "A: items on main by hand");
  same(cols(file, "items").map((c) => c.name), ["id", "name", "qty", "note"], "A: columns on main");
  control(note, "K4", "qty of pear after A", afterA[1].qty, 5);

  // B: rename qty in its sandbox; a colleague changes the same column on main. Either refusal (nothing changes) or a clean merge with the hand-written result.
  const b = mk("ws-k4b");
  await b.attachInstance("stock", file);
  commitOn(file, "main", "UPDATE items SET qty = 8 WHERE id = 3", "colleague: qty of plum");
  await b.executeInstance("stock", "ALTER TABLE items RENAME COLUMN qty TO quantity");
  await b.saveWork("B: rename qty");
  const beforeB = { cols: cols(file, "items"), rows: rowsOn(file, "items", "id, name, qty, note") };
  const bErr = await b.mergeBack().then(() => null, (e) => e);
  let qc;
  if (bErr) {
    const cls = L.refusalOf(bErr);
    note("B_outcome", `refused: ${cls}`);
    soft("B: refusal is schema or conflicts", () => same(["schema", "conflicts"].includes(cls), true, "B: refusal is schema or conflicts"));
    soft("B: refused merge changed nothing on main", () => same({ cols: cols(file, "items"), rows: rowsOn(file, "items", "id, name, qty, note") }, beforeB, "B: refused merge changed nothing on main"));
    qc = "qty";
    await b.destroy({ discard: true });
  } else {
    note("B_outcome", "merged");
    qc = "quantity";
    await b.destroy();
  }
  // Expected by hand for each outcome: the colleague's qty of plum (8) must be there
  const afterB = qc === "qty" ? [...afterA.slice(0, 2), { ...afterA[2], qty: 8 }] : [...afterA.slice(0, 2), { ...afterA[2], qty: 8 }].map(({ qty, ...r }) => ({ ...r, quantity: qty }));
  if (qc === "qty") soft("B: rows after the colleague's change", () => same(rowsOn(file, "items", "id, name, qty, note"), afterB, "B: rows after the colleague's change"));
  else soft("B: rows after the clean rename merge", () => same(rowsOn(file, "items", "id, name, quantity, note"), afterB.map((r) => ({ id: r.id, name: r.name, quantity: r.quantity, note: r.note })), "B: rows after the clean rename merge"));

  // C: rebuild the table with a new primary key (id, name); nobody else changes it meanwhile. Must merge.
  const c = mk("ws-k4c");
  await c.attachInstance("stock", file);
  await c.executeBatch("stock", [
    { sql: `CREATE TABLE items_new (id INTEGER NOT NULL, name TEXT NOT NULL, ${qc} INTEGER, note TEXT, PRIMARY KEY (id, name))` },
    { sql: `INSERT INTO items_new (id, name, ${qc}, note) SELECT id, name, ${qc}, note FROM items` },
    { sql: "DROP TABLE items" },
    { sql: "ALTER TABLE items_new RENAME TO items" }
  ]);
  await c.saveWork("C: rebuild with primary key (id, name)");
  const beforeC = { cols: cols(file, "items"), rows: rowsOn(file, "items", `id, name, ${qc}, note`) };
  const cErr = await c.mergeBack().then(() => null, (e) => e);
  if (cErr) {
    // The guide's README (force cannot fix "a changed primary key") makes this a refusal; the scenario accepts a refusal that changes nothing
    const cls = L.refusalOf(cErr);
    note("C_outcome", `refused: ${cls}: ${String(cErr.message).slice(0, 140)}`);
    soft("C: refusal is schema or conflicts", () => same(["schema", "conflicts"].includes(cls), true, "C: refusal is schema or conflicts"));
    soft("C: refused merge changed nothing on main", () => same({ cols: cols(file, "items"), rows: rowsOn(file, "items", `id, name, ${qc}, note`) }, beforeC, "C: refused merge changed nothing on main"));
    await c.destroy({ discard: true });
  } else {
    note("C_outcome", "merged");
    await c.destroy();
    soft("C: primary key on main is (id, name)", () => same(cols(file, "items").map((x) => [x.name, x.pk]), [["id", 1], ["name", 2], [qc, 0], ["note", 0]], "C: primary key on main is (id, name)"));
    soft("C: rows on main unchanged by the rebuild", () => same(rowsOn(file, "items", `id, name, ${qc}, note`), qc === "qty" ? afterB : afterB.map((r) => ({ id: r.id, name: r.name, quantity: r.quantity, note: r.note })), "C: rows on main unchanged by the rebuild"));
  }

  // D: rename the table in its sandbox; a colleague changes row 1 of items on main. Either refusal (nothing changes) or the hand-written result.
  const d = mk("ws-k4d");
  await d.attachInstance("stock", file);
  await d.executeInstance("stock", "ALTER TABLE items RENAME TO inventory");
  await d.saveWork("D: rename table");
  commitOn(file, "main", `UPDATE items SET ${qc} = ${qc} + 1 WHERE id = 1`, "colleague: apple");
  const beforeD = { tables: tablesOn(file), cols: cols(file, "items"), rows: rowsOn(file, "items", `id, name, ${qc}, note`) };
  const dErr = await d.mergeBack().then(() => null, (e) => e);
  if (dErr) {
    const cls = L.refusalOf(dErr);
    note("D_outcome", `refused: ${cls}`);
    soft("D: refusal is schema or conflicts", () => same(["schema", "conflicts"].includes(cls), true, "D: refusal is schema or conflicts"));
    soft("D: refused merge changed no table", () => same({ tables: tablesOn(file), cols: cols(file, "items"), rows: rowsOn(file, "items", `id, name, ${qc}, note`) }, beforeD, "D: refused merge changed no table"));
    await d.destroy({ discard: true });
  } else {
    note("D_outcome", "merged");
    await d.destroy();
    soft("D: items is gone, inventory holds the rows", () => same(tablesOn(file).filter((t) => !t.startsWith("dolt_")), ["inventory"], "D: items is gone, inventory holds the rows"));
    const expectD = afterB.map((r) => ({ ...r, [qc]: r.id === 1 ? (qc === "qty" ? 4 : 4) : (r[qc] ?? r.qty ?? r.quantity) })).map((r) => (r.id === 1 ? { ...r, [qc]: 4 } : r));
    soft("D: inventory rows by hand", () => same(rowsOn(file, "inventory", `id, name, ${qc}, note`), expectD.map((r) => ({ id: r.id, name: r.name, [qc]: r[qc], note: r.note })), "D: inventory rows by hand"));
  }
  soft("I1 and I2", () => same(checkFile(file), [], "I1 and I2"));
  note("failed_checks", fails.length);
  if (fails.length) throw new Error("CHECK FAILED: " + fails.join(" ; "));
});

await main("k");
