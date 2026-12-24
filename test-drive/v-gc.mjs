// Verification of the rare native crash: the request cycle with a forced garbage collection at every step. argv: mode cycles seed
import { L, DatabaseSync, tempDir } from "./lib.mjs";
const [, , mode, K] = process.argv; const file = `${tempDir("gc")}/a.db`; const gc = globalThis.gc ?? (() => {});
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT);" });
let at = ""; process.on("exit", (c) => console.log(mode, "exit", c, at));
const q = (d, s, ...p) => d.prepare(s).all(...p);
for (let i = 1; i <= Number(K); i++) {
  if (mode === "lib") { const w = new L.Workspace({ defaultSourceBranch: "main" }); at = i + " attach"; await w.attachInstance("d", file); gc(); await w.executeInstance("d", "INSERT INTO r VALUES(?, 'x')", [i]); gc(); at = i + " save"; await w.saveWork("c"); gc(); at = i + " merge"; await w.mergeBack(); gc(); at = i + " destroy"; await w.destroy(); gc(); }
  if (mode === "open") { const d = new DatabaseSync(file); q(d, "SELECT name FROM dolt_branches"); gc(); d.close(); gc(); at = String(i); }
  if (mode === "stmt") { const d = new DatabaseSync(file); const s = d.prepare("SELECT name FROM dolt_branches"); s.all(); d.close(); gc(); at = String(i); }
  if (mode === "error") { const d = new DatabaseSync(file); try { d.prepare("SELECT dolt_merge('nope')").all(); } catch {} try { d.prepare("nonsense"); } catch {} d.close(); gc(); at = String(i); }
}
at = "done";
