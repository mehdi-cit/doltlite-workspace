// Times the library on realistic sizes (docs/LIMITS.md). Every scenario checks its result, so nothing that failed gets a time.
//   npm run bench                     build, then the default sizes (about half a minute)
//   node scripts/bench/run-bench.mjs [--full] [--json]
// --full adds the expensive sizes. --json prints the raw times as JSON instead of the tables.
// It reads the built library in dist/, works in its own temp folder and removes it.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "..", "..");
const require = createRequire(import.meta.url);
const REPEAT = 3;
const COMMITTER = { name: "Bench", email: "bench@example.invalid" };
const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, qty INTEGER NOT NULL, price_cents INTEGER NOT NULL, note TEXT NOT NULL);";
const seed = (rows) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO t SELECT i, 'item ' || i, 'category ' || (i % 20), i % 100, 100 + i % 900, 'synthetic note for item ' || i FROM n;`;

const dist = path.join(root, "dist", "index.js");
let lib;

function check(ok, what) {
  if (!ok) throw new Error(`check failed: ${what}`);
}

// ---- the writer processes ------------------------------------------------------------------------------------------------

const busy = (e) => e?.retryable === true || e?.outcomes?.some((o) => o.error?.retryable === true) === true;

/** One writer: its own sandbox and its own rows. Waits for "go", then saves and merges `cycles` times. */
async function writer({ file, index, cycles, rows }) {
  const ws = new lib.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  await ws.attachInstance("a", file);
  const go = new Promise((resolve) => process.once("message", resolve));
  process.send({ ready: true });
  await go;
  let retries = 0;
  let failures = 0;
  const repeating = async (call) => {
    for (let attempt = 1; ; attempt++) {
      try { return await call(); }
      catch (e) {
        if (!busy(e) || attempt >= 10) { failures++; throw e; }
        retries++;
      }
    }
  };
  const first = index * rows + 1;
  try {
    for (let c = 1; c <= cycles; c++) {
      await repeating(() => ws.executeInstance("a", "UPDATE t SET qty = ? WHERE id BETWEEN ? AND ?", [1000 + c, first, first + rows - 1]));
      await repeating(() => ws.saveWork(`writer ${index} cycle ${c}`));
      await repeating(() => ws.mergeBack());
    }
    await repeating(() => ws.destroy());
  } catch { /* counted in failures; the parent's check of the merged rows fails too */ }
  process.send({ retries, failures }, () => process.exit(0));
}

// ---- measuring -------------------------------------------------------------------------------------------------------------

const results = [];
const times = async (fn) => {
  const start = performance.now();
  const value = await fn();
  return { ms: performance.now() - start, value };
};
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
/** Add one measured line; `samples` are the raw numbers, `unit` what they are. */
function record(group, label, samples, unit = "ms") {
  results.push({ group, label, unit, median: median(samples), samples });
}
const collector = () => {
  const all = new Map();
  return {
    add(label, value, unit = "ms") { (all.get(label) ?? all.set(label, { unit, samples: [] }).get(label)).samples.push(value); },
    async time(label, fn) { const { ms, value } = await times(fn); this.add(label, ms); return value; },
    record(group) { for (const [label, { unit, samples }] of all) record(group, label, samples, unit); }
  };
};
const size = (file) => fs.statSync(file).size;
const MB = 1024 * 1024;

async function onMain(file, sql) {
  const db = new lib.DoltLiteInstance(file, lib.doltliteAdapter, { branch: "main", committer: COMMITTER });
  try { return await db.query(sql); } finally { await db.close(); }
}
const countOnMain = async (file, where) => Number((await onMain(file, `SELECT count(*) AS n FROM t WHERE ${where}`))[0].n);

async function withWorkspace(file, fn) {
  const ws = new lib.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  try {
    await ws.attachInstance("a", file);
    return await fn(ws);
  } finally {
    await ws.destroy({ discard: true });
  }
}

// ---- scenarios -------------------------------------------------------------------------------------------------------------

async function creating(dir, rows) {
  const c = collector();
  for (let i = 0; i < REPEAT; i++) {
    const target = path.join(dir, `create-${rows}-${i}.db`);
    const file = await c.time(`createDatabase with ${rows} rows`, () => lib.createDatabase(target, { schema: SCHEMA + seed(rows), committer: COMMITTER }));
    check(await countOnMain(file, "1") === rows, "seeded rows");
    c.add(`file size with ${rows} rows`, size(file) / MB, "MB");
    fs.rmSync(file);
  }
  c.record("Create and seed");
}

async function calls(dir, base) {
  const c = collector();
  for (let i = 0; i < REPEAT; i++) {
    const file = path.join(dir, `calls-${i}.db`);
    fs.copyFileSync(base, file);
    const ws = new lib.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
    try {
      await c.time("attachInstance", () => ws.attachInstance("a", file));
      await c.time("1,000 x executeInstance (one-row update)", async () => {
        for (let id = 1; id <= 1000; id++) await ws.executeInstance("a", "UPDATE t SET qty = ? WHERE id = ?", [-1, id]);
      });
      const statements = Array.from({ length: 1000 }, (_, k) => ({ sql: "UPDATE t SET qty = ? WHERE id = ?", params: [-2, 1001 + k] }));
      const batch = await c.time("executeBatch of 1,000 one-row updates", () => ws.executeBatch("a", statements));
      check(batch.changes === 1000, "batch changes");
      const [seen] = await ws.queryInstance("a", "SELECT sum(qty = -1) AS single, sum(qty = -2) AS batched FROM t");
      check(Number(seen.single) === 1000 && Number(seen.batched) === 1000, "updated rows");
    } finally {
      await ws.destroy({ discard: true });
    }
  }
  c.record("Calls on a 100,000-row table");
}

async function merging(dir, base, changed) {
  const c = collector();
  const label = `${changed} changed rows`;
  for (let i = 0; i < REPEAT; i++) {
    const file = path.join(dir, `merge-${changed}-${i}.db`);
    fs.copyFileSync(base, file);
    const before = size(file);
    await withWorkspace(file, async (ws) => {
      const update = await c.time(`one executeInstance changing them, ${label}`, () => ws.executeInstance("a", "UPDATE t SET qty = -1 WHERE id <= ?", [changed]));
      check(update.changes === changed, "changed rows");
      const saved = await c.time(`saveWork, ${label}`, () => ws.saveWork("bench"));
      check(saved[0].status === "succeeded", "saved");
      if (changed === 1) return;
      const diff = await c.time(`diff with 100 rows, ${label}`, () => ws.diff({ includeRows: true, limit: 100 }));
      check(diff[0].tables[0].rows.length === Math.min(100, changed), "diff rows");
      const preview = await c.time(`previewMerge, ${label}`, () => ws.previewMerge());
      check(preview.clean === true, "clean preview");
      await c.time(`mergeBack, ${label}`, () => ws.mergeBack());
    });
    if (changed === 1) continue;
    check(await countOnMain(file, "qty = -1") === changed, "merged rows");
    c.add(`file growth by save and merge, ${label}`, (size(file) - before) / MB, "MB");
    await lib.compactDatabase(file);
    c.add(`the same after compactDatabase, ${label}`, (size(file) - before) / MB, "MB");
    check(await countOnMain(file, "qty = -1") === changed, "merged rows after compaction");
  }
  c.record("Save, review, merge (100,000-row table)");
}

async function conflicting(dir, base, rows) {
  const c = collector();
  const label = `${rows} conflicting rows`;
  for (let i = 0; i < REPEAT; i++) {
    const file = path.join(dir, `conflict-${rows}-${i}.db`);
    fs.copyFileSync(base, file);
    await withWorkspace(file, async (ws) => {
      await ws.executeInstance("a", "UPDATE t SET qty = -1 WHERE id <= ?", [rows]);
      await ws.saveWork("mine");
      const peer = new lib.DoltLiteInstance(file, lib.doltliteAdapter, { branch: "main", committer: COMMITTER });
      try {
        await peer.execute("UPDATE t SET qty = -2, note = 'changed by the peer' WHERE id <= ?", [rows]);
        await peer.add();
        await peer.commit("peer");
      } finally {
        await peer.close();
      }
      const preview = await c.time(`previewMerge with rows, ${label}`, () => ws.previewMerge({ includeRows: true, rowLimit: Math.max(1000, rows) }));
      const conflicts = await c.time(`readConflicts, ${label}`, () => lib.readConflicts(ws, preview));
      check(conflicts.length === rows, "conflicts read");
      const decisions = conflicts.map((x) => ({ conflictId: x.conflictId, take: "columns", columns: { qty: "sandbox" } }));
      await c.time(`resolveConflicts per column and merge, ${label}`, () => lib.resolveConflicts(ws, conflicts, decisions));
    });
    check(await countOnMain(file, "qty = -1 AND note = 'changed by the peer'") === rows, "resolved rows");
  }
  c.record("Conflicts (100,000-row table)");
}

async function sandboxes(dir, count) {
  const c = collector();
  const original = await lib.createDatabase(path.join(dir, `sandboxes-${count}.db`), { schema: SCHEMA + seed(1000), committer: COMMITTER });
  const start = size(original);
  for (let i = 0; i < count; i++) {
    const ws = new lib.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
    await ws.attachInstance("a", original);
    await ws.close(); // keeps the sandbox: a leftover
  }
  const grown = size(original);
  for (let i = 0; i < REPEAT; i++) {
    const file = path.join(dir, `sandboxes-${count}-${i}.db`);
    fs.copyFileSync(original, file);
    const listed = await c.time(`listSandboxes, ${count} leftovers`, () => lib.listSandboxes(file));
    check(listed.length === count, "listed sandboxes");
    const deleted = await c.time(`deleteSandboxes, ${count} leftovers`, () => lib.deleteSandboxes(file, listed.map((s) => s.name)));
    check(deleted.every((d) => d.status === "deleted") && (await lib.listSandboxes(file)).length === 0, "deleted sandboxes");
    c.add(`file size after deleting them, ${count} leftovers`, size(file) / MB, "MB");
    await c.time(`compactDatabase, ${count} leftovers`, () => lib.compactDatabase(file));
    c.add(`file size after compaction, ${count} leftovers`, size(file) / MB, "MB");
    check(await countOnMain(file, "1") === 1000, "rows after compaction");
    await oneRequest(c, original, path.join(dir, `sandboxes-${count}-request-${i}.db`), count);
    fs.rmSync(file);
  }
  record("Leftover sandboxes (1,000-row table)", `file size before them, ${count} leftovers`, [start / MB], "MB");
  record("Leftover sandboxes (1,000-row table)", `file size with them, ${count} leftovers`, [grown / MB], "MB");
  c.record("Leftover sandboxes (1,000-row table)");
  fs.rmSync(original);
}

/** What one request costs while the leftovers are there: attach, one insert, save, merge, destroy. */
async function oneRequest(c, original, file, count) {
  fs.copyFileSync(original, file);
  const before = size(file);
  await c.time(`one request (attach to destroy), ${count} leftovers`, () => withWorkspace(file, async (ws) => {
    await ws.executeInstance("a", "UPDATE t SET qty = -1 WHERE id = 1");
    await ws.saveWork("request");
    await ws.mergeBack();
  }));
  c.add(`file growth of that request, ${count} leftovers`, (size(file) - before) / MB, "MB");
  check(await countOnMain(file, "qty = -1") === 1, "the request is merged");
  fs.rmSync(file);
}

function startWriter(job, children) {
  const child = fork(self, ["--writer", JSON.stringify(job)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.add(child);
  const next = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("a writer process did not answer")), 120_000);
    const ended = (code) => { clearTimeout(timer); reject(new Error(`a writer process ended early (exit code ${code})`)); };
    child.once("exit", ended);
    child.once("message", (message) => { clearTimeout(timer); child.off("exit", ended); resolve(message); });
  });
  return { child, next, ready: next() };
}

async function writers(dir, base, count, children) {
  const c = collector();
  const cycles = 5;
  const rows = 10;
  const label = `${count} processes`;
  for (let i = 0; i < REPEAT; i++) {
    const file = path.join(dir, `writers-${count}-${i}.db`);
    fs.copyFileSync(base, file);
    const started = [];
    for (let index = 0; index < count; index++) {
      const w = startWriter({ file, index, cycles, rows }, children);
      await w.ready; // one after the other: the attach is not part of the time
      started.push(w);
    }
    const { ms, value } = await times(() => {
      const answers = started.map((w) => w.next());
      for (const w of started) w.child.send("go");
      return Promise.all(answers);
    });
    check(value.every((a) => a.failures === 0), "a writer gave up");
    check(await countOnMain(file, `qty = ${1000 + cycles}`) === count * rows, "every writer's rows are merged");
    c.add(`all done, ${label} x ${cycles} save and merge`, ms);
    c.add(`busy errors repeated by the application, ${label}`, value.reduce((sum, a) => sum + a.retries, 0), "count");
    fs.rmSync(file);
  }
  c.record("Several writing processes, one file (100,000-row table)");
}

// ---- the run ---------------------------------------------------------------------------------------------------------------

const format = (value, unit) => unit === "count" ? String(value) : unit === "MB" ? `${value.toFixed(Math.abs(value) < 10 ? 2 : 0)} MB` : value < 10 ? `${value.toFixed(1)} ms` : value < 10_000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;

function environment() {
  const driverIndex = require.resolve("@dolthub/doltlite");
  return {
    date: new Date().toISOString().slice(0, 10),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: `${os.cpus()[0]?.model.trim() ?? "unknown"}, ${os.availableParallelism()} logical processors`,
    memory: `${Math.round(os.totalmem() / 1024 ** 3)} GB`,
    node: process.versions.node,
    driver: JSON.parse(fs.readFileSync(path.join(path.dirname(driverIndex), "package.json"), "utf8")).version
  };
}

async function main() {
  const args = process.argv.slice(2);
  const full = args.includes("--full");
  const json = args.includes("--json");
  const children = new Set();
  let dir;
  const cleanUp = () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    if (dir !== undefined) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
      catch { console.error(`The temporary folder ${path.basename(dir)} could not be removed.`); }
    }
  };
  process.once("SIGINT", () => { cleanUp(); process.exit(130); });
  const started = performance.now();
  try {
    if (args.some((a) => a !== "--full" && a !== "--json")) throw new Error("Unknown argument. Known: --full, --json.");
    const env = environment();
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dlw-bench-")));
    const step = (what) => console.error(`... ${what}`);
    const base = await lib.createDatabase(path.join(dir, "base.db"), { schema: SCHEMA + seed(100_000), committer: COMMITTER });

    step("create and seed");
    for (const rows of full ? [1000, 10_000, 100_000, 1_000_000] : [1000, 10_000, 100_000]) await creating(dir, rows);
    step("calls");
    await calls(dir, base);
    step("save, review, merge");
    for (const changed of full ? [1, 100, 10_000, 100_000] : [1, 100, 10_000]) await merging(dir, base, changed);
    step("conflicts");
    for (const rows of full ? [10, 1000, 10_000] : [10, 1000]) await conflicting(dir, base, rows);
    step("leftover sandboxes");
    for (const count of full ? [10, 100, 1000] : [10, 100]) await sandboxes(dir, count);
    step("writing processes");
    for (const count of full ? [2, 4, 8, 12] : [2, 4]) await writers(dir, base, count, children);

    const seconds = Math.round((performance.now() - started) / 1000);
    if (json) console.log(JSON.stringify({ environment: env, full, seconds, results }, null, 2));
    else {
      console.log(Object.entries(env).map(([k, v]) => `${k}: ${v}`).join("\n"));
      let group;
      for (const r of results) {
        if (r.group !== group) console.log(`\n### ${(group = r.group)}\n\n| What | Median of ${REPEAT} |\n|---|---|`);
        console.log(`| ${r.label} | ${format(r.median, r.unit)} |`);
      }
      console.log(`\nrun time: ${seconds} s`);
    }
  } catch (e) {
    let text = String(e?.message ?? e);
    for (const [folder, name] of [[dir, "<temp>"], [root, "<repo>"], [os.homedir(), "<home>"]]) if (folder) text = text.replaceAll(folder, name);
    console.error(`benchmark failed: ${text}`);
    process.exitCode = 1;
  } finally {
    cleanUp();
  }
}

if (!fs.existsSync(dist)) {
  console.error("dist/ is missing: run `npm run build` first.");
  process.exitCode = 1;
} else {
  lib = await import(pathToFileURL(dist).href);
  if (process.argv[2] === "--writer") await writer(JSON.parse(process.argv[3]));
  else await main();
}
