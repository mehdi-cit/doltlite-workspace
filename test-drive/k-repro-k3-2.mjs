// Reproduction of K3-2: after saveWork, ws.diff({ includeRows: true }) on a table named stat (or summary)
// returns the output of the table function dolt_diff_stat (dolt_diff_summary), not the row changes.
// Expected: the two changed rows (modified id 2, added id 3). Observed: a stat (summary) record, no error.
import { L, tempDir, commitOn } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const table = process.argv[2] ?? "stat";
const file = await setupDb(tempDir("k3r2"), "names.db", `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v TEXT);`);
commitOn(file, "main", `INSERT INTO ${table} VALUES (1, 'a1'), (2, 'a2');`, "seed");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k3r2" });
await ws.attachInstance("k3", file);
await ws.executeInstance("k3", `UPDATE ${table} SET v = 'changed' WHERE id = 2`);
await ws.executeInstance("k3", `INSERT INTO ${table} VALUES (3, 'new')`);
await ws.saveWork("committed");
const rows = (await ws.diff({ includeRows: true }))[0].tables[0].rows;
console.log(JSON.stringify({ table, expectedKeys: ["diff_type", "to_id", "from_id"], actualKeys: Object.keys(rows?.[0] ?? {}), rowCount: rows?.length ?? "rows unavailable" }));
await ws.destroy({ discard: true });
