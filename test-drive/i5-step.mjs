// Helper of I5 (tester T4): one step per process, with the old build (commit 0dc69be) or the current build.
// Usage: node i5-step.mjs <old|new> <step> <dir>. Prints one JSON line on stdout.
import path from "node:path";
const [lib, step, dir] = process.argv.slice(2);
const L = await import(lib === "old" ? "./.work/old/dist/index.js" : "../dist/index.js");
const { Workspace, createDatabase, DoltLiteInstance, doltliteAdapter, setFaultHook } = L;
const C = { name: `step ${lib}`, email: "step@example.invalid" };
const products = path.join(dir, "products.db"), orders = path.join(dir, "orders.db");
const out = {};
const q = async (ws, inst, sql, params = []) => ws.queryInstance(inst, sql, params);
const errOf = (e) => ({ name: e?.constructor?.name, code: e?.code ?? null, partial: e?.partial ?? null, outcomes: e?.outcomes?.map((o) => [o.instanceId, o.status]) ?? null, message: String(e?.message ?? e).slice(0, 160) });
try {
  if (step === "old-seed") {
    await createDatabase(products, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL);", committer: C });
    await createDatabase(orders, { schema: "CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT NOT NULL);", committer: C });
    const seed = new Workspace({ defaultSourceBranch: "main", committer: C });
    await seed.attachInstance("products", products); await seed.attachInstance("orders", orders);
    await seed.executeInstance("products", "INSERT INTO products VALUES (1,'hammer',1000),(2,'saw',1200),(3,'drill',4000)");
    await seed.saveWork("seed"); await seed.mergeBack(); await seed.destroy();
    // sandbox A: a saved price change, a saved order, and an unsaved order; then the process stops (close keeps it)
    const a = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-old00001" });
    await a.attachInstance("products", products); await a.attachInstance("orders", orders);
    await a.executeInstance("products", "UPDATE products SET price_cents = 111 WHERE id = 1");
    await a.executeInstance("orders", "INSERT INTO orders VALUES (1, 'open')"); await a.saveWork("A saved");
    await a.executeInstance("orders", "INSERT INTO orders VALUES (2, 'open')");
    await a.close();
    // sandbox B: a merge that fails in the orders file after products was committed (a real partial merge)
    const b = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-old00002" });
    await b.attachInstance("products", products); await b.attachInstance("orders", orders);
    await b.executeInstance("products", "INSERT INTO products VALUES (9,'level',1599)");
    await b.executeInstance("orders", "INSERT INTO orders VALUES (9, 'open')"); await b.saveWork("B saved");
    setFaultHook(b, (point) => { if (point === "beforeCommit:orders") throw new Error("injected crash"); });
    out.partialError = errOf(await b.mergeBack().then(() => null, (e) => e));
    setFaultHook(b, undefined);
    await b.close();
  } else if (step === "new-resume-1") {
    const f = new DoltLiteInstance(products, doltliteAdapter, { branch: "main" });
    out.mainBefore = await f.query("SELECT id, price_cents FROM products WHERE id = 1"); await f.close();
    const ws = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-old00001" });
    await ws.attachInstance("products", products, { resume: true }); await ws.attachInstance("orders", orders, { resume: true });
    out.tagsAfterResume = await q(ws, "products", "SELECT tag_name FROM dolt_tags WHERE tag_name LIKE 'doltlite-workspace/source/%'");
    out.resumedPrice = await q(ws, "products", "SELECT price_cents FROM products WHERE id = 1");
    out.resumedOrders = await q(ws, "orders", "SELECT id FROM orders ORDER BY id");
    await ws.saveWork("resumed by the current version");
    out.deleteAfterResume = await L.deleteBranch(products, "tmp1").then(() => "deleted", (e) => errOf(e));
    out.merge = (await ws.mergeBack()).map((o) => [o.instanceId, o.status]);
    await ws.destroy();
  } else if (step === "branch-check-before") {
    await L.createBranch(products, "tmp1", { from: "main" });
    out.deleteWithOldSandbox = await L.deleteBranch(products, "tmp1").then(() => "deleted", (e) => errOf(e));
  } else if (step === "tags") {
    const f = new DoltLiteInstance(products, doltliteAdapter, { branch: "main" });
    out.tags = await f.query("SELECT tag_name FROM dolt_tags WHERE tag_name LIKE 'doltlite-workspace/source/%'"); await f.close();
  } else if (step === "new-finish-2") {
    { const f = new DoltLiteInstance(products, doltliteAdapter, { branch: "main" }); out.before = { product9: (await f.query("SELECT count(*) AS n FROM products WHERE id = 9"))[0].n, order9: 0 }; await f.close(); const g = new DoltLiteInstance(orders, doltliteAdapter, { branch: "main" }); out.before.order9 = (await g.query("SELECT count(*) AS n FROM orders WHERE id = 9"))[0].n; await g.close(); }
    const ws = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-old00002" });
    await ws.attachInstance("products", products, { resume: true }); await ws.attachInstance("orders", orders, { resume: true });
    out.mergeFinish = (await ws.mergeBack()).map((o) => [o.instanceId, o.status]);
    await ws.destroy();
  } else if (step === "delete-tmp1") {
    out.delete = await L.deleteBranch(products, "tmp1").then(() => "deleted", (e) => errOf(e));
  } else if (step === "new-create-3") {
    const ws = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-new00001" });
    await ws.attachInstance("products", products);
    await ws.executeInstance("products", "INSERT INTO products VALUES (10,'spirit level',1199)");
    await ws.saveWork("new sandbox"); await ws.close();
  } else if (step === "old-resume-3") {
    const ws = new Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-new00001" });
    await ws.attachInstance("products", products, { resume: true });
    out.mergeOld = (await ws.mergeBack()).map((o) => [o.instanceId, o.status]);
    await ws.destroy();
  } else if (step === "read-main") {
    const f1 = new DoltLiteInstance(products, doltliteAdapter, { branch: "main" });
    out.products = await f1.query("SELECT id, name, price_cents FROM products ORDER BY id"); await f1.close();
    const f2 = new DoltLiteInstance(orders, doltliteAdapter, { branch: "main" });
    out.orders = await f2.query("SELECT id, status FROM orders ORDER BY id"); await f2.close();
  } else throw new Error("unknown step " + step);
  out.ok = true;
} catch (e) { out.ok = false; out.error = errOf(e); }
console.log(JSON.stringify(out));
