// same loop as c-grow.mjs, but remembers the step it is in (args: cycles stepFile)
import fs from "node:fs";
import { L, tempDir } from "./lib.mjs";
const [K, log] = [Number(process.argv[2]), process.argv[3]];
const fd = fs.openSync(log, "w"), at = (s) => fs.writeSync(fd, s.padEnd(40), 0);
const file = `${tempDir("crash")}/a.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT);" });
for (let i = 1; i <= K; i++) {
  const w = new L.Workspace({ defaultSourceBranch: "main" });
  at(`${i} attach`); await w.attachInstance("d", file); at(`${i} insert`); await w.executeInstance("d", "INSERT INTO r VALUES(?, 'synthetic')", [i]);
  at(`${i} save`); await w.saveWork("c"); at(`${i} merge`); await w.mergeBack(); at(`${i} destroy`); await w.destroy();
}
console.log("done");
