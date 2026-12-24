// Verification of C-1: records the driver calls of one library cycle (attach, insert, save, merge, destroy) as JSON.
import { createRequire } from "node:module";
import fs from "node:fs";
const drv = createRequire(import.meta.url)("@dolthub/doltlite"), Real = drv.DatabaseSync;
const log = []; let on = false, dbs = 0, stmts = 0; const put = (...x) => { if (on) log.push(x); };
drv.DatabaseSync = class {
  constructor(p, o) { this.id = ++dbs; put("open", this.id, p, o ?? null); this.r = o ? new Real(p, o) : new Real(p); }
  prepare(sql) { const s = this.r.prepare(sql), id = ++stmts; put("prepare", this.id, id, sql); return { all: (...a) => { put("all", id, a); return s.all(...a); }, get: (...a) => { put("get", id, a); return s.get(...a); }, run: (...a) => { put("run", id, a); return s.run(...a); }, get sourceSQL() { return s.sourceSQL; }, columns: () => { put("columns", id); return s.columns(); }, setReadBigInts: (b) => { put("big", id, b); s.setReadBigInts(b); } }; }
  exec(sql) { put("exec", this.id, sql); this.r.exec(sql); }
  close() { put("close", this.id); this.r.close(); }
  get inTransaction() { return this.r.inTransaction; }
};
const { L, tempDir } = await import("./lib.mjs");
const file = `${tempDir("tr")}/a.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT);" });
for (let i = 1; i <= 3; i++) {
  on = i === 3; if (on) { dbs = 0; stmts = 0; }
  const w = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: `ws-cycle-${i}` });
  await w.attachInstance("d", file); await w.executeInstance("d", "INSERT INTO r VALUES(?, 'synthetic')", [i]); await w.saveWork("c"); await w.mergeBack(); await w.destroy();
}
const real = log.find((x) => x[0] === "open")[2].replace(/@.*/, "");
fs.writeFileSync(process.argv[2], JSON.stringify(log, (k, v) => (typeof v === "bigint" ? Number(v) : typeof v === "string" ? v.replaceAll(real, "<FILE>").replaceAll("ws-cycle-3", "<BRANCH>") : v), 0));
for (const x of log) console.log(JSON.stringify(x, (k, v) => (typeof v === "bigint" ? Number(v) : v)).slice(0, 230));
