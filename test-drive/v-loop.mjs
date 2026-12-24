// Verification of i-1: how long is the event loop blocked by ONE unit of work, and by N started together in one process?
import path from "node:path"; import { L, tempDir } from "./lib.mjs";
const f = path.join(tempDir(), "a.db"); await L.createDatabase(f, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v)" });
let steps = [], cur; const unit = async (i) => { const ws = new L.Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 60000 }); const t = async (n, p) => { const s = performance.now(); const r = await p(); if (steps) steps.push([n, performance.now() - s]); return r; };
  await t("attach", () => ws.attachInstance("a", f)); await t("insert", () => ws.executeInstance("a", "INSERT INTO t VALUES (?, 1)", [i])); await t("save", () => ws.saveWork("s")); await t("merge", () => ws.mergeBack()); await t("destroy", () => ws.destroy()); };
let last = performance.now(), gaps = []; const tick = setInterval(() => { const n = performance.now(); gaps.push(n - last); last = n; }, 5);
let id = 1; const measure = async (label, n, yielding) => { await new Promise((r) => setTimeout(r, 50)); gaps = []; last = performance.now(); const t0 = performance.now();
  await Promise.all(Array.from({ length: n }, () => unit(id++))); const total = performance.now() - t0; await new Promise((r) => setTimeout(r, 30)); console.log(label, "total", Math.round(total), "ms, longest block", Math.round(Math.max(...gaps)), "ms, timer turns", gaps.length); };
await measure("warm-up", 1); steps = []; await measure("1 unit", 1); console.log(steps.map(([n, t]) => `${n} ${Math.round(t)}`).join(", ")); steps = null;
for (const n of [5, 10, 30]) await measure(`${n} units together`, n); clearInterval(tick);
