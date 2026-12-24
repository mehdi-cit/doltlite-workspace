// C8 child: conflicts resolved by plan. args: N variant(source|sandbox|rows|tables-sync)
import { L, tempDir, raw, commitOn, assert, same, checkFile } from "./lib.mjs";
import { ms, size, peakMb, out } from "./c-lib.mjs";
const N = Number(process.argv[2]), variant = process.argv[3];
const file = `${tempDir("c8")}/k.db`, t = {};
await L.createDatabase(file, { schema: `CREATE TABLE r(id INTEGER PRIMARY KEY, v INTEGER NOT NULL, a TEXT, b TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${N + 1000}) INSERT INTO r SELECT i, 0, 'a'||i, 'b'||i FROM n;` });
const ws = new L.Workspace({ defaultSourceBranch: "main" }); await ws.attachInstance("d", file);
await ws.executeInstance("d", "UPDATE r SET v = 1, a = 'mine' WHERE id <= ?", [N]);
await ws.executeInstance("d", "UPDATE r SET b = 'only mine' WHERE id > ?", [N + 500]);
await ws.saveWork("mine");
commitOn(file, "main", `UPDATE r SET v = 2 WHERE id <= ${N}; UPDATE r SET b = 'only peer' WHERE id > ${N} AND id <= ${N + 500}`);
const pv = await ms(t, "previewCounts", () => ws.previewMerge());
same(pv.instances[0].dataConflicts.map((c) => [c.table, c.count]), [["r", N]], "conflict count");
const pr = await ms(t, "previewRows", () => ws.previewMerge({ includeRows: true, rowLimit: N }));
const rc = await ms(t, "readConflicts", () => L.readConflicts(ws, pr)); same(rc.length, N, "all read");
await ms(t, "refusedMerge", () => ws.mergeBack().then(() => { throw new Error("merged"); }, (e) => same(L.refusalOf(e), "conflicts", "refusal")));
const takeMine = (id) => variant === "sandbox" || ((variant === "rows" || variant === "rows-sync") && id % 3 === 0);
const plan = variant === "source" || variant === "sandbox" ? { d: { default: variant } } : { d: { tables: { r: { rows: rc.filter((c) => takeMine(c.key.id)).map((c) => ({ pk: c.key, take: "sandbox" })).concat(rc.filter((c) => !takeMine(c.key.id)).map((c) => ({ pk: c.key, take: "source" }))) } } } };
if (variant === "rows-sync") { await ms(t, "syncPlan", () => ws.syncFromSource({ resolutions: plan })); await ms(t, "merge", () => ws.mergeBack()); }
else await ms(t, "mergePlan", () => ws.mergeBack({ resolutions: plan }));
const bad = [];
for (const row of raw(file, "SELECT * FROM r ORDER BY id")) {
  const i = row.id, m = i <= N && takeMine(i);
  const want = i <= N ? { v: m ? 1 : 2, a: m ? "mine" : "a" + i, b: "b" + i } : { v: 0, a: "a" + i, b: i > N + 500 ? "only mine" : "only peer" };
  if (process.env.BREAK && i === 3) want.v = 9;
  if (row.v !== want.v || row.a !== want.a || row.b !== want.b) bad.push({ row, want });
}
same(bad.slice(0, 3), [], `${bad.length} wrong rows`);
await ms(t, "destroy", () => ws.destroy({ discard: true }));
same(checkFile(file), [], "I1 I2");
out({ N, variant, t, fileMb: size(file), peakRssMb: peakMb() });
