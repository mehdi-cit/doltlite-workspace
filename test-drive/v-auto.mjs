// Verification of k-3 with the bare driver only (no library): is the AUTOINCREMENT counter shared between branches, also across processes?
import path from "node:path"; import { spawnSync } from "node:child_process"; import { DatabaseSync, tempDir, raw } from "./lib.mjs";
if (process.argv[2]) { console.log(JSON.stringify(raw(process.argv[2], "INSERT INTO t(b) VALUES ('p') RETURNING id"))); process.exit(0); }
const f = path.join(tempDir(), "a.db"); let d = new DatabaseSync(f); d.exec("CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, b)"); for (const s of ["SELECT dolt_commit('-Am','i')", "SELECT dolt_branch('g')", "SELECT dolt_branch('h')", "SELECT dolt_branch('k')"]) d.prepare(s).all(); d.close();
console.log("g", raw(f + "@g", "INSERT INTO t(b) VALUES ('g') RETURNING id"), "h, same process", raw(f + "@h", "INSERT INTO t(b) VALUES ('h') RETURNING id"));
console.log("k, other process", spawnSync(process.execPath, [import.meta.filename, f + "@k"]).stdout.toString().trim());
