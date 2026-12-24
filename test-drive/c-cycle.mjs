// file growth of one request-like cycle (attach, edit, save, merge, destroy) with N other sandboxes alive
import fs from "node:fs";
import { L, tempDir } from "./lib.mjs";
const file = `${tempDir("cyc")}/a.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO r VALUES(1,0);" });
let made = 0; const sz = () => fs.statSync(file).size / 1024;
for (const n of [0, 100, 300, 900]) {
  for (; made < n; made++) { const w = new L.Workspace({ defaultSourceBranch: "main" }); await w.attachInstance("d", file); await w.close(); }
  const s0 = sz(), t = performance.now();
  for (let i = 0; i < 10; i++) { const w = new L.Workspace({ defaultSourceBranch: "main" }); await w.attachInstance("d", file); await w.executeInstance("d", "UPDATE r SET v=v+1"); await w.saveWork("c"); await w.mergeBack(); await w.destroy(); }
  console.log(`live=${n} growthPerCycleKB=${Math.round((sz() - s0) / 10)} msPerCycle=${Math.round((performance.now() - t) / 10)} fileMB=${(sz() / 1024).toFixed(1)}`);
}
