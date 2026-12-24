// C4 child: endurance. args: minutes seed
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { L, tempDir, raw, commitOn, checkFile, assert, same, rng, sleep } from "./lib.mjs";
import { gc, mb, out } from "./c-lib.mjs";
const minutes = Number(process.argv[2]), seed = Number(process.argv[3] ?? 4), r = rng(seed), BREAK = process.env.BREAK;
const dir = tempDir("c4"), F = { a: `${dir}/a.db`, b: `${dir}/b.db` }, N = 2000;
const model = { a: new Map(), b: new Map() };
for (const k of ["a", "b"]) { await L.createDatabase(F[k], { schema: `CREATE TABLE r(id INTEGER PRIMARY KEY, v INTEGER NOT NULL CHECK(v>=0), s TEXT NOT NULL); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${N}) INSERT INTO r SELECT i,0,'x' FROM n;` }); for (let i = 1; i <= N; i++) model[k].set(i, 0); }
fs.writeFileSync(`${dir}/text.db`, "not a database");
const WS = (name) => new L.Workspace({ defaultSourceBranch: "main", ...(name ? { sandboxBranchName: name } : {}) });
const counts = {}, leaked = [];
let seq = 0;
const expectFail = async (p, what, code) => { let e; try { await p; } catch (x) { e = x; } assert(e, `${what} should fail`); if (code) assert(e.code === code, `${what}: ${e.code} ${e.message}`); return e; };
async function open(name) { const ws = WS(name); const ids = r.chance(0.5) ? ["a", "b"] : [r.pick(["a", "b"])]; for (const k of ids) await ws.attachInstance(k, F[k]); return { ws, ids }; }
// every workspace owns a distinct id band so that two concurrent ones never conflict
async function edit(ws, ids, band = r.int(2)) { const ch = []; for (const k of ids) { const stmts = []; for (let i = 0; i < 1 + r.int(20); i++) { const id = band * 1000 + 1 + r.int(1000), v = ++seq; stmts.push({ sql: "UPDATE r SET v=?, s=? WHERE id=?", params: [v, "y".repeat(r.int(100)), id] }); ch.push([k, id, v]); } await ws.executeBatch(k, stmts); } return ch; }
const apply = (ch) => { for (const [k, id, v] of ch) model[k].set(id, v); };
const kinds = {
  async normal() { const { ws, ids } = await open(); const ch = await edit(ws, ids); await ws.saveWork("n"); if (r.chance(0.3)) { await ws.diff({ includeRows: true, limit: 20 }); await ws.status(); await ws.log({ limit: 3 }); assert((await ws.previewMerge()).clean, "clean"); } await ws.mergeBack(); apply(ch); await ws.destroy(); },
  async discard() { const { ws, ids } = await open(); await edit(ws, ids); if (r.chance(0.5)) await ws.saveWork("d"); await expectFail(ws.destroy(), "destroy unmerged"); await ws.destroy({ discard: true }); },
  async sqlErrors() { const { ws, ids } = await open(); const k = ids[0]; await expectFail(ws.executeInstance(k, "BEGIN"), "begin"); await expectFail(ws.executeInstance(k, "SELECT dolt_checkout('main')"), "checkout"); await expectFail(ws.executeInstance(k, "UPDATE nope SET x=1"), "bad sql"); await expectFail(ws.queryInstance(k, "SELEC"), "syntax"); await expectFail(ws.executeBatch(k, [{ sql: "UPDATE r SET v=1 WHERE id=1" }, { sql: "UPDATE r SET v=-1 WHERE id=2" }]), "check"); same((await ws.status()).flatMap((s) => s.uncommitted), [], "batch rolled back"); await ws.destroy(); },
  async conflict() { const ws = WS(); await ws.attachInstance("a", F.a); const id = 1 + r.int(N), mine = ++seq, theirs = ++seq; await ws.executeInstance("a", "UPDATE r SET v=? WHERE id=?", [mine, id]); await ws.saveWork("c"); commitOn(F.a, "main", `UPDATE r SET v=${theirs} WHERE id=${id}`); model.a.set(id, theirs); const e = await expectFail(ws.mergeBack(), "conflict merge"); same(L.refusalOf(e), "conflicts", "refusal"); await L.readConflicts(ws, await ws.previewMerge({ includeRows: true })); await expectFail(ws.syncFromSource(), "conflict sync");
    const w = r.int(3); if (w === 0) { await ws.mergeBack({ resolutions: { a: { default: "sandbox" } } }); model.a.set(id, mine); await ws.destroy(); } else if (w === 1) { await ws.syncFromSource({ resolutions: { a: { default: "source" } } }); await ws.mergeBack(); await ws.destroy({ discard: true }); } else await ws.destroy({ discard: true }); },
  async validate() { const { ws, ids } = await open(); const ch = await edit(ws, ids); await ws.saveWork("v"); const w = r.int(4);
    if (w === 0) await expectFail(ws.mergeBack({ validate: async () => ["no"] }), "rule");
    if (w === 1) await expectFail(ws.mergeBack({ validate: async () => { throw new Error("boom"); } }), "throwing rule");
    if (w === 2) { const e = await expectFail(ws.mergeBack({ validate: async () => { await sleep(60); return []; }, validateTimeoutMs: 10 }), "timeout"); same(e.timedOut, true, "timedOut"); }
    if (w === 3) await expectFail(ws.mergeBack({ validate: () => new Promise(() => {}), validateTimeoutMs: 5 }), "never");
    if (r.chance(0.5)) { await ws.mergeBack({ validate: async (view) => { await view.query(ids[0], "SELECT count(*) FROM r"); return []; }, validateTimeoutMs: 60_000 }); apply(ch); await ws.destroy(); } else await ws.destroy({ discard: true }); },
  async fault() { const ws = WS(); await ws.attachInstance("a", F.a); await ws.attachInstance("b", F.b); const ch = await edit(ws, ["a", "b"]); await ws.saveWork("f"); const point = r.pick(["beforeCommit:b", "beforeCommit:a", "afterPrepare:a", "afterCommit:a"]); L.setFaultHook(ws, (p) => { if (p === point) throw new Error("injected"); }); await expectFail(ws.mergeBack(), "fault " + point); L.setFaultHook(ws, undefined); await ws.mergeBack(); apply(ch); await ws.destroy(); },
  async resume() { const name = `ws-res${++seq}`; const { ws, ids } = await open(name); const ch = await edit(ws, ids); if (r.chance(0.5)) await ws.saveWork("r"); await ws.close(); const w2 = WS(name); for (const k of ids) await w2.attachInstance(k, F[k], { resume: true }); await w2.saveWork("r2"); await w2.mergeBack(); apply(ch); await w2.destroy(); },
  async attachErrors() { const ws = WS(`ws-dup${++seq}`); await ws.attachInstance("a", F.a); await expectFail(ws.attachInstance("z", `${dir}/none.db`), "missing", "FILE_NOT_FOUND"); await expectFail(ws.attachInstance("t", `${dir}/text.db`), "text", "NOT_A_DOLTLITE_DATABASE"); const w2 = WS(ws.sandboxBranchName); await expectFail(w2.attachInstance("a", F.a), "exists", "SANDBOX_EXISTS"); await w2.close(); const w3 = WS("ws-ghost"); await expectFail(w3.attachInstance("a", F.a, { resume: true }), "ghost", "SANDBOX_MISSING"); await expectFail(L.createDatabase(F.a), "create", "FILE_EXISTS"); await ws.destroy(); },
  async twoAtOnce() { const x = await open(), y = await open(); const cx = await edit(x.ws, x.ids, 0), cy = await edit(y.ws, y.ids, 1); await Promise.all([x.ws.saveWork("x"), y.ws.saveWork("y")]); await Promise.all([x.ws.mergeBack(), y.ws.mergeBack()]); apply(cx); apply(cy); await Promise.all([x.ws.destroy(), y.ws.destroy()]); },
  async housekeeping() { const k = r.pick(["a", "b"]), b = `br${++seq}`; await L.createBranch(F[k], b, { from: "main" }); await L.listBranches(F[k]); await L.compareRevisions(F[k], "main", b, { includeRows: true }); await L.deleteBranch(F[k], b); await L.listDatabases(dir); await L.listSandboxes(F[k]); const db = new L.DoltLiteInstance(F[k], L.doltliteAdapter, { branch: "main" }); try { await db.query("SELECT count(*) FROM r"); } finally { await db.close(); } if (BREAK === "leak") leaked.push(new L.DoltLiteInstance(F[k], L.doltliteAdapter, { branch: "main" }), await leakOne(F[k])); }
};
async function leakOne(f) { const db = new L.DoltLiteInstance(f, L.doltliteAdapter, { branch: "main" }); await db.query("SELECT 1"); return db; }
const names = Object.keys(kinds), t0 = Date.now(), samples = [], compactions = [];
let iter = 0, lastSample = 0, lastCompact = Date.now();
async function sample() { gc(); gc(); const m = process.memoryUsage(); const h = Number((await promisify(execFile)("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${process.pid}).HandleCount`])).stdout); const s = { sec: Math.round((Date.now() - t0) / 1000), iter, rss: mb(m.rss), heap: mb(m.heapUsed), ext: mb(m.external), handles: h, a: mb(fs.statSync(F.a).size), b: mb(fs.statSync(F.b).size) }; samples.push(s); console.log("SAMPLE " + JSON.stringify(s)); }
while (Date.now() - t0 < minutes * 60_000) {
  if (Date.now() - lastSample >= 10_000) { lastSample = Date.now(); await sample(); }
  if (Date.now() - lastCompact >= 75_000) { lastCompact = Date.now(); for (const k of ["a", "b"]) { const before = mb(fs.statSync(F[k]).size), t = Date.now(); await L.compactDatabase(F[k]); compactions.push({ iter, k, before, after: mb(fs.statSync(F[k]).size), ms: Date.now() - t }); } console.log("COMPACT " + JSON.stringify(compactions.slice(-2))); }
  const name = r.pick(names); counts[name] = (counts[name] ?? 0) + 1;
  try { await kinds[name](); } catch (e) { console.log(`FAIL seed=${seed} iter=${iter} kind=${name}: ${e.stack}`); throw e; }
  iter++;
}
await sample();
for (const k of ["a", "b"]) { await L.compactDatabase(F[k]); if (BREAK === "model") model[k].set(7, -5); const got = raw(F[k], "SELECT id, v FROM r ORDER BY id"); same(got.filter((x) => model[k].get(x.id) !== x.v).slice(0, 5), [], `content of ${k}`); same(got.length, N, "rows"); same(checkFile(F[k]), [], "I1 I2"); }
out({ iter, counts, compactions: compactions.length, commitsA: raw(F.a, "SELECT count(*) n FROM dolt_log")[0].n });
