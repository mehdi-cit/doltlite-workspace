// Reproduction of K3-1: ws.diff({ includeRows, includeUncommitted }) on a table named stat, then destroy, crashes the process.
// Expected: prints "after destroy" and exits 0. Observed: the process dies with a native crash (exit 139 or 127) during destroy.
import path from "node:path";
import { L, tempDir, commitOn } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const table = process.argv[2] ?? "stat";
const file = await setupDb(tempDir("k3repro"), "names.db", `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, v TEXT);`);
commitOn(file, "main", `INSERT INTO ${table} VALUES (1, 'a1'), (2, 'a2');`, "seed");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k3repro" });
await ws.attachInstance("k3", file);
await ws.executeInstance("k3", `UPDATE ${table} SET v = 'changed' WHERE id = 2`);
const diff = await ws.diff({ includeRows: true, includeUncommitted: true });
console.log("after diff", JSON.stringify(diff[0].tables.map((t) => [t.name, t.rows?.length ?? t.rowsUnavailable])));
await ws.destroy({ discard: true });
console.log("after destroy");
