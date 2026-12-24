// node g-set.mjs <folder> <set e.g. 123> <rounds> <startAt>: one workspace of G4 in its own process. Prints one JSON line.
import path from "node:path";
import { L, retry, sleep } from "./lib.mjs";
const [dir, set, rounds, startAt] = process.argv.slice(2);
const ids = [...set].map(Number);
const ws = new L.Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 5000 });
// different spellings of the same paths: the library must still take its locks in one order
for (const i of ids) await retry(() => ws.attachInstance(`f${i}`, set.length === 3 || set === "41" ? path.join(dir, `f${i}.db`) : path.join(dir.toUpperCase(), `F${i}.DB`)));
const stats = { merges: 0, syncs: 0, attempts: 0, slowest: 0, errors: {} };
await sleep(Math.max(0, Number(startAt) - Date.now()));
for (let n = 0; n < Number(rounds); n++) {
  for (const i of ids) await retry(() => ws.executeInstance(`f${i}`, "INSERT INTO t VALUES (?, ?, ?)", [`${set}-${n}`, set, n]));
  await retry(() => ws.saveWork(`round ${n}`));
  const t0 = Date.now();
  const merge = await retry(async () => { try { return await ws.mergeBack(); } catch (e) { const k = e.code ?? L.refusalOf(e) + (e.outcomes?.some((o) => o.error?.retryable) ? " retryable" : ""); stats.errors[k] = (stats.errors[k] ?? 0) + 1; throw e; } });
  stats.merges++; stats.attempts += merge.attempts; stats.slowest = Math.max(stats.slowest, Date.now() - t0);
  if (n % 10 === 8) { /* never after the last merge: a sync alone leaves an "unmerged" commit (issue G-1) */ await retry(() => ws.syncFromSource()); stats.syncs++; }
}
await retry(() => ws.destroy());
console.log(JSON.stringify(stats));
process.exit(0);
