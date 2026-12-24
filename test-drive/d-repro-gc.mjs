// Kill a process inside compactDatabase; see what listDatabases says about the folder. usage: node d-repro-gc.mjs [runs]
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";
import { L, commitOn, raw, tempDir, rng } from "./lib.mjs";
if (process.argv[2] === "child") { process.stdout.write("go\n"); const t = performance.now(); await L.compactDatabase(process.argv[3]); process.stdout.write(String(Math.round(performance.now() - t))); process.exit(0); }
const seed = 7, r = rng(seed), RUNS = Number(process.argv[2] ?? 20), seen = {};
const base = path.join(tempDir("gc"), "h.db");
await L.createDatabase(base, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<30000) INSERT INTO t SELECT i, hex(randomblob(60)) FROM s" });
for (let i = 0; i < 4; i++) commitOn(base, "main", `UPDATE t SET v = hex(randomblob(60)) WHERE id % 3 = ${i % 3}`);
for (let i = 0; i < RUNS; i++) {
  const dir = tempDir("gcr"), db = path.join(dir, "h.db"); fs.copyFileSync(base, db);
  const probe = !i; const c = spawn(process.execPath, [import.meta.filename, "child", db], { stdio: ["ignore", "pipe", "ignore"] });
  const exit = new Promise((res) => c.on("exit", res));
  c.stdout.once("data", () => { if (probe) return c.stdout.on("data", (d) => console.log("compaction ms", String(d))); const end = performance.now() + r.next() * Number(process.env.MAX ?? 150); while (performance.now() < end); c.kill("SIGKILL"); });
  await exit;
  if (!fs.existsSync(db + "-gc-tmp")) { seen.noLeftover = (seen.noLeftover ?? 0) + 1; continue; }
  const list = await L.listDatabases(dir);
  const healthy = list.databases.find((d) => d.name === "h.db-gc-tmp");
  let key = healthy ? "leftover listed as HEALTHY database" : `leftover in problems: ${list.problems.map((p) => p.code)}`;
  if (healthy) { try { key += `, t has ${raw(healthy.path, "SELECT count(*) AS n FROM t")[0].n} rows`; } catch (e) { key += `, but: ${e.message}`; } }
  key += `, size ${fs.statSync(db + "-gc-tmp").size > 1e6 ? ">1MB" : "<=1MB"}`;
  await L.compactDatabase(db);
  key += fs.existsSync(db + "-gc-tmp") ? ", still there after next compaction" : ", removed by next compaction";
  seen[key] = (seen[key] ?? 0) + 1;
}
console.log("seed", seed, JSON.stringify(seen, null, 1));
