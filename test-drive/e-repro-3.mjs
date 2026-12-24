// E-3 and E-4: resolveConflicts fails on a BLOB or a big integer, after it already replaced my conflicting row with main's.
import path from "node:path";
import { L, tempDir, raw, commitOn } from "./lib.mjs";
for (const [title, other] of [["blob", "x'00ff'"], ["big integer in an INTEGER column", "9223372036854775807"]]) {
  const f = path.join(tempDir("p"), "p.db");
  await L.createDatabase(f, { schema: `CREATE TABLE t(id INTEGER PRIMARY KEY, v INTEGER, w ${title === "blob" ? "BLOB" : "INTEGER"}); INSERT INTO t VALUES (1, 0, ${other})` });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("d", f);
  await ws.executeInstance("d", "UPDATE t SET v = 1"); await ws.saveWork("mine"); commitOn(f, "main", "UPDATE t SET v = 2");
  const c = await L.readConflicts(ws, await ws.previewMerge({ includeRows: true }));
  try { await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "sandbox" }]); }
  catch (e) { console.log(title, "->", e.code ?? e.name, e.message.slice(0, 90)); }
  console.log("  sandbox v =", raw(`${f}@${ws.sandboxBranchName}`, "SELECT v FROM t")[0].v, "(mine was 1), uncommitted:", (await ws.status())[0].uncommitted.length);
  await ws.mergeBack();
  console.log("  a later mergeBack succeeds; main v =", raw(f, "SELECT v FROM t")[0].v);
  await ws.destroy();
}
