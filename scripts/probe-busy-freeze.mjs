// Measures how long mergeBack() blocks the event loop while another process holds the write lock (ISSUE C-8), idle and under
// CPU load. Run it after a driver upgrade (docs/DRIVER-UPGRADE.md) and before changing NATIVE_BUSY_SLICE_MS.
//   npm run build
//   node scripts/probe-busy-freeze.mjs [--rounds=15] [--busy-timeout=1500]
// It reads the built library in dist/ and needs no other package than the installed driver.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "..");
const require = createRequire(import.meta.url);

if (process.argv[2] === "--hold") holdLock(process.argv[3]);
else await main();

/** The other process: takes the write lock on main and keeps it until it is told to stop, or until its parent is gone. */
function holdLock(file) {
  const { DatabaseSync } = require("@dolthub/doltlite");
  const db = new DatabaseSync(file);
  db.exec("BEGIN IMMEDIATE");
  const stop = () => {
    try { db.exec("ROLLBACK"); db.close(); } finally { process.exit(0); }
  };
  process.on("message", stop);
  process.on("disconnect", stop);
  process.send("locked");
}

function option(name, fallback, min, max) {
  const arg = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  if (arg === undefined) return fallback;
  const value = Number(arg.slice(name.length + 3));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

function startPeer(file) {
  return new Promise((resolve, reject) => {
    const child = fork(self, ["--hold", file], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const timer = setTimeout(() => { child.kill(); reject(new Error("The process that holds the lock did not start.")); }, 30_000);
    child.once("message", () => { clearTimeout(timer); resolve(child); });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`The process that holds the lock ended early (exit code ${code}).`)); });
  });
}

/** The longest time between two turns of a 5 ms timer while `work` runs, and how long `work` took. */
async function measure(work) {
  const start = performance.now();
  let last = start;
  let gap = 0;
  const tick = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; };
  const timer = setInterval(tick, 5);
  let error;
  try { await work(); } catch (e) { error = e; }
  clearInterval(timer);
  tick();
  return { gap, waited: performance.now() - start, error };
}

async function series(label, ws, rounds, busyTimeoutMs) {
  const gaps = [];
  const waits = [];
  for (let i = 0; i < rounds; i++) {
    const { gap, waited, error } = await measure(() => ws.mergeBack());
    // without a real wait for the lock the numbers would mean nothing
    const busy = error !== undefined && (error.retryable === true || error.outcomes?.some((o) => o.error?.retryable === true) === true);
    if (!busy) throw error ?? new Error("mergeBack() succeeded although another process should hold the write lock.");
    if (waited < busyTimeoutMs - 100) throw new Error(`mergeBack() gave up after ${Math.round(waited)} ms, before the busy timeout.`);
    gaps.push(gap);
    waits.push(waited);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const ms = (n) => `${Math.round(n)} ms`;
  console.log(`${label.padEnd(30)} worst gap ${ms(sorted.at(-1))}, median of the worst gaps ${ms(sorted[Math.floor(sorted.length / 2)])}, longest mergeBack ${ms(Math.max(...waits))}`);
}

async function main() {
  let dir;
  let ws;
  let peer;
  const workers = [];
  try {
    const rounds = option("rounds", 15, 1, 1000);
    const busyTimeoutMs = option("busy-timeout", 1500, 200, 60_000);
    const unknown = process.argv.slice(2).filter((a) => !/^--(rounds|busy-timeout)=/.test(a));
    if (unknown.length > 0) throw new Error("Unknown argument. Known: --rounds=N, --busy-timeout=MS.");

    const dist = path.join(root, "dist");
    if (!fs.existsSync(path.join(dist, "index.js"))) throw new Error("dist/ is missing: run `npm run build` first.");
    const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
    const { Workspace, createDatabase } = await load("index.js");
    const { NATIVE_BUSY_SLICE_MS } = await load("internal/busy.js");
    const driverIndex = require.resolve("@dolthub/doltlite");
    const driver = JSON.parse(fs.readFileSync(path.join(path.dirname(driverIndex), "package.json"), "utf8")).version;
    const cores = os.availableParallelism();
    const busyThreads = Math.floor(cores / 2);
    console.log(`driver ${driver}, Node ${process.versions.node}, ${process.platform}, ${cores} cores, NATIVE_BUSY_SLICE_MS ${NATIVE_BUSY_SLICE_MS}, busy timeout ${busyTimeoutMs} ms, ${rounds} rounds`);

    dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlw-busy-"));
    const file = await createDatabase(path.join(dir, "probe.db"), { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); INSERT INTO t VALUES (1, 'base');" });
    ws = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs });
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "INSERT INTO t VALUES (2, 'sandbox')");
    await ws.saveWork("probe");

    peer = await startPeer(file);
    await series("idle", ws, rounds, busyTimeoutMs);
    for (let i = 0; i < busyThreads; i++) workers.push(new Worker("for (;;) {}", { eval: true }));
    await series(`CPU load (${busyThreads} busy threads)`, ws, rounds, busyTimeoutMs);
  } catch (e) {
    let text = String(e?.message ?? e);
    for (const [folder, name] of [[dir, "<temp>"], [root, "<repo>"], [os.homedir(), "<home>"]]) if (folder) text = text.replaceAll(folder, name);
    console.error(`probe-busy-freeze failed: ${text}`);
    process.exitCode = 1;
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
    // release the lock first: destroy() writes to the file
    if (peer !== undefined && peer.exitCode === null && peer.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => peer.kill(), 5_000);
        peer.once("exit", () => { clearTimeout(timer); resolve(); });
        if (peer.connected) peer.send("stop");
        else peer.kill();
      });
    }
    try { await ws?.destroy({ discard: true }); } catch { process.exitCode = 1; console.error("The sandbox could not be removed."); }
    if (dir !== undefined) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
      catch { console.error(`The temporary folder ${path.basename(dir)} could not be removed.`); }
    }
  }
}
