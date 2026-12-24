// C6 writer process. args: file proc rounds
import { L, sleep, rng } from "./lib.mjs";
const [file, P, R] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])], r = rng(600 + P);
const stats = { done: [], busy: {}, hard: [], maxCallMs: {}, maxAttempts: {}, worstRoundMs: 0 };
async function step(name, fn) {
  for (let a = 1; ; a++) {
    const t = performance.now();
    try { const v = await fn(); return v; }
    catch (e) {
      const retryable = e?.retryable === true || e?.outcomes?.some((o) => o.error?.retryable);
      if (!retryable) { stats.hard.push(`${name}: ${e.code ?? ""} ${String(e.message).slice(0, 300)}`); throw e; }
      stats.busy[name] = (stats.busy[name] ?? 0) + 1; stats.maxAttempts[name] = Math.max(stats.maxAttempts[name] ?? 1, a + 1);
      if (a > 200) { stats.hard.push(`${name}: gave up`); throw e; }
      await sleep(10 + r.int(50));
    } finally { stats.maxCallMs[name] = Math.max(stats.maxCallMs[name] ?? 0, Math.round(performance.now() - t)); }
  }
}
process.stdout.write("READY\n"); await new Promise((res) => setTimeout(res, Math.max(0, Number(process.env.START) - Date.now())));
for (let i = 1; i <= R; i++) {
  const ws = new L.Workspace({ defaultSourceBranch: "main" }), t = performance.now();
  try {
    await step("attach", () => ws.attachInstance("d", file));
    await step("insert", () => ws.executeInstance("d", "INSERT INTO r(id, proc) VALUES (?, ?)", [P * 1000 + i, P]));
    await step("update", () => ws.executeInstance("d", "UPDATE counter SET n = n + 1 WHERE id = ?", [P]));
    await step("save", () => ws.saveWork(`p${P} r${i}`));
    await step("merge", () => ws.mergeBack());
    stats.done.push(P * 1000 + i);
    await step("destroy", () => ws.destroy());
  } catch (e) { stats.hard.push(`round ${i} abandoned: ${e.message.slice(0, 200)}`); try { await ws.close(); } catch {} }
  stats.worstRoundMs = Math.max(stats.worstRoundMs, Math.round(performance.now() - t));
}
console.log("RESULT " + JSON.stringify(stats));
