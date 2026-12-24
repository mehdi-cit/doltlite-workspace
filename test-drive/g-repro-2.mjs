// G-2: across processes the write locks are taken in attach order. node g-repro-2.mjs        (runs both orders)
import path from "node:path";
import { L, tempDir, run, retry } from "./lib.mjs";
const [dir, order] = process.argv.slice(2);
if (dir) {
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  for (const i of order) await ws.attachInstance(`f${i}`, path.join(dir, `f${i}.db`));
  let busy = 0; const t0 = Date.now();
  for (let n = 0; n < 15; n++) {
    for (const i of order) await retry(() => ws.executeInstance(`f${i}`, "INSERT INTO t VALUES (?)", [`${order}-${n}`]));
    await retry(() => ws.saveWork("r"));
    busy += (await retry(() => ws.mergeBack())).attempts - 1;
  }
  console.log(`order ${order}: 15 merges, ${busy} failed as busy, ${Date.now() - t0} ms`); process.exit(0);
}
for (const orders of [["12", "12"], ["12", "21"]]) {
  const d = tempDir("o"); for (const i of [1, 2]) await L.createDatabase(path.join(d, `f${i}.db`), { schema: "CREATE TABLE t(k TEXT PRIMARY KEY)" });
  const res = await Promise.all(orders.map((o, k) => run(import.meta.filename, [d, o]).done));
  console.log(orders.join(" + "), "->", res.map((r) => (r.out || r.err).trim()).join(" | "));
}
