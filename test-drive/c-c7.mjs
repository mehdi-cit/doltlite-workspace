// C7 parent: a slow reader in another process while this process merges. args: holdMs mode(tx|iterate) files
import { L, tempDir, raw, checkFile, run, same, assert, sleep } from "./lib.mjs";
import { out } from "./c-lib.mjs";
const hold = Number(process.argv[2]), mode = process.argv[3], nf = Number(process.argv[4]);
const dir = tempDir("c7"), ids = ["a", "b", "c"].slice(0, nf), F = Object.fromEntries(ids.map((k) => [k, `${dir}/${k}.db`]));
for (const k of ids) await L.createDatabase(F[k], { schema: "CREATE TABLE r(id INTEGER PRIMARY KEY, n INTEGER); WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x WHERE i<20000) INSERT INTO r SELECT i,1 FROM x;" });
const ws = new L.Workspace({ defaultSourceBranch: "main" }); for (const k of ids) await ws.attachInstance(k, F[k]);
for (const k of ids) await ws.executeInstance(k, "UPDATE r SET n = n + 1 WHERE id <= 10");
await ws.saveWork("first");
const readerFile = F[ids[Math.min(1, nf - 1)]];
const reader = run(new URL("./c-c7r.mjs", import.meta.url).pathname.slice(1), [readerFile, hold, mode], { timeoutMs: hold + 60_000 });
await new Promise((r) => reader.child.stdout.once("data", r));
const t0 = Date.now(), log = [];
async function call(name, fn) {
  for (let a = 1; ; a++) {
    const t = Date.now();
    try { const v = await fn(); log.push({ name, a, at: t - t0, ms: Date.now() - t, ok: true }); return v; }
    catch (e) {
      const retryable = e?.retryable === true || e?.outcomes?.some((o) => o.error?.retryable);
      log.push({ name, a, at: t - t0, ms: Date.now() - t, code: e.code ?? e.constructor.name, retryable, partial: e.partial, msg: String(e.message).slice(0, 200), outcomes: e.outcomes?.map((o) => `${o.instanceId}:${o.status}`).join(), main: ids.map((k) => raw(F[k], "SELECT sum(n) s FROM r", [], { readOnly: true })[0].s).join(), dirty: ids.map((k) => raw(F[k], "SELECT count(*) n FROM dolt_status")[0].n).join() });
      if (!retryable || a > 30) throw e; await sleep(500);
    }
  }
}
let failure;
try {
  await call("merge", () => ws.mergeBack());
  await call("edit2", async () => { for (const k of ids) await ws.executeInstance(k, "UPDATE r SET n = n + 1 WHERE id > 19990"); });
  await call("save2", () => ws.saveWork("second"));
  await call("merge2", () => ws.mergeBack());
  await call("attach2", async () => { const w = new L.Workspace({ defaultSourceBranch: "main" }); for (const k of ids) await w.attachInstance(k, F[k]); await w.destroy(); });
  await call("sync", () => ws.syncFromSource());
} catch (e) { failure = String(e.message).slice(0, 300); }
const rd = await reader.done; assert(rd.code === 0, "reader " + rd.err.slice(-500));
const reading = JSON.parse(rd.out.split("RESULT ")[1]);
if (failure) { await ws.mergeBack(); }
await ws.destroy({ discard: true });
const want = 20000 + 10 + 10 + Number(process.env.BREAK ?? 0);
console.log("RESULT " + JSON.stringify({ hold, mode, nf, readerFirst: reading.first, readerAgain: reading.again, failure, log }));
for (const k of ids) { same(raw(F[k], "SELECT sum(n) s FROM r")[0].s, want, "content " + k); same(checkFile(F[k]), [], "I1 I2 " + k); }
if (mode === "tx") same(reading.again, reading.first, "reader snapshot stable");
