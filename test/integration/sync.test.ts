import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { TEST_HOOK } from "../../src/internal/test-hooks.js";

const T3 = { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);", seed: "INSERT INTO t VALUES (1,'base'),(2,'base'),(3,'base');" };

function newWs(options: { busyTimeoutMs?: number } = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

const file = (name: string, schema = T3.schema, seed = T3.seed) => fixture({ noBranch: true, name, schema, seed }).file;

function peerCommit(path: string, branch: string, sql: string, message: string): void {
  const c = openDb(path, branch);
  try { c.exec(sql); c.prepare("SELECT dolt_commit('-Am', ?)").get(message); } finally { c.close(); }
}

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

const snap = (path: string, branch: string) => ({
  head: inspect.branchHead(path, branch),
  working: inspect.scalar(path, branch, "SELECT dolt_hashof_db('WORKING')"),
  dirty: inspect.isDirty(path, branch)
});

async function pair(sandboxSql: string, sourceSql: string) {
  const a = file("a.db");
  const b = file("b.db");
  const ws = newWs();
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  await ws.executeInstance("a", sandboxSql);
  await ws.executeInstance("b", "INSERT INTO t VALUES (50,'clean b sandbox')");
  await ws.saveWork("sandbox work");
  peerCommit(a, "main", sourceSql, "source work");
  peerCommit(b, "main", "INSERT INTO t VALUES (60,'clean b source')", "source work b");
  return { ws, a, b };
}

describe("syncFromSource: the clean path (D18)", () => {
  it("merges the source into each sandbox with a merge commit; the source is untouched; the sandbox gets the source's rows", async () => {
    const { ws, a, b } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    const sourceBefore = [a, b].map((p) => snap(p, "main"));
    const outcomes = await ws.syncFromSource();
    expect(outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "succeeded"]]);
    for (const [id, path] of [["a", a], ["b", b]] as const) {
      const hash = outcomes.find((o) => o.instanceId === id)?.commitHash;
      expect(hash).toBe(inspect.branchHead(path, ws.sandboxBranchName));
      expect(inspect.rows(path, "main", "SELECT count(*) AS n FROM dolt_log('main') WHERE commit_hash = ?", [hash])).toEqual([{ n: 0 }]); // not on the source
      expect(inspect.rows(path, ws.sandboxBranchName, "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ?", [hash])).toHaveLength(2);
      expect(inspect.rows(path, ws.sandboxBranchName, "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: `Merge main into ${ws.sandboxBranchName}` }]);
    }
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT id FROM t WHERE id >= 10 ORDER BY id")).toEqual([{ id: 10 }, { id: 100 }]);
    expect(inspect.rows(b, ws.sandboxBranchName, "SELECT id FROM t WHERE id >= 50 ORDER BY id")).toEqual([{ id: 50 }, { id: 60 }]);
    expect([a, b].map((p) => snap(p, "main"))).toEqual(sourceBefore); // only the sandbox changed
    expect((await ws.status()).map((s) => s.behindSource)).toEqual([0, 0]);
  });

  it("a sandbox with no work of its own is brought up to date with a merge commit (no fast-forward)", async () => {
    const a = file("a.db");
    const ws = newWs();
    await ws.attachInstance("a", a);
    peerCommit(a, "main", "INSERT INTO t VALUES (100,'source')", "source work");
    const [o] = await ws.syncFromSource();
    expect(o?.status).toBe("succeeded");
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ?", [o?.commitHash])).toHaveLength(2);
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT id FROM t WHERE id = 100")).toEqual([{ id: 100 }]);
  });

  it("skips an instance that already contains its source, and is idempotent", async () => {
    const { ws, a, b } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    await ws.syncFromSource();
    const heads = [a, b].map((p) => inspect.branchHead(p, ws.sandboxBranchName));
    const again = await ws.syncFromSource();
    expect(again.map((o) => [o.status, o.detail])).toEqual([["skipped", "already contains the source"], ["skipped", "already contains the source"]]);
    expect([a, b].map((p) => inspect.branchHead(p, ws.sandboxBranchName))).toEqual(heads);
    const fresh = newWs();
    await fresh.attachInstance("f", file("f.db"));
    expect((await fresh.syncFromSource())[0]?.status).toBe("skipped");
  });

  it("[S05] sync first, then merge back cleanly", async () => {
    const { ws, a } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    await ws.syncFromSource();
    const outcomes = await ws.mergeBack();
    expect(outcomes.map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
    expect(inspect.rows(a, "main", "SELECT id FROM t WHERE id >= 10 ORDER BY id")).toEqual([{ id: 10 }, { id: 100 }]);
  });

  it("an empty workspace syncs nothing", async () => {
    expect(await new Workspace().syncFromSource()).toEqual([]);
    expect(await new Workspace().previewSync()).toEqual({ clean: true, instances: [] });
  });
});

describe("syncFromSource: refusals", () => {
  it("refuses with UNSAVED_WORK while a sandbox has uncommitted changes", async () => {
    const { ws, a, b } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (70,'unsaved')");
    const before = [a, b].map((p) => snap(p, ws.sandboxBranchName));
    const err = await thrown<LibraryError>(ws.syncFromSource());
    expect(err.code).toBe("UNSAVED_WORK");
    expect(err.instanceId).toBe("b");
    expect([a, b].map((p) => snap(p, ws.sandboxBranchName))).toEqual(before);
    expect((await thrown<LibraryError>(ws.previewSync())).code).toBe("UNSAVED_WORK");
  });

  it("a dirty source branch is allowed: only its committed tip is merged and its uncommitted edit is left alone", async () => {
    const { ws, a } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source committed')");
    const peer = openDb(a, "main");
    peer.exec("INSERT INTO t VALUES (101,'source uncommitted')");
    const outcomes = await ws.syncFromSource();
    expect(outcomes.map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT id FROM t WHERE id >= 100 ORDER BY id")).toEqual([{ id: 100 }]);
    expect(inspect.isDirty(a, "main")).toBe(true);
    expect(inspect.rows(a, "main", "SELECT id FROM t WHERE id = 101")).toEqual([{ id: 101 }]);
    peer.close();
  });

  it("content in ignored tables does not block (D29): only dolt_status counts", async () => {
    const { ws } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    await ws.executeInstance("a", "INSERT INTO dolt_ignore VALUES ('scratch_%', 1)");
    await ws.saveWork("ignore rule");
    await ws.executeInstance("a", "CREATE TABLE scratch_x(id INTEGER PRIMARY KEY); INSERT INTO scratch_x VALUES (1)");
    expect((await ws.syncFromSource()).map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM scratch_x")).toEqual([{ c: 1 }]);
  });

  it("[T32][D29] refuses a source that introduced a dolt_nonlocal_tables rule, and rolls everything back", async () => {
    const { ws, a, b } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO dolt_nonlocal_tables VALUES ('shared_%', 'main', NULL, 'immediate')");
    const before = [a, b].map((p) => snap(p, ws.sandboxBranchName));
    const err = await thrown<LibraryError>(ws.syncFromSource());
    expect(err.code).toBe("UNSUPPORTED_DATABASE");
    expect(err.message).toContain("dolt_nonlocal_tables");
    expect([a, b].map((p) => snap(p, ws.sandboxBranchName))).toEqual(before);
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (11,'sandbox still works')")).toMatchObject({ changes: 1 });
  });
});

describe("syncFromSource: conflicts and resolutions with the roles reversed (D18)", () => {
  const CONFLICT = ["UPDATE t SET v='sb' || id; INSERT INTO t VALUES (10,'sandbox only')", "UPDATE t SET v='src' || id; INSERT INTO t VALUES (100,'source only')"] as const;

  it("a conflict blocks the whole call: no sandbox is synced, nothing changes anywhere", async () => {
    const { ws, a, b } = await pair(...CONFLICT);
    const before = [a, b].flatMap((p) => [snap(p, ws.sandboxBranchName), snap(p, "main")]);
    const err = await thrown<WorkspaceOperationError>(ws.syncFromSource());
    expect(err.operation).toBe("syncFromSource");
    expect(err.reports[0]?.dataConflicts).toEqual([{ table: "t", count: 3 }]);
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "failed"], ["b", "skipped"]]);
    expect([a, b].flatMap((p) => [snap(p, ws.sandboxBranchName), snap(p, "main")])).toEqual(before);
    expect(await ws.queryInstance("a", "SELECT v FROM t WHERE id=1")).toEqual([{ v: "sb1" }]);
    expect(await ws.executeInstance("b", "INSERT INTO t VALUES (80,'free')")).toMatchObject({ changes: 1 });
  });

  it("[D18] table-level: sandbox keeps the sandbox's rows, source takes the source's rows", async () => {
    const one = await pair(...CONFLICT);
    await one.ws.syncFromSource({ resolutions: { a: { tables: { t: "sandbox" } } } });
    expect(inspect.rows(one.a, one.ws.sandboxBranchName, "SELECT id, v FROM t ORDER BY id")).toEqual([{ id: 1, v: "sb1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
    const two = await pair(...CONFLICT);
    await two.ws.syncFromSource({ resolutions: { a: { tables: { t: "source" } } } });
    expect(inspect.rows(two.a, two.ws.sandboxBranchName, "SELECT id, v FROM t ORDER BY id")).toEqual([{ id: 1, v: "src1" }, { id: 2, v: "src2" }, { id: 3, v: "src3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
  });

  it("[D18] force keeps the sandbox's work on conflicts; the source's other changes still arrive", async () => {
    const { ws, a } = await pair(...CONFLICT);
    await ws.syncFromSource({ force: true });
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT id, v FROM t ORDER BY id")).toEqual([{ id: 1, v: "sb1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
  });

  it("[D18] row-level: take the source for one row and keep the sandbox for another (roles reversed)", async () => {
    const { ws, a } = await pair(...CONFLICT);
    await ws.syncFromSource({ resolutions: { a: { default: "sandbox", tables: { t: { rows: [{ pk: { id: 1 }, take: "source" }, { pk: { id: 2 }, take: "sandbox" }] } } } } });
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT id, v FROM t WHERE id <= 3 ORDER BY id")).toEqual([{ id: 1, v: "src1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }]);
  });

  it("[D18] explicit resolutions take precedence over force", async () => {
    const { ws, a } = await pair(...CONFLICT);
    await ws.syncFromSource({ force: true, resolutions: { a: { tables: { t: "source" } } } });
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
  });
});

describe("previewSync", () => {
  it("reports conflicts with rows and always rolls back, leaving no lock behind", async () => {
    const { ws, a, b } = await pair("UPDATE t SET v='sb' || id", "UPDATE t SET v='src' || id");
    const before = [a, b].map((p) => snap(p, ws.sandboxBranchName));
    const p = await ws.previewSync({ includeRows: true, rowLimit: 2 });
    expect(p.clean).toBe(false);
    expect(p.instances.map((r) => r.instanceId)).toEqual(["a", "b"]);
    expect(p.instances[0]?.dataConflicts[0]?.count).toBe(3);
    expect((p.instances[0]?.dataConflicts[0]?.rows as unknown[]).length).toBe(2);
    expect(p.instances[1]?.dataConflicts).toEqual([]);
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
    expect([a, b].map((x) => snap(x, ws.sandboxBranchName))).toEqual(before);
    expect((await ws.previewSync()).instances[0]?.dataConflicts[0]?.rows).toBeUndefined();
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (90,'writable')")).toMatchObject({ changes: 1 });
  });

  it("reports a clean sync as clean", async () => {
    const { ws } = await pair("INSERT INTO t VALUES (10,'sandbox')", "INSERT INTO t VALUES (100,'source')");
    expect(await ws.previewSync()).toMatchObject({ clean: true });
  });
});

describe("syncFromSource: the commit phase and re-runs (T13)", () => {
  it("[T13] an injected commit failure leaves the other instances synced, and a re-run finishes the rest", async () => {
    const a = file("a.db");
    const b = file("b.db");
    const c = file("c.db");
    const ws = newWs();
    for (const [id, p] of [["a", a], ["b", b], ["c", c]] as const) {
      await ws.attachInstance(id, p);
      peerCommit(p, "main", `INSERT INTO t VALUES (100,'${id}')`, "source work");
    }
    (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = (point: string) => { if (point === "beforeCommit:b") throw new Error("injected"); };
    const err = await thrown<WorkspaceOperationError>(ws.syncFromSource());
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "failed"], ["c", "succeeded"]]);
    expect(inspect.rows(b, ws.sandboxBranchName, "SELECT count(*) AS n FROM t WHERE id = 100")).toEqual([{ n: 0 }]);
    expect(inspect.isDirty(b, ws.sandboxBranchName)).toBe(false);
    (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = undefined;
    const rerun = await ws.syncFromSource();
    expect(rerun.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "succeeded"], ["c", "skipped"]]);
    expect(inspect.rows(b, ws.sandboxBranchName, "SELECT count(*) AS n FROM t WHERE id = 100")).toEqual([{ n: 1 }]);
    expect(await ws.executeInstance("b", "INSERT INTO t VALUES (200,'writable after sync')")).toMatchObject({ changes: 1 });
  });

  it("the sandbox connection is free again after a sync (the held queue is released), also after a refusal", async () => {
    const { ws } = await pair("UPDATE t SET v='sb' || id", "UPDATE t SET v='src' || id");
    await thrown(ws.syncFromSource());
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t")).toEqual([{ c: 3 }]);
    await ws.syncFromSource({ force: true });
    expect(await ws.queryInstance("a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
    expect(ws.getInstance("a").connection().isTransaction).toBe(false);
  });
});
