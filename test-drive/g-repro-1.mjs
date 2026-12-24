// G-1: a workspace that never edited anything, after syncFromSource, cannot be destroyed: UNMERGED_WORK.
import path from "node:path";
import { L, tempDir, commitOn } from "./lib.mjs";
const f = path.join(tempDir("p"), "p.db");
await L.createDatabase(f, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
const ws = new L.Workspace({ defaultSourceBranch: "main" });
await ws.attachInstance("d", f);
commitOn(f, "main", "INSERT INTO t VALUES (1)"); // a colleague
await ws.syncFromSource();
console.log("unmergedCommits", (await ws.status())[0].unmergedCommits);
try { await ws.destroy(); console.log("destroyed"); } catch (e) { console.log(e.code, e.message.slice(0, 100)); await ws.destroy({ discard: true }); }
