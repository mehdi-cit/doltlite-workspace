// K3 suspicion: ws.diff / compareRevisions / previewMerge on tables named stat and summary, when only ONE of them changes.
import { L, tempDir, commitOn, raw } from "./lib.mjs";
import { COMMITTER, setupDb, expectCode } from "./f-helpers.mjs";

const SCHEMA = "CREATE TABLE stat (id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE summary (id INTEGER PRIMARY KEY, v TEXT);";
const fails = [];
const check = (label, fn) => { try { fn(); } catch (e) { fails.push(`${label}: ${String(e.message).split("\n")[0]}`); } };
const same = (a, e, m) => { const x = JSON.stringify(a), y = JSON.stringify(e); if (x !== y) throw new Error(`${m}: expected ${y} got ${x}`); };

for (const table of ["stat", "summary"]) {
  const file = await setupDb(tempDir("k3s"), "n.db", SCHEMA);
  commitOn(file, "main", "INSERT INTO stat VALUES (1, 'a1'), (2, 'a2'); INSERT INTO summary VALUES (1, 'b1'), (2, 'b2');", "seed");
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: `ws-k3s-${table}` });
  await ws.attachInstance("k3", file);
  await ws.executeInstance("k3", `UPDATE ${table} SET v = 'changed' WHERE id = 2`);
  await ws.executeInstance("k3", `INSERT INTO ${table} VALUES (3, 'new')`);
  const d = await ws.diff({ includeRows: true, includeUncommitted: true });
  const t = d[0].tables;
  check(`diff only ${table}`, () => same(t.map((x) => x.name), [table], `diff only ${table}: table list`));
  const rows = t[0]?.rows ?? [];
  check(`diff rows of ${table}`, () => same(rows.map((r) => [r.diff_type, r.to_id ?? r.from_id, r.from_v ?? null, r.to_v ?? null]).sort(), [["added", 3, null, "new"], ["modified", 2, "a2", "changed"]], `diff rows of ${table}`));
  check(`diff stat counts of ${table}`, () => same([t[0]?.stat?.rows_added, t[0]?.stat?.rows_modified, t[0]?.stat?.rows_deleted], [1, 1, 0], `diff stat counts of ${table}`));
  await ws.saveWork("changes");
  const c = await L.compareRevisions(file, "main", `ws-k3s-${table}`, { includeRows: true, limit: 10 });
  check(`compare only ${table}`, () => same(c.tables.map((x) => [x.name, x.rowsAdded, x.rowsModified, x.rowsUnavailable ?? false]), [[table, 1, 1, true]], `compare only ${table}`));
  commitOn(file, "main", `UPDATE ${table} SET v = 'peer' WHERE id = 2`, "peer");
  const pv = await ws.previewMerge({ includeRows: true, rowLimit: 10 });
  check(`preview conflict in ${table}`, () => same(pv.instances[0].dataConflicts.map((x) => [x.table, x.count, x.rows?.length]), [[table, 1, 1]], `preview conflict in ${table}`));
  const conflicts = await L.readConflicts(ws, pv);
  check(`readConflicts ${table}`, () => same(conflicts.map((x) => [x.table, x.key.id, x.sandbox.v, x.source.v]), [[table, 2, "changed", "peer"]], `readConflicts ${table}`));
  const refusal = await ws.mergeBack().then(() => null, (e) => e);
  check(`refusal ${table}`, () => same(refusal ? L.refusalOf(refusal) : "none", "conflicts", `refusal ${table}`));
  const plan = { k3: { tables: { [table]: { rows: [{ pk: { id: 2 }, take: "sandbox" }] } } } };
  await ws.mergeBack({ resolutions: plan });
  const onMain = raw(`${file}@main`, `SELECT id, v FROM ${table} ORDER BY id`);
  check(`main after resolution ${table}`, () => same(onMain, [{ id: 1, v: table === "stat" ? "a1" : "b1" }, { id: 2, v: "changed" }, { id: 3, v: "new" }], `main after resolution ${table}`));
  await ws.destroy();
}
console.log(fails.length ? "FAILURES:\n" + fails.join("\n") : "all single-table checks passed");
