// bare driver only: file growth per branch / tag (to see where the C2 growth comes from)
import fs from "node:fs";
import { DatabaseSync, tempDir } from "./lib.mjs";
const dir = tempDir("refs");
for (const mode of ["branch", "branch+tag"]) {
  const file = `${dir}/${mode}.db`, d = new DatabaseSync(file);
  d.exec("CREATE TABLE r(id INTEGER PRIMARY KEY)"); d.prepare("SELECT dolt_commit('-Am','x')").get();
  let t = performance.now();
  for (let i = 1; i <= 2000; i++) {
    d.prepare("SELECT dolt_branch(?)").get(`ws-s${i}`);
    if (mode === "branch+tag") d.prepare("SELECT dolt_tag(?, 'main')").get(`doltlite-workspace/source/ws-s${i}`);
    if ([100, 300, 900, 2000].includes(i)) console.log(mode, i, "fileMB", (fs.statSync(file).size / 1048576).toFixed(1), "ms", Math.round(performance.now() - t));
  }
  d.close(); fs.rmSync(file);
}
