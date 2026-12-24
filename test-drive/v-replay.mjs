// Verification of C-1: replays results/c1-trace.json (made by v-trace.mjs) with the bare driver only; the library is not loaded.
// argv: cycles stepFile
import { createRequire } from "node:module";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");
const T = JSON.parse(fs.readFileSync(new URL("./results/c1-trace.json", import.meta.url), "utf8"));
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dwtd-rp-")), "a.db"), K = Number(process.argv[2]);
const fd = fs.openSync(process.argv[3], "w");
{ const d = new DatabaseSync(file); d.prepare("SELECT dolt_config('user.name','replay')").get(); d.exec("CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT)"); d.prepare("SELECT dolt_commit('-A','-m','schema')").get(); d.close(); }
for (let n = 1; n <= K; n++) {
  const br = `ws-replay-${n}`, db = {}, st = {}; let hash;
  const sub = (v) => (typeof v !== "string" ? v : /^[0-9a-f]{40}$/.test(v) ? hash : v.replaceAll("<FILE>", file).replaceAll("<BRANCH>", br));
  for (let i = 0; i < T.length; i++) {
    const [op, id, a, b] = T[i];
    fs.writeSync(fd, `${n} step ${i} ${op}`.padEnd(50), 0);
    if (op === "open") db[id] = b ? new DatabaseSync(sub(a), b) : new DatabaseSync(sub(a));
    else if (op === "exec") db[id].exec(a);
    else if (op === "prepare") st[a] = db[id].prepare(b);
    else if (op === "big") st[id].setReadBigInts(a);
    else if (op === "columns") st[id].columns();
    else if (op === "close") db[id].close();
    else { const r = st[id][op](...(op === "run" ? [n] : a.map(sub))); if (op === "all" && r[0]?.hash) hash = r[0].hash; }
  }
  if (n % 25 === 0) await new Promise((r) => setImmediate(r));
}
const d = new DatabaseSync(file); console.log("replay done", d.prepare("SELECT count(*) n FROM r").get().n, "rows,", d.prepare("SELECT count(*) n FROM dolt_branches").get().n, "branch"); d.close();
