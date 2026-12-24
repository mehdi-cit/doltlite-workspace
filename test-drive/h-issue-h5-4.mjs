// Reproduction of H5-4: misspelled option names are ignored silently (no INVALID_ARGUMENT).
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-4"); const file = path.join(dir, "s.db");
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);";
await L.createDatabase(file, { schema: SCHEMA, committer: C });
const typo = path.join(dir, "typo.db");
await L.createDatabase(typo, { schem: SCHEMA, committer: C });
console.log("createDatabase({ schem }): created, tables =", raw(typo, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")[0].n);
const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranch: "ws-fixed-name", committer: C });
await ws.attachInstance("shop", file);
console.log("new Workspace({ sandboxBranch }): sandbox is", ws.sandboxBranchName);
console.log("listSandboxes(path, { prefx }): ", JSON.stringify(await L.listSandboxes(file, { prefx: "ws-" })));
console.log("compareRevisions(..., { tabels }): accepted");
await L.compareRevisions(file, "main", "main", { tabels: ["products"] });
await ws.destroy({ discard: true });
