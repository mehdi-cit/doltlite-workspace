// C2 child: many sandboxes. args: levels (e.g. 1,100,300,900)
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { L, tempDir, raw, checkFile, assert, same } from "./lib.mjs";
import { ms, size, peakMb, out, mb, gc } from "./c-lib.mjs";
const levels = process.argv[2].split(",").map(Number), max = levels.at(-1);
const dir = tempDir("c2"), file = `${dir}/many.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT NOT NULL); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000) INSERT INTO r SELECT i, 'seed '||i FROM n;" });
const WS = (name) => new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: name });
const name = (i) => `ws-s${String(i).padStart(5, "0")}`;
const rows = [], win = { attach: [], save: [], close: [] };
const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length * 10) / 10;
async function probe(n) {
  const t = {};
  const ws = WS(`ws-probe${n}`);
  await ms(t, "attach", () => ws.attachInstance("d", file));
  await ms(t, "query", () => ws.queryInstance("d", "SELECT * FROM r WHERE id=5"));
  await ms(t, "edit", () => ws.executeInstance("d", "UPDATE r SET v=? WHERE id=?", [`probe ${n}`, 9000 + levels.indexOf(n)]));
  await ms(t, "save", () => ws.saveWork("probe"));
  await ms(t, "status", () => ws.status());
  await ms(t, "preview", () => ws.previewMerge());
  await ms(t, "merge", () => ws.mergeBack());
  await ms(t, "sync", () => ws.syncFromSource());
  await ms(t, "destroy", () => ws.destroy({ discard: true }));
  const list = await ms(t, "listSandboxes", () => L.listSandboxes(file));
  same(list.length, n + Number(process.env.BREAK ?? 0), `listed at ${n}`);
  await ms(t, "listBranches", () => L.listBranches(file));
  await ms(t, "findSandbox", () => L.findSandbox(name(1), { d: file }));
  await ms(t, "createBranch", () => L.createBranch(file, `b${n}`, { from: "main" }));
  await ms(t, "deleteBranch", () => L.deleteBranch(file, `b${n}`));
  await ms(t, "rawOpenQuery", async () => raw(file, "SELECT 1"));
  return t;
}
for (let i = 1; i <= max; i++) {
  const ws = WS(name(i));
  let t = performance.now(); await ws.attachInstance("d", file); win.attach.push(performance.now() - t);
  await ws.executeInstance("d", "UPDATE r SET v=? WHERE id=?", [`sandbox ${i}`, i]);
  t = performance.now(); await ws.saveWork(`s${i}`); win.save.push(performance.now() - t);
  if (i % 2) await ws.executeInstance("d", "UPDATE r SET v=? WHERE id=?", [`unsaved ${i}`, i]);
  t = performance.now(); await ws.close(); win.close.push(performance.now() - t);
  if (levels.includes(i)) {
    const w = Math.min(10, i);
    const row = { n: i, attachAvg: avg(win.attach.slice(-w)), saveAvg: avg(win.save.slice(-w)), closeAvg: avg(win.close.slice(-w)), fileMb: size(file) };
    row.probe = await probe(i);
    // delete-all on a copy, so that every level is measured
    const copy = `${dir}/copy${i}.db`; fs.copyFileSync(file, copy);
    const all = (await L.listSandboxes(copy)).map((s) => s.name), t2 = {};
    const rep = await ms(t2, "deleteAll", () => L.deleteSandboxes(copy, all, { force: true }));
    same(rep.filter((r) => r.status !== "deleted"), [], "all deleted");
    row.deleteAll = t2.deleteAll; row.fileAfterDelete = size(copy);
    await ms(t2, "compact", () => L.compactDatabase(copy)); row.compact = t2.compact; row.fileAfterCompact = size(copy);
    same(checkFile(copy), [], "I1 I2 after delete");
    same(raw(copy, "SELECT count(*) n FROM dolt_tags")[0].n, 0, "no tags");
    fs.rmSync(copy);
    rows.push(row); console.log("ROW " + JSON.stringify(row));
  }
}
// resume 50 and check their saved and unsaved data
const n = max, t = {};
await ms(t, "resume50", async () => { for (let k = 0; k < 50; k++) { const i = 1 + Math.floor(k * n / 50) + (k % 2), ws = WS(name(i)); await ws.attachInstance("d", file, { resume: true }); same(await ws.queryInstance("d", "SELECT v FROM r WHERE id=?", [i]), [{ v: `${i % 2 ? "unsaved" : "sandbox"} ${i}` }], `resumed ${i}`); await ws.close(); } });
// all sandboxes open at once in one process
gc(); const before = process.memoryUsage().rss; const handles = () => Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).HandleCount`]).toString());
const h0 = handles(), open = [], opens = [];
for (let i = 1; i <= Math.min(n, 300); i++) { const ws = WS(name(i)); const t0 = performance.now(); await ws.attachInstance("d", file, { resume: true }); opens.push(performance.now() - t0); open.push(ws); }
gc(); const h1 = handles(), r1 = process.memoryUsage().rss;
const openInfo = { open: open.length, resumeFirst10: avg(opens.slice(0, 10)), resumeLast10: avg(opens.slice(-10)), rssPerWsKb: Math.round((r1 - before) / 1024 / open.length), handlesPerWs: (h1 - h0) / open.length };
await ms(t, "queryWithAllOpen", () => open[0].queryInstance("d", "SELECT * FROM r WHERE id=1"));
await ms(t, "editSaveWithAllOpen", async () => { await open[1].executeInstance("d", "UPDATE r SET v='x' WHERE id=2"); await open[1].saveWork("x"); });
await ms(t, "close300", async () => { for (const w of open) await w.close(); });
gc(); openInfo.handlesAfterClose = handles() - h0;
const all = (await L.listSandboxes(file)).map((s) => s.name); same(all.length, n, "all listed at end");
await ms(t, "deleteAll", () => L.deleteSandboxes(file, all, { force: true }));
const s0 = size(file); await ms(t, "compact", () => L.compactDatabase(file));
same(checkFile(file), [], "I1 I2");
out({ rows: rows.length, t, openInfo, fileMb: { beforeCompact: s0, after: size(file) }, peakRssMb: peakMb() });
