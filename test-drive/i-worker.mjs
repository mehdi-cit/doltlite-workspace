// Helper of I4 (tester T4): a worker thread that merges rounds of rows into one file, or one heavy import.
import { parentPort, workerData } from "node:worker_threads";
import * as L from "../dist/index.js";

const { file, id, rounds, perRound } = workerData;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let merges = 0, retries = 0, rows = 0;
for (let r = 0; r < rounds; r++) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: { name: `worker ${id}`, email: `w${id}@example.invalid` } });
  try {
    await ws.attachInstance("log", file);
    const batch = Array.from({ length: perRound }, (_, s) => ({ sql: "INSERT INTO log(id, worker, seq) VALUES (?, ?, ?)", params: [id * 1_000_000 + r * perRound + s, id, r * perRound + s] }));
    await ws.executeBatch("log", batch);
    rows += perRound;
    await ws.saveWork(`worker ${id} round ${r}`);
    for (;;) {
      try { await ws.mergeBack(); merges++; break; }
      catch (e) {
        if (e?.retryable !== true) throw e;
        retries++;
        await sleep(5 + Math.random() * 30);
      }
    }
    await ws.destroy();
  } catch (e) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    parentPort.postMessage({ id, error: { code: e?.code ?? null, retryable: e?.retryable ?? null, message: String(e?.message ?? e).slice(0, 200) } });
    process.exit(0);
  }
}
parentPort.postMessage({ id, merges, retries, rows });
