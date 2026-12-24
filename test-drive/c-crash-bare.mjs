// bare driver only: the same branch / tag / merge cycle, without the library (args: cycles stepFile)
import fs from "node:fs";
import { DatabaseSync, tempDir } from "./lib.mjs";
const [K, log] = [Number(process.argv[2]), process.argv[3]];
const fd = fs.openSync(log, "w"), at = (s) => fs.writeSync(fd, s.padEnd(40), 0);
const file = `${tempDir("bare")}/a.db`;
const one = (d, sql, ...p) => d.prepare(sql).all(...p);
{ const d = new DatabaseSync(file); d.exec("CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT)"); one(d, "SELECT dolt_commit('-Am','x')"); d.close(); }
for (let i = 1; i <= K; i++) {
  const b = `ws-${i}`;
  at(`${i} branch`); let m = new DatabaseSync(file); one(m, "SELECT dolt_branch(?)", b); one(m, "SELECT dolt_tag(?, 'main')", `doltlite-workspace/source/${b}`);
  at(`${i} edit`); const s = new DatabaseSync(`${file}@${b}`); one(s, "INSERT INTO r VALUES(?, 'synthetic')", i); one(s, "SELECT dolt_commit('-Am','c')");
  at(`${i} merge`); m.exec("BEGIN IMMEDIATE"); one(m, "SELECT dolt_merge('--no-ff', '-m', 'm', ?)", b); try { m.exec("COMMIT"); } catch {}
  at(`${i} delete`); s.close(); one(m, "SELECT dolt_branch('-D', ?)", b); one(m, "SELECT dolt_tag('-d', ?)", `doltlite-workspace/source/${b}`); m.close();
}
console.log("done", new DatabaseSync(file).prepare("SELECT count(*) n FROM r").get().n);
