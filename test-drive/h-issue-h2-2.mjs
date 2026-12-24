// Reproduction of H2-2: a copy of a database under a path longer than 260 characters attaches as SOURCE_BRANCH_MISSING.
import fs from "node:fs";
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h2-2");
await L.createDatabase(path.join(dir, "ok.db"), { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY);", committer: C });
const longFile = path.join(dir, `${"a".repeat(250)}.db`);
const shortFile = path.join(dir, "b.db"); fs.copyFileSync(path.join(dir, "ok.db"), shortFile);
await (async () => { const w = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h2c" }); await w.attachInstance("shop", shortFile); console.log("control: short name attached"); await w.destroy({ discard: true }); })();
fs.copyFileSync(path.join(dir, "ok.db"), longFile);
console.log("path length:", longFile.length);
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h2i2" });
try { await ws.attachInstance("shop", longFile); console.log("attached"); await ws.destroy({ discard: true }); }
catch (e) { console.log("attach ->", e.name, e.code ?? "(no code)", "|", e.message.slice(0, 120)); }
