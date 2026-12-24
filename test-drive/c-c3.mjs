// C3 child: long history. args: levels
import { L, DatabaseSync, tempDir, raw, checkFile, assert, same } from "./lib.mjs";
import { ms, size, peakMb, out } from "./c-lib.mjs";
const levels = process.argv[2].split(",").map(Number), brk = Number(process.env.BREAK ?? 0);
const file = `${tempDir("c3")}/hist.db`;
await L.createDatabase(file, { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, v INTEGER NOT NULL); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO r SELECT i, 0 FROM n;" });
const first = raw(file, "SELECT dolt_hashof('main') h")[0].h;
const base = raw(file, "SELECT count(*) n FROM dolt_log")[0].n;
let done = 0;
function grow(to) {
  const d = new DatabaseSync(file), up = d.prepare("UPDATE r SET v=? WHERE id=?"), ci = d.prepare("SELECT dolt_commit('-Am', ?) h");
  const t = performance.now(), from = done; let lastHash;
  for (; done < to; done++) { up.run(done + 1, (done % 10000) + 1); lastHash = ci.get(`c${done + 1}`).h; }
  d.close(); return { bareCommitMs: Math.round((performance.now() - t) / (to - from) * 100) / 100, lastHash };
}
const rows = [];
for (const n of levels) {
  // two sandboxes made before the history grows: one syncs afterwards, one merges without syncing
  const lag = new L.Workspace({ defaultSourceBranch: "main" }); await lag.attachInstance("d", file);
  await lag.executeInstance("d", "UPDATE r SET v=-1 WHERE id=?", [15000 + rows.length]); await lag.saveWork("lag");
  const lag2 = new L.Workspace({ defaultSourceBranch: "main" }); await lag2.attachInstance("d", file);
  await lag2.executeInstance("d", "UPDATE r SET v=-2 WHERE id=?", [16000 + rows.length]); await lag2.saveWork("lag2");
  const oldHead = raw(file, "SELECT dolt_hashof('main') h")[0].h, before = done;
  await L.createBranch(file, `merged${n}`, { from: oldHead });
  await L.createBranch(file, `unmerged${n}`, { from: oldHead });
  { const d = new DatabaseSync(`${file}@unmerged${n}`); d.exec("UPDATE r SET v=-9 WHERE id=19999"); d.prepare("SELECT dolt_commit('-Am','side')").get(); d.close(); }
  const g = grow(n), t = {}, row = { commits: n, bareCommitMs: g.bareCommitMs, fileMb: size(file) };
  const st = await ms(t, "status_behind", () => lag.status()); same(st[0].behindSource >= n - before, true, "behind");
  await ms(t, "preview_behind", () => lag.previewMerge());
  await ms(t, "sync_behind", () => lag.syncFromSource());
  same(await lag.queryInstance("d", "SELECT v FROM r WHERE id=?", [((n - 1) % 10000) + 1]), [{ v: n + brk }], "synced value");
  await ms(t, "merge_synced", () => lag.mergeBack());
  await ms(t, "merge_behind_unsynced", () => lag2.mergeBack());
  await ms(t, "destroy", () => lag.destroy()); await ms(t, "destroy_behind", () => lag2.destroy({ discard: true }));
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ms(t, "attach", () => ws.attachInstance("d", file));
  await ms(t, "query", () => ws.queryInstance("d", "SELECT * FROM r WHERE id=1"));
  await ms(t, "status", () => ws.status());
  for (let k = 0; k < 5; k++) { await ws.executeInstance("d", "UPDATE r SET v=v-1 WHERE id=?", [18000 + k]); await ws.saveWork(`log${k}`); }
  const l = await ms(t, "log", () => ws.log({ limit: 1000 })); same(l[0].commits.map((x) => x.message), ["log4", "log3", "log2", "log1", "log0"], "sandbox log");
  await ws.destroy({ discard: true });
  await ws.attachInstance("d", file);
  const c = await ms(t, "compare_first_main", () => L.compareRevisions(file, first, "main"));
  same(c.tables[0].rowsModified, Math.min(n, 10000) + 3 * rows.length + 2, "compare counts");
  await ms(t, "compare_first_main_rows", () => L.compareRevisions(file, first, "main", { includeRows: true, limit: 100, offset: 50 }));
  await ms(t, "compare_recent", () => L.compareRevisions(file, g.lastHash, "main", { includeRows: true }));
  await ms(t, "listBranches", () => L.listBranches(file));
  await ms(t, "deleteBranch_merged_old", () => L.deleteBranch(file, `merged${n}`));
  const refused = await ms(t, "deleteBranch_unmerged_refused", () => L.deleteBranch(file, `unmerged${n}`).then(() => "deleted", (e) => e.code));
  same(refused, "UNMERGED_WORK", "unmerged protected");
  await ms(t, "deleteBranch_force", () => L.deleteBranch(file, `unmerged${n}`, { force: true }));
  await ms(t, "createBranch_old_hash", () => L.createBranch(file, `old${n}`, { from: first }));
  await ms(t, "deleteBranch_ancient", () => L.deleteBranch(file, `old${n}`));
  await ws.executeInstance("d", "UPDATE r SET v=-3 WHERE id=?", [17000 + rows.length]);
  await ms(t, "save", () => ws.saveWork("s"));
  await ms(t, "merge", () => ws.mergeBack());
  await ms(t, "destroy_fresh", () => ws.destroy());
  same(checkFile(file), [], "I1 I2");
  row.t = t; rows.push(row); console.log("ROW " + JSON.stringify(row));
}
{ const t = {}; const s0 = size(file); await ms(t, "compact", () => L.compactDatabase(file)); out({ compact: t.compact, fileMb: { before: s0, after: size(file) }, peakRssMb: peakMb() }); }
