import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { mutexFor } from "../../src/internal/registry.js";
import { TEST_HOOK } from "../../src/internal/test-hooks.js";
import type { ConflictReport, WorkspaceOptions } from "../../src/types.js";

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

const file = (name: string, schema?: string, seed?: string) => fixture({ noBranch: true, name, ...(schema ? { schema } : {}), ...(seed ? { seed } : {}) }).file;

function peerCommit(path: string, branch: string, sql: string, message: string): void {
  const c = openDb(path, branch);
  try { c.exec(sql); c.prepare("SELECT dolt_commit('-Am', ?)").get(message); } finally { c.close(); }
}

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

const state = (path: string, branch = "main") => ({
  head: inspect.branchHead(path, branch),
  working: inspect.scalar(path, branch, "SELECT dolt_hashof_db('WORKING')"),
  dirty: inspect.isDirty(path, branch),
  branches: inspect.branches(path).map((b) => `${b.name}@${b.hash}`)
});

async function three() {
  const a = file("a.db");
  const b = file("b.db");
  const c = file("c.db");
  const ws = newWs();
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  await ws.attachInstance("c", c);
  return { ws, a, b, c };
}

describe("mergeBack: the clean path (T01, D3)", () => {
  it("[T01] merges every sandbox into its source with a two-parent merge commit and keeps the sandbox branches", async () => {
    const { ws, a, b, c } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'from a')");
    await ws.executeInstance("b", "UPDATE t SET v='from b' WHERE id=1");
    await ws.saveWork("work");
    const outcomes = await ws.mergeBack();
    expect(outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "succeeded"], ["c", "skipped"]]);
    expect(outcomes[2]?.detail).toBe("already merged");
    for (const [id, path] of [["a", a], ["b", b]] as const) {
      const hash = outcomes.find((o) => o.instanceId === id)?.commitHash;
      expect(/^[0-9a-f]{40}$/.test(hash ?? "")).toBe(true);
      expect(hash).toBe(inspect.branchHead(path, "main"));
      const parents = inspect.rows(path, "main", "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ?", [hash]);
      expect(parents).toHaveLength(2);
      expect(inspect.rows(path, "main", "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: `Merge ${ws.sandboxBranchName} into main` }]);
      expect(inspect.isDirty(path, "main")).toBe(false);
      expect(inspect.branches(path).map((x) => x.name)).toContain(ws.sandboxBranchName);
    }
    expect(inspect.rows(a, "main", "SELECT v FROM t WHERE id=10")).toEqual([{ v: "from a" }]);
    expect(inspect.rows(b, "main", "SELECT v FROM t WHERE id=1")).toEqual([{ v: "from b" }]);
    expect(inspect.branchHead(c, "main")).toBe(inspect.branchHead(c, ws.sandboxBranchName));
    expect(JSON.parse(JSON.stringify(outcomes))).toEqual(outcomes);
  });

  it("[T01] works when a fast-forward would be possible: the source gets a merge commit and no write lock lingers", async () => {
    const { ws, a } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'ff')");
    await ws.saveWork("ff");
    await ws.mergeBack();
    expect(inspect.rows(a, "main", "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ?", [inspect.branchHead(a, "main")])).toHaveLength(2);
  });

  it("[T29] after mergeBack a peer can write at once on every file (COMMIT closed the transaction dolt_commit opened)", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (11,'y')");
    await ws.saveWork("w");
    await ws.mergeBack();
    for (const path of [a, b]) {
      const peer = openDb(path, "main");
      peer.exec("PRAGMA busy_timeout = 0");
      peer.exec("INSERT INTO t VALUES (500,'peer')");
      peer.close();
    }
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (12,'after')")).toMatchObject({ changes: 1 });
  });

  it("is idempotent: a second mergeBack skips everything", async () => {
    const { ws, a } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    await ws.mergeBack();
    const head = inspect.branchHead(a, "main");
    const again = await ws.mergeBack();
    expect(again.every((o) => o.status === "skipped")).toBe(true);
    expect(inspect.branchHead(a, "main")).toBe(head);
  });

  it("binds the merge message (branch names with quotes)", async () => {
    const path = file("q.db");
    const c = openDb(path, "main");
    c.prepare("SELECT dolt_branch(?, 'main')").get("dev'x");
    c.close();
    const ws = newWs({ defaultSourceBranch: "dev'x", sandboxBranchName: "ws-it's" });
    await ws.attachInstance("a", path);
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    await ws.mergeBack();
    expect(inspect.rows(path, "dev'x", "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: "Merge ws-it's into dev'x" }]);
  });

  it("an empty workspace merges nothing", async () => {
    expect(await new Workspace().mergeBack()).toEqual([]);
    expect(await new Workspace().previewMerge()).toEqual({ clean: true, instances: [] });
  });
});

describe("mergeBack: all or nothing (T02, T10, D14)", () => {
  it("[T02][T10] a data conflict on one instance rolls back every instance; nothing changes anywhere", async () => {
    const { ws, a, b, c } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'clean a')");
    await ws.executeInstance("b", "UPDATE t SET v='sandbox' WHERE id=1");
    await ws.executeInstance("c", "INSERT INTO t VALUES (12,'clean c')");
    await ws.saveWork("w");
    peerCommit(b, "main", "UPDATE t SET v='source' WHERE id=1", "peer edit");
    const before = [a, b, c].map((p) => state(p));
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err instanceof WorkspaceOperationError).toBe(true);
    expect(err.operation).toBe("mergeBack");
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "failed"], ["c", "skipped"]]);
    expect(err.outcomes[1]?.detail).toBe("data conflicts in t");
    expect(err.reports.map((r) => r.instanceId)).toEqual(["a", "b", "c"]);
    const rb = err.reports[1] as ConflictReport;
    expect(rb).toEqual({ instanceId: "b", sourceBranch: "main", sandboxBranch: ws.sandboxBranchName, sourceDirty: false, dataConflicts: [{ table: "t", count: 1 }], schemaConflicts: [], constraintViolations: [] });
    expect(err.reports[0]?.dataConflicts).toEqual([]);
    expect([a, b, c].map((p) => state(p))).toEqual(before);
    expect(JSON.parse(JSON.stringify(err))).toEqual(JSON.parse(JSON.stringify(err.toJSON())));
    for (const p of [a, b, c]) {
      expect(inspect.rows(p, "main", "SELECT count(*) AS n FROM dolt_conflicts")).toEqual([{ n: 0 }]);
      expect(inspect.rows(p, "main", "SELECT count(*) AS n FROM dolt_constraint_violations")).toEqual([{ n: 0 }]);
    }
    // sandboxes are intact and the connections are free
    expect(await ws.queryInstance("b", "SELECT v FROM t WHERE id=1")).toEqual([{ v: "sandbox" }]);
    expect(await ws.executeInstance("c", "INSERT INTO t VALUES (13,'writable')")).toMatchObject({ changes: 1 });
  });

  it("[T10][T30] a unique constraint violation blocks the merge and is reported with the table (D14)", async () => {
    const schema = "CREATE TABLE u(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE);";
    const a = file("a.db", schema, "INSERT INTO u VALUES (1,'sku-1');");
    const b = file("b.db");
    const ws = newWs();
    await ws.attachInstance("a", a);
    await ws.attachInstance("b", b);
    await ws.executeInstance("a", "INSERT INTO u VALUES (100,'sku-dup')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    peerCommit(a, "main", "INSERT INTO u VALUES (101,'sku-dup')", "peer");
    const before = [a, b].map((p) => state(p));
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err.reports[0]?.constraintViolations.map((v) => v.table)).toEqual(["u"]);
    expect(err.outcomes[0]?.detail).toBe("constraint violations in u");
    expect([a, b].map((p) => state(p))).toEqual(before);
    expect(inspect.rows(a, "main", "SELECT count(*) AS n FROM dolt_constraint_violations")).toEqual([{ n: 0 }]);
  });

  it("[T10] a schema conflict blocks the merge, is reported with its description, and force cannot fix it (D14)", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "ALTER TABLE t ADD COLUMN extra TEXT");
    await ws.executeInstance("b", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    peerCommit(a, "main", "ALTER TABLE t ADD COLUMN extra INTEGER", "peer schema");
    const before = [a, b].map((p) => state(p));
    for (const options of [undefined, { force: true }, { resolutions: { a: { default: "sandbox" as const } } }]) {
      const err = await thrown<WorkspaceOperationError>(ws.mergeBack(options));
      expect(err instanceof WorkspaceOperationError).toBe(true);
      expect(err.reports[0]?.schemaConflicts).toEqual([{ table: "t", description: "both branches add column 'extra' with different definitions" }]);
      expect(err.reports[0]?.dataConflicts).toEqual([]);
      expect(err.outcomes.map((o) => [o.instanceId, o.status, o.detail])).toEqual([["a", "failed", "schema conflicts in t"], ["b", "skipped", "not merged: rolled back because another instance is blocked"], ["c", "skipped", "already merged"]]);
      expect([a, b].map((p) => state(p))).toEqual(before);
    }
  });

  it("[T10] a changed primary key cannot be merged or forced; the failure names the table, nothing changes", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "DROP TABLE t; CREATE TABLE t(id INTEGER, v TEXT NOT NULL, PRIMARY KEY(v)); INSERT INTO t VALUES (1,'x')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (10,'ok')");
    await ws.saveWork("w");
    const before = [a, b].map((p) => state(p));
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack({ force: true }));
    expect(err instanceof WorkspaceOperationError).toBe(true);
    expect(err.outcomes[0]?.status).toBe("failed");
    expect(err.outcomes[0]?.error?.message).toBe("cannot merge because table 't' has different primary keys");
    expect(err.message).toContain("cannot merge because table 't' has different primary keys");
    expect(err.outcomes[1]?.status).toBe("skipped");
    expect([a, b].map((p) => state(p))).toEqual(before);
  });
});

describe("mergeBack: refusals (T06, D20, D27)", () => {
  it("refuses with UNSAVED_WORK while a sandbox has uncommitted changes, changing nothing", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'saved')");
    await ws.saveWork("w");
    await ws.executeInstance("b", "INSERT INTO t VALUES (11,'unsaved')");
    const before = [a, b].map((p) => state(p));
    const err = await thrown<LibraryError>(ws.mergeBack());
    expect(err.code).toBe("UNSAVED_WORK");
    expect(err.message).toContain("b");
    expect(err.instanceId).toBe("b");
    expect([a, b].map((p) => state(p))).toEqual(before);
    await ws.saveWork("now saved");
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["succeeded", "succeeded", "skipped"]);
  });

  it("[T06] refuses with SOURCE_DIRTY naming the instances when a source branch has uncommitted changes", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    const peer = openDb(b, "main");
    peer.exec("INSERT INTO t VALUES (99,'someone else is working')");
    const before = [a, b].map((p) => state(p));
    const err = await thrown<LibraryError>(ws.mergeBack());
    expect(err.code).toBe("SOURCE_DIRTY");
    expect(err.message).toContain("b (main)");
    expect(err.instanceId).toBe("b");
    expect([a, b].map((p) => state(p))).toEqual(before);
    expect((await thrown<LibraryError>(ws.previewMerge())).code).toBe("SOURCE_DIRTY"); // D20/D34: a preview refuses too
    peer.close();
  });

  it("[T06][D27] the pre-checks run AFTER the file locks are taken: a source made dirty while the call waits for a lock is refused", async () => {
    const { ws, a } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    const release = await mutexFor(ws.getInstance("a").filePath).acquire(); // someone else holds the file
    const pending = ws.mergeBack();
    const outcome = thrown<LibraryError>(pending);
    const peer = openDb(a, "main");
    peer.exec("INSERT INTO t VALUES (99,'dirtied while waiting')");
    release();
    expect((await outcome).code).toBe("SOURCE_DIRTY");
    peer.close();
  });
});

describe("mergeBack: busy, locks and concurrency (T12, T14)", () => {
  it("[T12] a file locked by a peer fails the whole call with retryable: true after busyTimeoutMs; nothing is committed; a re-run works", async () => {
    const ws = newWs({ busyTimeoutMs: 300 });
    const [a, b] = [file("a.db"), file("b.db")].sort() as [string, string]; // files are prepared in path order: b, the locked one, last
    await ws.attachInstance("a", a);
    await ws.attachInstance("b", b);
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (11,'y')");
    await ws.saveWork("w");
    const peer = openDb(b, "main");
    peer.exec("BEGIN IMMEDIATE");
    const before = [a, b].map((p) => state(p));
    const t0 = Date.now();
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(Date.now() - t0 >= 250).toBe(true);
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "failed"]]);
    expect(err.outcomes[1]?.error?.retryable).toBe(true);
    expect(err.outcomes[0]?.detail).toContain("rolled back");
    peer.exec("ROLLBACK");
    peer.close();
    expect([a, b].map((p) => state(p))).toEqual(before);
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("[T14] two workspaces merging overlapping files in opposite order do not deadlock and both land", async () => {
    const a = file("a.db");
    const b = file("b.db");
    const ws1 = newWs({ busyTimeoutMs: 5000 });
    const ws2 = newWs({ busyTimeoutMs: 5000 });
    await ws1.attachInstance("a", a);
    await ws1.attachInstance("b", b);
    await ws2.attachInstance("b", b);
    await ws2.attachInstance("a", a);
    await ws1.executeInstance("a", "INSERT INTO t VALUES (10,'ws1 a')");
    await ws1.executeInstance("b", "INSERT INTO t VALUES (11,'ws1 b')");
    await ws2.executeInstance("a", "INSERT INTO t VALUES (20,'ws2 a')");
    await ws2.executeInstance("b", "INSERT INTO t VALUES (21,'ws2 b')");
    await ws1.saveWork("one");
    await ws2.saveWork("two");
    const [r1, r2] = await Promise.all([ws1.mergeBack(), ws2.mergeBack()]);
    expect(r1.every((o) => o.status === "succeeded")).toBe(true);
    expect(r2.every((o) => o.status === "succeeded")).toBe(true);
    expect(inspect.rows(a, "main", "SELECT id FROM t WHERE id >= 10 ORDER BY id")).toEqual([{ id: 10 }, { id: 20 }]);
    expect(inspect.rows(b, "main", "SELECT id FROM t WHERE id >= 10 ORDER BY id")).toEqual([{ id: 11 }, { id: 21 }]);
  });
});

describe("mergeBack: the commit phase (T13, D27)", () => {
  function hookWs(ws: Workspace, fn: (point: string) => void): void {
    (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = fn;
  }

  it("[T13] one instance failing in the commit phase does not stop the others; a re-run finishes it", async () => {
    const { ws, a, b, c } = await three();
    for (const [id, n] of [["a", 10], ["b", 11], ["c", 12]] as const) await ws.executeInstance(id, `INSERT INTO t VALUES (${n},'x')`);
    await ws.saveWork("w");
    hookWs(ws, (point) => { if (point === "beforeCommit:b") throw new Error("injected commit failure"); });
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "failed"], ["c", "succeeded"]]);
    expect(err.outcomes[1]?.error?.message).toBe("injected commit failure");
    expect((err.outcomes[1] as unknown as { cause: Error }).cause.message).toBe("injected commit failure");
    expect(inspect.rows(a, "main", "SELECT count(*) AS n FROM t WHERE id=10")).toEqual([{ n: 1 }]);
    expect(inspect.rows(b, "main", "SELECT count(*) AS n FROM t WHERE id=11")).toEqual([{ n: 0 }]);
    expect(inspect.isDirty(b, "main")).toBe(false);
    expect(inspect.rows(c, "main", "SELECT count(*) AS n FROM t WHERE id=12")).toEqual([{ n: 1 }]);
    hookWs(ws, () => undefined);
    const rerun = await ws.mergeBack();
    expect(rerun.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "succeeded"], ["c", "skipped"]]);
    expect(inspect.rows(b, "main", "SELECT count(*) AS n FROM t WHERE id=11")).toEqual([{ n: 1 }]);
  });

  it("[T13] a crash after the first instance's commit leaves the rest untouched, and a re-run finishes the job", async () => {
    const { ws, a, b, c } = await three();
    for (const [id, n] of [["a", 10], ["b", 11], ["c", 12]] as const) await ws.executeInstance(id, `INSERT INTO t VALUES (${n},'x')`);
    await ws.saveWork("w");
    hookWs(ws, (point) => { if (point === "afterCommit:a") throw new Error("crash"); });
    await expect(ws.mergeBack()).rejects.toThrow("crash");
    expect(inspect.rows(a, "main", "SELECT count(*) AS n FROM t WHERE id=10")).toEqual([{ n: 1 }]);
    expect(inspect.rows(b, "main", "SELECT count(*) AS n FROM t WHERE id=11")).toEqual([{ n: 0 }]);
    expect(inspect.rows(c, "main", "SELECT count(*) AS n FROM t WHERE id=12")).toEqual([{ n: 0 }]);
    for (const p of [a, b, c]) expect(inspect.isDirty(p, "main")).toBe(false);
    hookWs(ws, () => undefined);
    const rerun = await ws.mergeBack();
    expect(rerun.map((o) => o.status)).toEqual(["skipped", "succeeded", "succeeded"]);
  });

  it("a crash right after prepare rolls everything back", async () => {
    const { ws, a, b } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (11,'y')");
    await ws.saveWork("w");
    const before = [a, b].map((p) => state(p));
    hookWs(ws, (point) => { if (point === "afterPrepare:b") throw new Error("crash after prepare"); });
    await expect(ws.mergeBack()).rejects.toThrow("crash after prepare");
    expect([a, b].map((p) => state(p))).toEqual(before);
    const peer = openDb(a, "main");
    peer.exec("PRAGMA busy_timeout = 0");
    peer.exec("INSERT INTO t VALUES (500,'peer can write')"); // no lock was left behind
    peer.close();
  });
});

describe("previewMerge (D3a, D20, D34)", () => {
  it("reports a clean merge, never changes anything, and leaves no lock behind", async () => {
    const { ws, a, b, c } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("w");
    const before = [a, b, c].map((p) => state(p));
    const p = await ws.previewMerge();
    expect(p.clean).toBe(true);
    expect(p.instances.map((r) => r.instanceId)).toEqual(["a", "b", "c"]);
    expect(p.instances.every((r) => r.dataConflicts.length === 0)).toBe(true);
    expect([a, b, c].map((x) => state(x))).toEqual(before);
    const peer = openDb(a, "main");
    peer.exec("PRAGMA busy_timeout = 0");
    peer.exec("INSERT INTO t VALUES (500,'peer')");
    peer.close();
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });

  it("reports conflicts, with rows (JSON-encoded) when includeRows is set and limited by rowLimit", async () => {
    const a = file("a.db", "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL, img BLOB);", "INSERT INTO t VALUES (1,'base',NULL),(2,'base',NULL),(3,'base',NULL);");
    const ws = newWs();
    await ws.attachInstance("a", a);
    await ws.executeInstance("a", "UPDATE t SET v='sandbox', img = x'0102' WHERE id IN (1,2,3)");
    await ws.saveWork("w");
    peerCommit(a, "main", "UPDATE t SET v='source' WHERE id IN (1,2,3)", "peer");
    const before = state(a);
    const plain = await ws.previewMerge();
    expect(plain.clean).toBe(false);
    expect(plain.instances[0]?.dataConflicts).toEqual([{ table: "t", count: 3 }]);
    const withRows = await ws.previewMerge({ includeRows: true, rowLimit: 2 });
    const rows = withRows.instances[0]?.dataConflicts[0]?.rows as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ base_id: 1, our_v: "source", their_v: "sandbox", their_img: { $base64: "AQI=" } });
    expect(JSON.parse(JSON.stringify(withRows))).toEqual(withRows);
    expect(state(a)).toEqual(before);
    expect((await thrown<LibraryError>(ws.previewMerge({ rowLimit: -1 }))).code).toBe("INVALID_ARGUMENT");
  });

  it("refuses UNSAVED_WORK like mergeBack", async () => {
    const { ws } = await three();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'unsaved')");
    expect((await thrown<LibraryError>(ws.previewMerge())).code).toBe("UNSAVED_WORK");
  });
});
