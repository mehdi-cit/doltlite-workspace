// E-2: resolveConflicts stores big integers as TEXT, duplicates a row, or drops a delete. No error.
import path from "node:path";
import { L, tempDir, raw, commitOn } from "./lib.mjs";
async function go(title, key, mine) {
  const f = path.join(tempDir("p"), "p.db");
  await L.createDatabase(f, { schema: `CREATE TABLE t(k NOT NULL PRIMARY KEY, v) WITHOUT ROWID; INSERT INTO t VALUES (${key}, 0)` });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("d", f);
  await ws.executeInstance("d", mine); await ws.saveWork("mine"); commitOn(f, "main", "UPDATE t SET v = 5");
  const c = await L.readConflicts(ws, await ws.previewMerge({ includeRows: true }));
  await L.resolveConflicts(ws, c, c.map((x) => ({ conflictId: x.conflictId, take: "sandbox" })));
  console.log(title, JSON.stringify(raw(f, "SELECT quote(k) AS k, quote(v) AS v FROM t")));
  await ws.destroy({ discard: true });
}
await go("value becomes TEXT:      ", "1", "UPDATE t SET v = 9223372036854775807");
await go("row duplicated:          ", "9223372036854775807", "UPDATE t SET v = 1");
await go("delete silently lost:    ", "9223372036854775807", "DELETE FROM t");
