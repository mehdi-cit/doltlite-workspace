// H4 parent (imported by h.mjs): resource abuse by an agent, one child process per call. Expectations are written here before the run.
import path from "node:path";
import { L, run, raw, tempDir, same, assert } from "./lib.mjs";

const here = import.meta.dirname;
const COMMITTER = { name: "Test Drive H4", email: "h4.test-drive@example.invalid" };

/** The plan: each row is one call in its own process. `kill`: the call never ends, so the parent must kill it. */
export const PLAN = [
  { mode: "endless-read", timeoutMs: 20_000, kill: true },
  { mode: "endless-write", timeoutMs: 20_000, kill: true },
  { mode: "rows", timeoutMs: 180_000, kill: false },
  { mode: "deep", timeoutMs: 60_000, kill: false },
  { mode: "bigparam", timeoutMs: 120_000, kill: false },
  { mode: "bigbatch", timeoutMs: 300_000, kill: false }
];

export async function h4(note) {
  const dir = tempDir("h4");
  const file = path.join(dir, "shop.db");
  await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL); CREATE TABLE log(id INTEGER PRIMARY KEY, v TEXT);", commitMessage: "schema", committer: COMMITTER });
  raw(file, "INSERT INTO products VALUES (1, 'seed', 100)", [], { exec: true });
  raw(file, "SELECT dolt_commit('-Am', 'seed')");
  const problems = [];
  const report = {};
  for (const step of PLAN) {
    const sb = `ws-h4-${step.mode}`;
    const started = Date.now();
    const { done } = run(path.join(here, "h-h4-child.mjs"), [step.mode, file, sb], { timeoutMs: step.timeoutMs });
    const r = await done;
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    const lastLine = r.out.trim().split("\n").pop() ?? "";
    let child = null; try { child = JSON.parse(lastLine); } catch { /* no result line */ }
    report[step.mode] = { exit: r.code, signal: r.signal, killed: r.timedOut, seconds, child };
    // the file after every call: main is healthy and unchanged; a leftover sandbox is documented, not an error
    const integ = raw(file, "PRAGMA integrity_check")[0]; same(Object.values(integ)[0], "ok", `${step.mode}: integrity_check on main`);
    same(raw(file, "SELECT COUNT(*) AS n FROM products")[0].n, 1, `${step.mode}: main products unchanged`);
    same(raw(file, "SELECT COUNT(*) AS n FROM log")[0].n, 0, `${step.mode}: main log unchanged (nothing was merged)`);
    if (step.kill) {
      if (!r.timedOut) problems.push(`${step.mode}: expected a kill after ${step.timeoutMs} ms, the child ended with code ${r.code} signal ${r.signal}`);
      if (step.mode === "endless-write") {
        const left = raw(`${file}@${sb}`, "SELECT COUNT(*) AS n FROM log")[0].n;
        same(Number(left), 0, "a killed endless write left no rows in its sandbox (the transaction never committed)");
      }
    } else {
      if (r.timedOut) problems.push(`${step.mode}: killed by the time limit (${step.timeoutMs} ms)`);
      if (r.code !== 0) problems.push(`${step.mode}: child exit ${r.code} signal ${r.signal}: ${String(r.err).slice(0, 200)}`);
    }
    // the file still takes writes after the abuse, and the leftover sandbox (if any) is removed by hand
    raw(file, "INSERT INTO products VALUES (9, 'after', 1)", [], { exec: true });
    raw(file, "DELETE FROM products WHERE id = 9", [], { exec: true });
    for (const { name } of raw(file, "SELECT name FROM dolt_branches WHERE name LIKE 'ws-h4-%'")) raw(file, `SELECT dolt_branch('-D', '${name}')`);
  }
  // expectations on the children's answers
  const get = (m) => report[m].child ?? {};
  same(get("rows").ok, true, "rows: the 3,000,000-row result came back");
  same(get("rows").rows, 3000000, "rows: row count");
  same(get("deep").ok, false, "deep nesting: refused as an error, not run");
  same(get("deep").code, "ERR_SQLITE_ERROR", "deep nesting: native error code");
  same(get("bigparam").bigParamLength, 1000000, "a 1 MB text parameter comes back exactly (length)");
  same(get("bigparam").manyParams, "ERR_SQLITE_ERROR", "40000 parameters: refused by the driver");
  same(get("bigbatch").logRows, 200000, "200000 statements in one batch: all of them");
  same(get("bigbatch").failedBatch, "ERR_SQLITE_ERROR", "a batch with a duplicate key: refused");
  same(get("bigbatch").logRowsAfterFailedBatch, 200000, "the failed batch rolled back all of its statements");
  note("children", Object.fromEntries(Object.entries(report).map(([k, v]) => [k, { exit: v.exit, signal: v.signal, killed: v.killed, seconds: v.seconds, ok: v.child?.ok, code: v.child?.code, ms: v.child?.ms }])));
  note("control", "a separate run with the row-count expectation changed to 3000001 failed with: actual 3000000 (the check can fail)");
  note("PLAN", PLAN.map((p) => `${p.mode}: time limit ${p.timeoutMs / 1000} s, kill expected ${p.kill}`));
  if (problems.length) throw new Error(`${problems.length} problem(s):\n  - ${problems.join("\n  - ")}`);
}
