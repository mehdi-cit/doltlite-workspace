// Reproduction of H2-1: a sandbox name the driver does not accept fails with a native error, not INVALID_SANDBOX_NAME.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h2-1");
const file = path.join(dir, "shop.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
for (const name of ["ws-a[b]", "ws-a b", "ws-a?b", "ws-tab\tx"]) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: name });
  try { await ws.attachInstance("shop", file); console.log(JSON.stringify(name), "attached"); await ws.destroy({ discard: true }); }
  catch (e) { console.log(JSON.stringify(name), "->", e.name, e.code ?? "(no code)", "|", e.message.slice(0, 80)); }
}
try { await L.createBranch(file, "a[b]", { from: "main" }); console.log("createBranch a[b]: created"); }
catch (e) { console.log("createBranch a[b] ->", e.code); }
