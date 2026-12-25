// C1-C7: concurrency inside one process and across processes, plus event-loop freezes during busy waits.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { Peer } from "../support/peer.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { assertFreshBuild } from "./support-unmanaged.js";

assertFreshBuild(); // the child-process probes run dist/

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
type Err = Error & { code?: string; retryable?: boolean; partial?: boolean; outcomes?: { instanceId: string; status: string; error?: { retryable?: boolean } }[] };

const db = (dir = makeTempDir(), name = "a.db") => createDoltliteDb(dir, name, { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
function ws(opts: Record<string, unknown> = {}): Workspace {
  const w = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 2000, ...opts });
  onCleanup(async () => { try { await w.destroy({ discard: true }); } catch { /* */ } });
  return w;
}
async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Err }> {
  try { return { ok: true, value: await p }; } catch (e) { return { ok: false, error: e as Err }; }
}
const ids = (file: string, branch = "main") => inspect.rows(file, branch, "SELECT id FROM t ORDER BY id").map((r) => Number(r.id));

/** Longest gap between ticks of a 5 ms interval while `p` runs: how long the event loop was frozen. */
async function maxFreeze<T>(p: () => Promise<T>): Promise<{ result: Awaited<ReturnType<typeof settle<T>>>; freezeMs: number }> {
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 5);
  const result = await settle(p());
  clearInterval(timer);
  worst = Math.max(worst, performance.now() - last);
  return { result, freezeMs: Math.round(worst) };
}

function peer(): Peer {
  const p = new Peer();
  onCleanup(() => p.exit());
  return p;
}

describe("C1 many concurrent calls on one instance", () => {
  it("50 executes, interleaved queries (some failing) and saves: no lost write, query_only never leaks", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i++) {
      calls.push(w.executeInstance("a", "INSERT INTO t VALUES (?, 'x')", [100 + i]));
      calls.push(settle(w.queryInstance("a", i % 3 === 0 ? "INSERT INTO t VALUES (9999,'no')" : "SELECT count(*) FROM t")));
      if (i % 10 === 0) calls.push(w.saveWork(`save ${i}`).catch((e) => e));
    }
    await Promise.all(calls);
    await w.saveWork("final");
    expect(ids(file, w.sandboxBranchName).length).toBe(51);
    expect(ids(file, w.sandboxBranchName)).not.toContain(9999);
    await w.mergeBack();
    expect(ids(file).length).toBe(51);
  });
});

describe("C2/C5 several workspaces in one process", () => {
  it("two workspaces merge different rows into the same main at the same time: both land", async () => {
    const file = db();
    const w1 = ws();
    const w2 = ws();
    await w1.attachInstance("a", file);
    await w2.attachInstance("a", file);
    await w1.executeInstance("a", "INSERT INTO t VALUES (10,'w1')");
    await w2.executeInstance("a", "INSERT INTO t VALUES (20,'w2')");
    await Promise.all([w1.saveWork("1"), w2.saveWork("2")]);
    const [r1, r2] = await Promise.all([settle(w1.mergeBack()), settle(w2.mergeBack())]);
    expect([r1.ok, r2.ok]).toEqual([true, true]);
    expect(ids(file)).toEqual([1, 10, 20]);
  });

  it("two workspaces edit the same row: exactly one merges, the other is blocked with a report", async () => {
    const file = db();
    const w1 = ws();
    const w2 = ws();
    await w1.attachInstance("a", file);
    await w2.attachInstance("a", file);
    await w1.executeInstance("a", "UPDATE t SET v = 'w1' WHERE id = 1");
    await w2.executeInstance("a", "UPDATE t SET v = 'w2' WHERE id = 1");
    await Promise.all([w1.saveWork("1"), w2.saveWork("2")]);
    const res = await Promise.all([settle(w1.mergeBack()), settle(w2.mergeBack())]);
    expect(res.filter((r) => r.ok).length).toBe(1);
    const failed = res.find((r) => !r.ok) as { ok: false; error: Err };
    expect(failed.error.message).toContain("blocked");
  });

  it("C5: overlapping files attached in opposite orders, merging concurrently: no deadlock", async () => {
    const dir = makeTempDir();
    const x = db(dir, "x.db");
    const y = db(dir, "y.db");
    const w1 = ws();
    const w2 = ws();
    await w1.attachInstance("x", x); await w1.attachInstance("y", y);
    await w2.attachInstance("y", y); await w2.attachInstance("x", x);
    await w1.executeInstance("x", "INSERT INTO t VALUES (11,'')"); await w1.executeInstance("y", "INSERT INTO t VALUES (12,'')");
    await w2.executeInstance("x", "INSERT INTO t VALUES (21,'')"); await w2.executeInstance("y", "INSERT INTO t VALUES (22,'')");
    await Promise.all([w1.saveWork("1"), w2.saveWork("2")]);
    const res = await Promise.race([
      Promise.all([settle(w1.mergeBack()), settle(w2.mergeBack())]),
      new Promise<string>((r) => setTimeout(() => r("deadlock"), 10000))
    ]);
    expect(res).not.toBe("deadlock");
    expect(ids(x)).toEqual([1, 11, 21]);
    expect(ids(y)).toEqual([1, 12, 22]);
  });

  it("C6: executeInstance queued during syncFromSource runs after it and lands on the synced sandbox", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    const p = peer();
    await p.send("open", { file, branch: "main" });
    await p.send("exec", { sql: "INSERT INTO t VALUES (50,'peer'); SELECT dolt_commit('-Am','peer');" });
    const sync = settle(w.syncFromSource());
    const exec = settle(w.executeInstance("a", "UPDATE t SET v = 'mine' WHERE id = 50"));
    const [rs, re] = await Promise.all([sync, exec]);
    expect(rs.ok).toBe(true);
    expect(re.ok && (re.value as { changes: number }).changes).toBe(1);
  });
});

describe("C3/C4/C7 across processes", () => {
  it("C4: a peer holds the write lock on main longer than busyTimeoutMs: mergeBack fails retryably, changes nothing, event loop stays responsive", async () => {
    const file = db();
    // ISSUE C-8: one native BEGIN IMMEDIATE waits about twice the native busy slice, and CPU contention from parallel test
    // workers stretches that further. The point is "never frozen for the whole timeout": a blocking implementation would
    // freeze for all of busyTimeoutMs, so the limit is 0.6 x busyTimeoutMs (as in T12), not a fixed number of milliseconds.
    const busyTimeoutMs = 1500;
    const w = ws({ busyTimeoutMs });
    await w.attachInstance("a", file);
    await w.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await w.saveWork("w");
    const p = peer();
    await p.send("open", { file, branch: "main" });
    await p.send("beginImmediate");
    const t0 = Date.now();
    const { result, freezeMs } = await maxFreeze(() => w.mergeBack());
    const waited = Date.now() - t0;
    await p.send("rollback");
    console.log("C4 mergeBack under a held lock:", result.ok ? "ok" : `${result.error.code ?? "raw"} retryable=${String(result.error.retryable ?? result.error.outcomes?.[0]?.error?.retryable)}: ${result.error.message.slice(0, 160)}`, "| max freeze", freezeMs, "ms");
    expect(result.ok).toBe(false);
    expect(ids(file)).toEqual([1]);
    expect(waited).toBeGreaterThanOrEqual(busyTimeoutMs - 100); // it really waited the whole timeout ...
    expect(freezeMs).toBeLessThan(busyTimeoutMs * 0.6);          // ... without blocking the event loop for it
    // after the peer lets go, the same call works
    await w.mergeBack();
    expect(ids(file)).toEqual([1, 10]);
  });

  it("C4b: a peer holding the lock briefly: mergeBack waits and succeeds", async () => {
    const file = db();
    const w = ws({ busyTimeoutMs: 4000 });
    await w.attachInstance("a", file);
    await w.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await w.saveWork("w");
    const p = peer();
    await p.send("open", { file, branch: "main" });
    await p.send("beginImmediate");
    // the peer holds the lock for 1500 ms; a blocking implementation would freeze the loop for all of it (see C4 for the limit)
    const holdMs = 1500;
    const release = (async () => { await p.send("hold", { ms: holdMs }); await p.send("rollback"); })();
    const { result, freezeMs } = await maxFreeze(() => w.mergeBack());
    await release;
    console.log("C4b:", result.ok ? "ok" : result.error.message.slice(0, 160), "| max freeze", freezeMs, "ms");
    expect(result.ok).toBe(true);
    expect(freezeMs).toBeLessThan(holdMs * 0.6);
  });

  it("C7: executeInstance / saveWork / attach / destroy while a peer holds the write lock on the sandbox's file", async () => {
    const file = db();
    const w = ws({ busyTimeoutMs: 800 });
    await w.attachInstance("a", file);
    const p = peer();
    await p.send("open", { file, branch: "main" });
    await p.send("beginImmediate");
    const report: string[] = [];
    for (const [label, fn] of [
      ["executeInstance", () => w.executeInstance("a", "INSERT INTO t VALUES (60,'x')")],
      ["executeInstance multi", () => w.executeInstance("a", "INSERT INTO t VALUES (61,'x'); INSERT INTO t VALUES (62,'x')")],
      ["queryInstance", () => w.queryInstance("a", "SELECT count(*) FROM t")],
      ["saveWork", () => w.saveWork("w")],
      ["attach other ws", () => ws({ busyTimeoutMs: 800 }).attachInstance("a", file)],
      ["destroy", () => w.destroy({ discard: true })]
    ] as [string, () => Promise<unknown>][]) {
      const t0 = Date.now();
      const { result, freezeMs } = await maxFreeze(fn);
      const e = result.ok ? undefined : result.error;
      report.push(`${label}: ${e === undefined ? "ok" : (e.code ?? "raw") + " retryable=" + String(e.retryable ?? e.outcomes?.[0]?.error?.retryable) + " " + e.message.slice(0, 90)} | waited ${Date.now() - t0} ms | freeze ${freezeMs} ms`);
    }
    await p.send("rollback");
    console.log("C7 under a held write lock:\n  " + report.join("\n  "));
  });

  it("C3: two processes merge different rows into the same main at the same time (x5): both land, none lost", async () => {
    const WORKER = path.resolve(import.meta.dirname, "support-worker.mjs");
    for (let round = 0; round < 5; round++) {
      const file = db();
      const sandboxes = ["ws-p1r" + round, "ws-p2r" + round];
      for (const [i, s] of sandboxes.entries()) {
        const w = new Workspace({ sandboxBranchName: s, defaultSourceBranch: "main" });
        await w.attachInstance("a", file);
        await w.executeInstance("a", "INSERT INTO t VALUES (?, 'p')", [100 + i]);
        await w.saveWork("w");
        for (const inst of w.allInstances()) { const c = inst.state.owner!.conn!; await c.enqueue(() => c.close()); }
      }
      const run = (s: string) => new Promise<string>((resolve) => {
        const child: ChildProcess = spawn(process.execPath, [WORKER, JSON.stringify({ action: "merge", files: [{ id: "a", file }], sandbox: s, resume: true, busyMs: 5000 })], { stdio: ["ignore", "pipe", "pipe"] });
        const lines: string[] = [];
        readline.createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
        let errors = "";
        child.stderr!.on("data", (d) => { errors += String(d); });
        // "close", not "exit": all output was read. A process that ended without an answer says how (0xc0000005: DRIVER-CRASH.md)
        child.once("close", (code, signal) => resolve(lines.filter((l) => l.startsWith("DONE") || l.startsWith("ERROR")).join(" ")
          || `no answer: ${signal ?? `exit code 0x${((code ?? 0) >>> 0).toString(16)}`}, last output "${lines.at(-1) ?? ""}", ${errors.slice(0, 500)}`));
      });
      const results = await Promise.all(sandboxes.map(run));
      const landed = ids(file);
      if (!(landed.includes(100) && landed.includes(101))) console.log("C3 round", round, results, landed);
      expect(results).toEqual([expect.stringMatching(/^DONE/), expect.stringMatching(/^DONE/)]);
      expect(landed).toEqual([1, 100, 101]);
    }
  });

});

describe("C8 re-entrancy from the validate hook (runs in a child process, killed afterwards)", () => {
  const WORKER = path.resolve(import.meta.dirname, "support-worker.mjs");
  async function runReentrant(reentrant: string): Promise<string> {
    const dir = makeTempDir();
    const file = db(dir);
    const sandbox = "ws-re" + reentrant.toLowerCase();
    const w = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main" });
    await w.attachInstance("a", file);
    await w.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await w.saveWork("w");
    for (const inst of w.allInstances()) { const c = inst.state.owner!.conn!; await c.enqueue(() => c.close()); }
    const child = spawn(process.execPath, [WORKER, JSON.stringify({ action: "merge-validate-reentrant", reentrant, files: [{ id: "a", file }], sandbox, resume: true })], { stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    readline.createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    // A pure promise deadlock leaves nothing for the event loop: a script exits with code 13 (unsettled top-level await) and never
    // prints a result; a server with other handles would hang. Both count as "HANG".
    const verdict = await Promise.race([
      exited.then((code) => lines.find((l) => l.startsWith("DONE") || l.startsWith("ERROR")) ?? `HANG (exit code ${String(code)}, no result)`),
      new Promise<string>((r) => setTimeout(() => r("HANG"), 4000))
    ]);
    if (verdict === "HANG") { child.kill("SIGKILL"); await exited; }
    return verdict;
  }

  it("validate -> queryInstance works", async () => {
    expect(await runReentrant("queryInstance")).toMatch(/^DONE/);
  });

  // FIXED M-1 (was C-1): a workspace call from inside validate that needs a file mergeBack has locked now fails fast with
  // INVALID_ARGUMENT, so validate rejects and mergeBack fails cleanly (locks released, nothing committed).
  for (const reentrant of ["executeInstance", "saveWork", "previewMerge"]) {
    it(`FIXED M-1: validate -> ${reentrant} fails fast instead of deadlocking`, async () => {
      const verdict = await runReentrant(reentrant);
      expect(verdict).toMatch(/^ERROR/);
      expect(verdict).toContain("validate hook");
    });
  }
});
