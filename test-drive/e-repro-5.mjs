// E-7 to E-10: compareRevisions throws a plain Error; differently named columns are compared by position; phantom rows; dolt_schemas.
import path from "node:path";
import { L, tempDir, commitOn } from "./lib.mjs";
async function two(schema, p, q) {
  const f = path.join(tempDir("p"), "p.db");
  await L.createDatabase(f, { schema });
  for (const [b, sql] of [["p", p], ["q", q]]) { await L.createBranch(f, b, { from: "main" }); if (sql) commitOn(f, b, sql); }
  try { const c = await L.compareRevisions(f, "p", "q", { includeRows: true }); return JSON.stringify(c.tables.map((t) => [t.name, t.rowsModified, t.rows?.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !/commit/.test(k))))])); }
  catch (e) { return `THROWS ${e.constructor.name} code=${e.code}: ${e.message}`; }
}
console.log("E-7", await two("CREATE TABLE summary(id INTEGER PRIMARY KEY, a TEXT); INSERT INTO summary VALUES (1,'x')", "", "ALTER TABLE summary RENAME TO m"));
console.log("E-8", await two("CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)", "ALTER TABLE t ADD COLUMN price INTEGER; UPDATE t SET price=100", "ALTER TABLE t ADD COLUMN stock INTEGER; UPDATE t SET stock=100"));
console.log("E-9", await two("CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER, b TEXT); INSERT INTO t VALUES (1,NULL,'y')", "", "ALTER TABLE t DROP COLUMN a"));
const f = path.join(tempDir("p"), "v.db");
await L.createDatabase(f, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
const ws = new L.Workspace({ defaultSourceBranch: "main" });
await ws.attachInstance("d", f);
await ws.executeInstance("d", "CREATE VIEW v AS SELECT * FROM t"); await ws.saveWork("view");
console.log("E-10", JSON.stringify((await ws.diff())[0].tables.map((t) => t.name)));
await ws.destroy({ discard: true });
