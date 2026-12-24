// Process agent of F3: edits its own 50 rows of main through sandboxes, one merge per round.
// Usage: node f-worker.mjs <file> <workerIndex 0..2> <rounds>
import { L, retry } from "./lib.mjs";
import { COMMITTER } from "./f-helpers.mjs";

const [file, w, rounds] = process.argv.slice(2);
const lo = Number(w) * 100 + 1, hi = lo + 49;
let retries = 0;
try {
  for (let r = 1; r <= Number(rounds); r++) {
    const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
    const a = await retry(() => ws.attachInstance("catalog", file));
    retries += a.attempts - 1;
    await ws.executeInstance("catalog", "UPDATE products SET name = ? WHERE id BETWEEN ? AND ?", [`w${w}-r${r}`, lo, hi]);
    await ws.saveWork(`worker ${w} round ${r}`);
    const m = await retry(() => ws.mergeBack());
    retries += m.attempts - 1;
    await retry(() => ws.destroy());
  }
  console.log(JSON.stringify({ ok: true, worker: Number(w), retries }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, worker: Number(w), code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 300) }));
  process.exitCode = 1;
}
