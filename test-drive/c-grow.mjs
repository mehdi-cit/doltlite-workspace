// file size after K sequential request cycles (attach, insert, save, merge, destroy), one at a time
import fs from "node:fs";
import { L, tempDir } from "./lib.mjs";
const file = `${tempDir("grow")}/a.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT);" });
const sz = () => (fs.statSync(file).size / 1048576).toFixed(1);
let t = performance.now(), last = 0;
for (let i = 1; i <= 3000; i++) {
  const w = new L.Workspace({ defaultSourceBranch: "main" }); await w.attachInstance("d", file); await w.executeInstance("d", "INSERT INTO r VALUES(?, 'synthetic')", [i]); await w.saveWork("c"); await w.mergeBack(); await w.destroy();
  if ([100, 300, 1000, 2000, 3000].includes(i)) { console.log(`cycles=${i} fileMB=${sz()} msPerCycle=${Math.round((performance.now() - t) / (i - last))}`); last = i; t = performance.now(); }
}
await L.compactDatabase(file); console.log("compacted", sz());
