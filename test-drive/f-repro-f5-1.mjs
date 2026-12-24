// Reproduction of F5-1 (remark): a branch name in the namespace of the workspace's source tags is accepted and works.
// Source tags are doltlite-workspace/source/<sandbox>; a branch with that name is a different ref, but it looks like one.
import { L, tempDir, commitOn, raw } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const file = await setupDb(tempDir("f5r"), "n.db", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
commitOn(file, "main", "INSERT INTO t VALUES (1);", "seed");
const name = "doltlite-workspace/source/abc";
const created = await L.createBranch(file, name, { from: "main" }).then(() => "created", (e) => e.code);
const listed = (await L.listBranches(file)).map((b) => b.name).includes(name);
const tags = raw(file, "SELECT tag_name FROM dolt_tags").map((r) => r.tag_name);
const ws = new L.Workspace({ defaultSourceBranch: name, committer: COMMITTER, sandboxBranchName: "ws-f5r" });
await ws.attachInstance("t", file, { sourceBranch: name });
const rows = await ws.queryInstance("t", "SELECT count(*) AS n FROM t");
await ws.destroy();
console.log(JSON.stringify({ created, listed, tagsLeft: tags, rowsSeen: rows[0].n, branchLeft: (await L.listBranches(file)).map((b) => b.name).includes(name) }));
await L.deleteBranch(file, name);
