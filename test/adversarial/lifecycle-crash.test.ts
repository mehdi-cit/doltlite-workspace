// L3/L4: hard kills (kill -9) at exact points of mergeBack, and during execute / saveWork / destroy, then recovery.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { assertFreshBuild } from "./support-unmanaged.js";

assertFreshBuild(); // the child-process probes run dist/

const WORKER = path.resolve(import.meta.dirname, "support-worker.mjs");

interface Worker { child: ChildProcess; lines: string[]; waitLine: (prefix: string, ms?: number) => Promise<string>; exited: Promise<number | null> }

function spawnWorker(args: Record<string, unknown>): Worker {
  const child = spawn(process.execPath, [WORKER, JSON.stringify(args)], { stdio: ["ignore", "pipe", "pipe"] });
  const lines: string[] = [];
  const waiters: { prefix: string; resolve: (l: string) => void }[] = [];
  readline.createInterface({ input: child.stdout! }).on("line", (l) => {
    lines.push(l);
    for (const w of [...waiters]) if (l.startsWith(w.prefix)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(l); }
  });
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += String(d); });
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  onCleanup(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
  const waitLine = (prefix: string, ms = 15000) =>
    new Promise<string>((resolve, reject) => {
      const found = lines.find((l) => l.startsWith(prefix));
      if (found !== undefined) return resolve(found);
      const t = setTimeout(() => reject(new Error(`worker never printed ${prefix}; lines=${JSON.stringify(lines)} stderr=${stderr}`)), ms);
      waiters.push({ prefix, resolve: (l) => { clearTimeout(t); resolve(l); } });
      void exited.then(() => setTimeout(() => reject(new Error(`worker exited before ${prefix}; lines=${JSON.stringify(lines)} stderr=${stderr}`)), 50));
    });
  return { child, lines, waitLine, exited };
}

async function kill9(w: Worker): Promise<void> {
  w.child.kill("SIGKILL");
  await w.exited;
}

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);";

/** Two files with a saved sandbox each (rows id=10 in a, id=20 in b), ready to merge. */
async function twoSavedSandboxes() {
  const dir = makeTempDir();
  const a = createDoltliteDb(dir, "a.db", { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
  const b = createDoltliteDb(dir, "b.db", { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
  const sandbox = "ws-crash" + Math.random().toString(36).slice(2, 8);
  const ws = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main", busyTimeoutMs: 2000 });
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  await ws.executeInstance("a", "INSERT INTO t VALUES (10,'a-work')");
  await ws.executeInstance("b", "INSERT INTO t VALUES (20,'b-work')");
  await ws.saveWork("work");
  // hand the sandboxes over to the child: close this process's connections without deleting the branches
  for (const inst of ws.allInstances()) { const c = inst.state.owner!.conn!; await c.enqueue(() => c.close()); }
  return { dir, a, b, sandbox, files: [{ id: "a", file: a }, { id: "b", file: b }] };
}

const count = (file: string, branch: string, where: string) => Number(inspect.scalar(file, branch, `SELECT count(*) FROM t WHERE ${where}`));

async function resumeAndMerge(sandbox: string, files: { id: string; file: string }[]) {
  const ws = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main", busyTimeoutMs: 2000 });
  for (const f of files) await ws.attachInstance(f.id, f.file, { resume: true });
  const outcomes = await ws.mergeBack();
  await ws.destroy();
  return outcomes;
}

describe("L3 kill -9 inside mergeBack, then resume", () => {
  for (const point of ["afterPrepare:b", "beforeCommit:b", "afterCommit:a"]) {
    it(`killed at ${point}: files reopen, resume finishes, every row merged exactly once`, async () => {
      const s = await twoSavedSandboxes();
      const w = spawnWorker({ action: "merge", files: s.files, sandbox: s.sandbox, resume: true, killAt: point });
      await w.waitLine(`AT ${point}`);
      await kill9(w);
      const aMerged = count(s.a, "main", "id = 10");
      const bMerged = count(s.b, "main", "id = 20");
      if (point === "afterCommit:a" || point === "beforeCommit:b") expect([aMerged, bMerged]).toEqual([1, 0]); // the documented partial state
      else expect([aMerged, bMerged]).toEqual([0, 0]);
      const outcomes = await resumeAndMerge(s.sandbox, s.files);
      expect(count(s.a, "main", "id = 10")).toBe(1);
      expect(count(s.b, "main", "id = 20")).toBe(1);
      const statuses = Object.fromEntries(outcomes.map((o) => [o.instanceId, o.status]));
      expect(statuses.b).toBe("succeeded");
      expect(statuses.a).toBe(aMerged === 1 ? "skipped" : "succeeded");
      // exactly one merge commit per file on main
      for (const f of [s.a, s.b]) expect(Number(inspect.scalar(f, "main", "SELECT count(*) FROM dolt_log WHERE message LIKE 'Merge %'"))).toBe(1);
    });
  }
});

describe("L3 kill -9 during long writes", () => {
  it("multi-statement execute is all or nothing after a kill", async () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "x.db", { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
    const sandbox = "ws-kx" + Math.random().toString(36).slice(2, 8);
    const sql =
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3000000) INSERT INTO t SELECT x + 100, 'bulk' FROM c;" +
      "INSERT INTO t VALUES (99, 'last');";
    const w = spawnWorker({ action: "execute", files: [{ id: "x", file }], sandbox, sql });
    await w.waitLine("AT execute");
    await new Promise((r) => setTimeout(r, 150)); // land inside the statement (either outcome is acceptable)
    console.log("worker lines:", w.lines);
    expect(w.lines.some((l) => l.startsWith("ERROR") || l.startsWith("DONE"))).toBe(false); // really killed mid-call
    await kill9(w);
    const n = count(file, sandbox, "1=1");
    console.log("rows in sandbox after kill:", n);
    expect([1, 3000002]).toContain(n);
    expect(count(file, "main", "1=1")).toBe(1);
    // the sandbox can be resumed and discarded
    const ws = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main" });
    await ws.attachInstance("x", file, { resume: true });
    await ws.executeInstance("x", "INSERT INTO t VALUES (5,'after')");
    await ws.destroy({ discard: true });
    expect(inspect.rows(file, "main", "SELECT name FROM dolt_branches ORDER BY name")).toEqual([{ name: "main" }]);
  });

  it("killed during saveWork: commit is all or nothing and saving again works", async () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "y.db", { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
    const sandbox = "ws-ky" + Math.random().toString(36).slice(2, 8);
    const ws = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main" });
    await ws.attachInstance("y", file);
    await ws.executeInstance("y", "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100000) INSERT INTO t SELECT x + 100, 'bulk' FROM c");
    { const c = ws.getInstance("y").state.owner!.conn!; await c.enqueue(() => c.close()); }
    const w = spawnWorker({ action: "save", files: [{ id: "y", file }], sandbox, resume: true, message: "big" });
    await w.waitLine("AT save");
    await new Promise((r) => setTimeout(r, 100));
    await kill9(w);
    const ws2 = new Workspace({ sandboxBranchName: sandbox, defaultSourceBranch: "main" });
    await ws2.attachInstance("y", file, { resume: true });
    await ws2.saveWork("again"); // either commits the still-uncommitted rows or is skipped
    expect(count(file, sandbox, "1=1")).toBe(100001);
    expect((await ws2.status())[0]?.uncommitted).toEqual([]);
    await ws2.mergeBack();
    await ws2.destroy();
    expect(count(file, "main", "1=1")).toBe(100001);
  });
});

describe("L4 leaked workspace", () => {
  it("a process that never destroys its workspace still exits on its own", async () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "z.db", { schema: SCHEMA });
    const w = spawnWorker({ action: "attach-only", files: [{ id: "z", file }], sandbox: "ws-leak1", leak: true });
    await w.waitLine("LEAKED");
    const code = await Promise.race([w.exited, new Promise<string>((r) => setTimeout(() => r("still running"), 5000))]);
    expect(code).toBe(0);
    // the leaked sandbox branch is left behind (documented: housekeeping with listSandboxes/deleteSandboxes)
    expect(inspect.rows(file, "main", "SELECT name FROM dolt_branches ORDER BY name").map((r) => r.name)).toEqual(["main", "ws-leak1"]);
  });
});
