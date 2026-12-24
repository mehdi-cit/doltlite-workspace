// D4 check, fresh process. args: dir journal
import fs from "node:fs";
import path from "node:path";
import { L, raw, checkFile } from "./lib.mjs";
import { readJournal } from "./d-lib.mjs";
import { snapshot, ROWS } from "./d-hk-lib.mjs";
const [dir, jfile] = process.argv.slice(2);
const bad = [], info = {};
const J = readJournal(jfile), last = J.at(-1), prev = J.filter((l) => l.p === "E").at(-1)?.snap, main = path.join(dir, "h.db");
const files = fs.readdirSync(dir).filter((f) => !f.endsWith(".jsonl"));
const before = new Map(files.map((f) => [f, fs.statSync(path.join(dir, f)).size]));
const listing = await L.listDatabases(dir);
for (const [f, size] of before) if (!fs.existsSync(path.join(dir, f)) || fs.statSync(path.join(dir, f)).size !== size) bad.push(`listDatabases changed ${f}`);
info.strayFiles = files.filter((f) => !/^(h|n[\d-]+)\.db$/.test(f) && !/^\..*-lock$/.test(f)).map((f) => f.replace(/[0-9a-f]{8}/, "X").replace(/n[\d-]+/, "n"));
for (const d of listing.databases) {
  if (!/^(h|n[\d-]+)\.db$/.test(d.name)) { bad.push(`GC-TMP listDatabases shows ${d.name} as healthy`); continue; }
  try {
    const n = Number(raw(d.path, "SELECT count(*) AS n FROM t")[0].n);
    if (n !== ROWS + Number(process.env.D_BREAK ?? 0)) bad.push(`${d.name} listed as healthy with ${n} rows`);
    if (Object.values(raw(d.path, "PRAGMA integrity_check")[0])[0] !== "ok") bad.push(`${d.name} listed as healthy, integrity_check fails`);
  } catch (e) { bad.push(`${d.name} listed as healthy but: ${e.message}`); }
}
for (const p of listing.problems) bad.push(`${p.name === "h.db-gc-tmp" ? "GC-TMP " : ""}problem: ${p.name} ${p.code}`);
if (!listing.databases.some((d) => d.name === "h.db")) bad.push("h.db not listed");
let now;
try { now = snapshot(main); bad.push(...checkFile(main)); } catch (e) { bad.push(`h.db unreadable: ${e.message}`); }
if (last && now && prev) {
  const same = (x, y) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());
  info.side = "before";
  if (!same(now, prev)) {
    info.side = "after";
    if (last.p !== "B") bad.push("state changed after the last finished step");
    else {
      const e = { ...prev }, a = last.args;
      if (last.s === "createBranch") e[a.name] = prev.main;
      else if (last.s === "renameBranch") { e[a.to] = e[a.name]; delete e[a.name]; }
      else if (last.s === "deleteBranch") delete e[a.name];
      else if (last.s === "garbage") { if (now[a.name]) e[a.name] = now[a.name]; info.side = "garbage half/after"; }
      if (!same(now, e)) bad.push(`${last.s}: neither before nor after: ${JSON.stringify(now).slice(0, 300)} vs ${JSON.stringify(prev).slice(0, 300)}`);
    }
  }
  if (last.s === "createDatabase" && last.p === "B") {
    const target = path.join(dir, last.args.file);
    info.created = fs.existsSync(target) ? "complete" : "absent";
    if (!fs.existsSync(target)) { try { await L.createDatabase(target, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)" }); fs.rmSync(target); } catch (e) { bad.push(`cannot create again: ${e.code} ${e.message}`); } }
  }
}
try { await L.compactDatabase(main); if (now && JSON.stringify(snapshot(main)) !== JSON.stringify(now)) bad.push("compaction after the kill changed data"); }
catch (e) { bad.push(`compaction after the kill: ${e.message}`); }
console.log(JSON.stringify({ bad, info }));
