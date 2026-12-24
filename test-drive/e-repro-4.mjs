// E-5 and E-6: ws.diff rows of a table named "stat"; and rows that hide the values of a dropped column.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
async function go(table, edits, uncommitted = []) {
  const f = path.join(tempDir("p"), "p.db");
  await L.createDatabase(f, { schema: `CREATE TABLE ${table}(id INTEGER PRIMARY KEY, price INTEGER, name TEXT); INSERT INTO ${table} VALUES (1, 5, 'x')` });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("d", f);
  for (const s of edits) await ws.executeInstance("d", s);
  await ws.saveWork("s");
  for (const s of uncommitted) await ws.executeInstance("d", s);
  const [t] = (await ws.diff({ includeRows: true }))[0].tables;
  console.log(edits, uncommitted, "\n  ", JSON.stringify(t.rows ?? { rowsUnavailable: t.rowsUnavailable }, (k, v) => (/commit/.test(k) ? undefined : v)).slice(0, 200));
  await ws.destroy({ discard: true });
}
await go("stat", ["UPDATE stat SET price = 9"]);
await go("t", ["ALTER TABLE t DROP COLUMN price"]);
await go("t", ["UPDATE t SET price = 100"], ["ALTER TABLE t DROP COLUMN price"]);
