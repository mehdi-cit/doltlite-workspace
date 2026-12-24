// Reproduction of K1-2 (remark): a sandbox that only synced cannot be destroyed without a merge, and
// ws.diff() without includeUncommitted lists nothing for uncommitted changes (the guide does not state the default).
import { L, tempDir, commitOn } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const file = await setupDb(tempDir("k1r2"), "v.db", "CREATE TABLE vals (id INTEGER PRIMARY KEY, s TEXT);");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1r2" });
await ws.attachInstance("vals", file);
commitOn(file, "main", "INSERT INTO vals VALUES (1, 'peer')", "peer");
await ws.saveWork("nothing of mine");
await ws.syncFromSource();
const status = (await ws.status())[0].unmergedCommits;
const destroy = await ws.destroy().then(() => "ok", (e) => e.code);
console.log(JSON.stringify({ unmergedAfterSync: status, destroyWithoutMerge: destroy }));
const ws2 = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1r2b" });
await ws2.attachInstance("vals", file);
await ws2.executeInstance("vals", "INSERT INTO vals VALUES (2, 'uncommitted')");
const tables = (await ws2.diff({ includeRows: true })).map((d) => d.tables.map((t) => t.name));
console.log(JSON.stringify({ defaultDiffTables: tables }));
await ws2.destroy({ discard: true });
