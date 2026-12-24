// Verification of C-1: who crashes? The same cycle with the bare driver (with or without the tag) and with the library.
// argv: mode seconds. Prints a line at the end; a native crash prints none (see the exit code and the step file).
import fs from "node:fs";
import { L, DatabaseSync, tempDir } from "./lib.mjs";
const [, , mode, secs, log] = process.argv; const end = performance.now() + Number(secs) * 1000;
const fd = fs.openSync(log, "w"), at = (s) => fs.writeSync(fd, s.padEnd(40), 0);
const q = (d, s, ...p) => d.prepare(s).all(...p);
let i = 0, files = 0;
while (performance.now() < end) {
  const file = `${tempDir("c2")}/a.db`; files++;
  await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT);" });
  for (let n = 1; n <= 1500 && performance.now() < end; n++) {
    i++;
    if (mode === "lib") { const w = new L.Workspace({ defaultSourceBranch: "main" }); at(`${i} attach`); await w.attachInstance("d", file); at(`${i} insert`); await w.executeInstance("d", "INSERT INTO r VALUES(?, 'x')", [n]); at(`${i} save`); await w.saveWork("c"); at(`${i} merge`); await w.mergeBack(); at(`${i} destroy`); await w.destroy(); continue; }
    const b = `ws-${n}`, tag = `doltlite-workspace/source/${b}`;
    at(`${i} branch`); const m = new DatabaseSync(file); if (mode === "tag") q(m, "SELECT dolt_tag(?, 'main')", tag); q(m, "SELECT dolt_branch(?)", b);
    at(`${i} edit`); const s = new DatabaseSync(`${file}@${b}`); q(s, "INSERT INTO r VALUES(?, 'x')", n); q(s, "SELECT dolt_commit('-Am','c')");
    at(`${i} merge`); m.exec("BEGIN IMMEDIATE"); q(m, "SELECT dolt_merge('--no-ff', '--no-commit', ?)", b); q(m, "SELECT dolt_commit('-Am','m')"); if (m.inTransaction) m.exec("COMMIT");
    at(`${i} delete`); s.close(); q(m, "SELECT dolt_branch('-D', ?)", b); if (mode === "tag") q(m, "SELECT dolt_tag('-d', ?)", tag); at(`${i} close`); m.close();
  }
}
console.log(mode, "survived", i, "cycles on", files, "files");
