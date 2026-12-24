// No kill: what listDatabases says while another process compacts.
import fs from "node:fs"; import path from "node:path"; import { spawn } from "node:child_process";
import { L, commitOn, tempDir } from "./lib.mjs";
if (process.argv[2] === "child") { await L.compactDatabase(process.argv[3]); process.exit(0); }
const dir = tempDir("live"), db = path.join(dir, "h.db"), seen = {};
await L.createDatabase(db, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<30000) INSERT INTO t SELECT i, hex(randomblob(60)) FROM s" });
for (let i = 0; i < 4; i++) commitOn(db, "main", `UPDATE t SET v = hex(randomblob(60)) WHERE id % 3 = ${i % 3}`);
for (let n = 0; n < 5; n++) {
  let done = false, code;
  spawn(process.execPath, [import.meta.filename, "child", db], { stdio: "ignore" }).on("exit", (c) => { done = true; code = c; });
  while (!done) {
    const l = await L.listDatabases(dir);
    const k = [...l.databases.map((d) => d.name), ...l.problems.map((p) => `${p.name}!${p.code}`)].join(" + ");
    seen[k] = (seen[k] ?? 0) + 1; await new Promise((r) => setTimeout(r, 3));
  }
  seen[`compaction exit ${code}`] = (seen[`compaction exit ${code}`] ?? 0) + 1;
}
console.log(JSON.stringify(seen, null, 1));
