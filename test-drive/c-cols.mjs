// C5: which calls work on a wide table? args: columns (besides id)
import { L, tempDir, commitOn } from "./lib.mjs";
const n = Number(process.argv[2]), file = `${tempDir("cols")}/w.db`, cols = Array.from({ length: n }, (_, i) => `c${i}`), res = {};
const t = async (name, fn) => { try { await fn(); res[name] = "ok"; } catch (e) { res[name] = `${e.code} ${String(e.message).slice(0, 60)}`; } };
await L.createDatabase(file, { schema: `CREATE TABLE r(id INTEGER PRIMARY KEY, ${cols.map((c) => c + " TEXT").join(",")}); INSERT INTO r(id, c0) VALUES (1,'a');` });
const ws = new L.Workspace({ defaultSourceBranch: "main" }); await ws.attachInstance("d", file);
await ws.executeInstance("d", "UPDATE r SET c0='mine' WHERE id=1");
await t("diffRowsUncommitted", () => ws.diff({ includeRows: true, includeUncommitted: true }));
await t("save", () => ws.saveWork("s"));
await t("diffCounts", () => ws.diff());
await t("diffRows", () => ws.diff({ includeRows: true }));
commitOn(file, "main", "UPDATE r SET c0='peer' WHERE id=1");
await t("previewCounts", () => ws.previewMerge());
let pv; await t("previewRows", async () => { pv = await ws.previewMerge({ includeRows: true }); });
await t("readConflicts", () => L.readConflicts(ws, pv));
await t("compareRows", async () => { const c = await L.compareRevisions(file, "main", ws.sandboxBranchName, { includeRows: true }); if (c.tables[0].rowsUnavailable) throw new Error("rowsUnavailable"); });
await t("mergePlan", () => ws.mergeBack({ resolutions: { d: { default: "sandbox" } } }));
await t("destroy", () => ws.destroy({ discard: true }));
console.log(n, JSON.stringify(res));
