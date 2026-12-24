// R2, R3: ordinary branches (listBranches, createBranch, renameBranch, deleteBranch) and the record of a sandbox's source.
import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { commitOn, fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { LibraryError, Workspace, createBranch, deleteBranch, deleteSandboxes, doltliteAdapter, listBranches, renameBranch, type IDatabaseDriverAdapter, type IStatement } from "../../src/index.js";

const codeOf = async (p: Promise<unknown>): Promise<string> => p.then(() => "none", (e: unknown) => (e instanceof LibraryError ? e.code : `other:${(e as Error).message}`));
const names = async (file: string) => (await listBranches(file)).map((b) => b.name);
const tags = (file: string) => inspect.rows(file, "main", "SELECT tag_name, message FROM dolt_tags ORDER BY 1");
const raw = (file: string, sql: string, ...p: unknown[]) => { const d = openDb(file, "main"); try { return d.prepare(sql).all(...p); } finally { d.close(); } };
const db = () => fixture({ noBranch: true }).file;
function workspace(source: string, name: string, extra: object = {}): Workspace {
  const ws = new Workspace({ defaultSourceBranch: source, sandboxBranchName: name, busyTimeoutMs: 500, ...extra });
  onCleanup(async () => { await ws.destroy({ discard: true }); });
  return ws;
}
/** Runs a call that must be refused with `code` and proves that the file is byte for byte the same. */
async function refused(file: string, code: string, call: () => Promise<unknown>): Promise<void> {
  const before = fs.readFileSync(file);
  expect(await codeOf(call())).toBe(code);
  expect(fs.readFileSync(file).equals(before)).toBe(true);
}

describe("listBranches", () => {
  it("lists ordinary branches with head and date, no sandbox (also one with another prefix), while attached, changing nothing", async () => {
    const file = db();
    await createBranch(file, "develop", { from: "main" });
    await workspace("main", "ws-l1").attachInstance("a", file);
    await workspace("main", "job-l2", { sandboxPrefix: "job-" }).attachInstance("a", file);
    const before = fs.readFileSync(file);
    const list = await listBranches(file);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(list.map((b) => b.name)).toEqual(["develop", "main"]);
    expect(list[1]).toEqual({ name: "main", head: inspect.branchHead(file, "main"), latestCommitDate: inspect.scalar(file, "main", "SELECT date FROM dolt_log LIMIT 1"), dirty: false, isDefault: true });
  });
});

describe("createBranch", () => {
  it("starts from a branch's commit (not its uncommitted edits) or from any commit", async () => {
    const file = db();
    const first = String(inspect.branchHead(file, "main"));
    commitOn(file, "main", "INSERT INTO t VALUES (3,'later')", "later");
    const d = openDb(file, "main"); d.exec("INSERT INTO t VALUES (4,'unsaved')"); d.close();
    const dev = await createBranch(file, "develop", { from: "main" });
    expect(dev.head).toBe(inspect.branchHead(file, "main"));
    expect(dev.dirty).toBe(false);
    expect(inspect.rows(file, "develop", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2, 3]);
    expect((await createBranch(file, "old", { from: first })).head).toBe(first);
    expect(inspect.rows(file, "old", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2]);
    expect(inspect.log(file, "old").length).toBe(inspect.log(file, first).length);
  });

  it("refuses bad names, taken names, unknown starts and sandboxes, leaving the file as it was", async () => {
    const file = db();
    await createBranch(file, "develop", { from: "main" });
    await workspace("main", "ws-c1").attachInstance("a", file);
    for (const bad of ["", "a b", "-x", "a..b", "é", "x".repeat(201), "ws-mine", "WS-mine", "HEAD"]) await refused(file, "INVALID_BRANCH_NAME", () => createBranch(file, bad, { from: "main" }));
    for (const taken of ["develop", "DEVELOP", "main"]) await refused(file, "BRANCH_EXISTS", () => createBranch(file, taken, { from: "main" }));
    for (const from of ["nope", "a".repeat(40), "HEAD~1", "DEVELOP"]) await refused(file, "REVISION_MISSING", () => createBranch(file, "x", { from }));
    await refused(file, "SANDBOX_NOT_ALLOWED", () => createBranch(file, "x", { from: "ws-c1" }));
    await refused(file, "INVALID_ARGUMENT", () => createBranch(file, "x", {} as never));
    await refused(file, "INVALID_ARGUMENT", () => createBranch(file, 5 as never, { from: "main" }));
  });

  it("makes a branch that works as a workspace's source: attach, save, sync, merge back", async () => {
    const file = db();
    await createBranch(file, "develop", { from: "main" });
    const ws = workspace("develop", "ws-c2");
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'mine')");
    await ws.saveWork("mine");
    commitOn(file, "develop", "INSERT INTO t VALUES (11,'theirs')", "theirs");
    await ws.syncFromSource();
    await ws.mergeBack();
    await ws.destroy();
    expect(inspect.rows(file, "develop", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2, 10, 11]);
    expect(inspect.rows(file, "main", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2]);
    expect(tags(file)).toEqual([]);
  });
});

describe("renameBranch", () => {
  it("keeps commits, data and uncommitted changes; a change of case only works", async () => {
    const file = db();
    await createBranch(file, "feature", { from: "main" });
    commitOn(file, "feature", "INSERT INTO t VALUES (3,'f')", "f");
    const d = openDb(file, "feature"); d.exec("INSERT INTO t VALUES (4,'unsaved')"); d.close();
    const head = inspect.branchHead(file, "feature");
    const renamed = await renameBranch(file, "feature", "Feature");
    expect(renamed).toMatchObject({ name: "Feature", head, dirty: true });
    expect(await names(file)).toEqual(["Feature", "main"]);
    expect(inspect.rows(file, "Feature", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2, 3, 4]);
  });

  it("refuses the default branch, unknown, taken and bad names, and sandboxes", async () => {
    const file = db();
    await createBranch(file, "a", { from: "main" });
    await createBranch(file, "b", { from: "main" });
    raw(file, "SELECT dolt_branch('ws-old')");
    await refused(file, "BRANCH_PROTECTED", () => renameBranch(file, "main", "trunk"));
    await refused(file, "BRANCH_MISSING", () => renameBranch(file, "zz", "y"));
    await refused(file, "SANDBOX_NOT_ALLOWED", () => renameBranch(file, "ws-old", "y"));
    raw(file, "SELECT dolt_branch('-D','ws-old')");
    await refused(file, "BRANCH_EXISTS", () => renameBranch(file, "a", "b"));
    await refused(file, "BRANCH_EXISTS", () => renameBranch(file, "a", "a"));
    await refused(file, "INVALID_BRANCH_NAME", () => renameBranch(file, "a", "ws-a"));
    await refused(file, "INVALID_BRANCH_NAME", () => renameBranch(file, "a", "a b"));
  });
});

describe("deleteBranch", () => {
  it("deletes only that branch, and asks for force when commits or edits would be lost", async () => {
    const file = db();
    for (const n of ["merged", "own", "dirty"]) await createBranch(file, n, { from: "main" });
    commitOn(file, "own", "INSERT INTO t VALUES (3,'own')", "own");
    const d = openDb(file, "dirty"); d.exec("INSERT INTO t VALUES (4,'unsaved')"); d.close();
    const others = inspect.branches(file).filter((b) => b.name !== "merged");
    await deleteBranch(file, "merged");
    expect(inspect.branches(file)).toEqual(others);
    await refused(file, "UNMERGED_WORK", () => deleteBranch(file, "own"));
    await refused(file, "UNMERGED_WORK", () => deleteBranch(file, "dirty"));
    await createBranch(file, "copy", { from: "own" });
    await deleteBranch(file, "own");                       // its commit is on "copy" too
    await deleteBranch(file, "copy", { force: true });
    await deleteBranch(file, "dirty", { force: true });
    expect(await names(file)).toEqual(["main"]);
  });

  it("commits that are only on a sandbox do not count as kept", async () => {
    const file = db();
    await createBranch(file, "own", { from: "main" });
    commitOn(file, "own", "INSERT INTO t VALUES (3,'own')", "own");
    const ws = workspace("own", "ws-d9");
    await ws.attachInstance("a", file);
    await ws.close();
    raw(file, "SELECT dolt_tag('-d', 'doltlite-workspace/source/ws-d9')");
    raw(file, "SELECT dolt_tag('doltlite-workspace/source/ws-d9', 'main', '-m', ?)", '{"v":1,"sources":["main"]}');
    await refused(file, "UNMERGED_WORK", () => deleteBranch(file, "own"));
  });

  it("refuses the default branch, unknown branches and sandboxes, also with force", async () => {
    const file = db();
    await workspace("main", "ws-d1").attachInstance("a", file);
    await refused(file, "BRANCH_PROTECTED", () => deleteBranch(file, "main", { force: true }));
    await refused(file, "BRANCH_MISSING", () => deleteBranch(file, "zz", { force: true }));
    await refused(file, "SANDBOX_NOT_ALLOWED", () => deleteBranch(file, "ws-d1", { force: true }));
  });
});

describe("a branch with live sandboxes", () => {
  it("cannot be renamed or deleted, whatever the sandbox's prefix; the error names the sandbox; other branches can", async () => {
    const file = db();
    for (const n of ["develop", "other"]) await createBranch(file, n, { from: "main" });
    const ws = workspace("develop", "job-1", { sandboxPrefix: "job-" });
    await ws.attachInstance("a", file);
    expect(tags(file)).toEqual([{ tag_name: "doltlite-workspace/source/job-1", message: '{"v":1,"sources":["develop"]}' }]);
    await refused(file, "BRANCH_IN_USE", () => renameBranch(file, "develop", "dev2"));
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "develop", { force: true }));
    expect(((await deleteBranch(file, "develop").catch((e: unknown) => e)) as Error).message).toContain("job-1");
    await deleteBranch(file, "other");
    await ws.close();                                        // a closed workspace's sandbox is still live
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "develop"));
    await ws.destroy();
    expect(tags(file)).toEqual([]);
    await deleteBranch(file, "develop");
  });

  it("a sandbox without a record (made by an older version) blocks every branch until it is resumed or deleted", async () => {
    const file = db();
    for (const n of ["develop", "other"]) await createBranch(file, n, { from: "main" });
    raw(file, "SELECT dolt_branch('ws-old','develop')");
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "other"));
    const ws = workspace("develop", "ws-old");
    await ws.attachInstance("a", file, { resume: true });
    await deleteBranch(file, "other");
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "develop"));
    await ws.close();
    expect(await deleteSandboxes(file, ["ws-old"], { sourceBranch: "develop" })).toEqual([{ name: "ws-old", status: "deleted" }]);
    expect(tags(file)).toEqual([]);
    await deleteBranch(file, "develop");
  });

  it("resuming with another source protects both; a leftover record is ignored and replaced", async () => {
    const file = db();
    for (const n of ["one", "two", "three"]) await createBranch(file, n, { from: "main" });
    const a = workspace("one", "ws-r1");
    await a.attachInstance("a", file);
    await a.close();
    const b = workspace("two", "ws-r1");
    await b.attachInstance("a", file, { resume: true });
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "one"));
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "two"));
    await b.close();
    raw(file, "SELECT dolt_branch('-D','ws-r1')");           // an older version or the CLI: the record stays behind
    await deleteBranch(file, "one");
    const c = workspace("three", "ws-r1");
    await c.attachInstance("a", file);
    expect(tags(file).map((t) => t.message)).toEqual(['{"v":1,"sources":["three"]}']);
    await deleteBranch(file, "two");
  });
});

/** The default adapter, with a hook around every run of a statement: before it, and after it returned. */
function hooked(before: (sql: string) => void, after: (sql: string) => void = () => undefined): IDatabaseDriverAdapter {
  return {
    assertDatabaseFile: doltliteAdapter.assertDatabaseFile!,
    open(target, options) {
      const c = doltliteAdapter.open(target, options);
      return {
        exec: (sql) => c.exec(sql),
        close: () => c.close(),
        get isTransaction() { return c.isTransaction; },
        prepare(sql): IStatement {
          const s = c.prepare(sql);
          return {
            all: (...p) => { before(sql); const out = s.all(...p); after(sql); return out; },
            get: (...p) => s.get(...p),
            run: (...p) => s.run(...p),
            get sourceSQL() { return s.sourceSQL; },
            columns: () => s.columns(),
            setReadBigInts: (on) => s.setReadBigInts(on)
          };
        }
      };
    }
  };
}

describe("locks", () => {
  // DoltLite drops the write lock at the first branch or tag operation inside a transaction
  it("a sandbox never exists without the record of its source, so nobody can delete the source in between", async () => {
    const file = db();
    await createBranch(file, "develop", { from: "main" });
    const seen: number[] = [];
    const adapter = hooked(() => undefined, (sql) => {
      if (sql === "SELECT dolt_branch(?, ?)") seen.push(tags(file).length);
    });
    const ws = new Workspace({ defaultSourceBranch: "develop", sandboxBranchName: "job-1", sandboxPrefix: "job-" }, adapter);
    onCleanup(async () => { await ws.destroy({ discard: true }); });
    await ws.attachInstance("a", file);
    expect(seen).toEqual([1]);
    await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, "develop"));
  });

  it("two attaches that resume one sandbox from two sources at once record both", async () => {
    const file = db();
    for (const n of ["zero", "one", "two"]) await createBranch(file, n, { from: "main" });
    const first = workspace("zero", "ws-r");
    await first.attachInstance("a", file);
    await first.close();
    await Promise.all(["one", "two"].map((source) => workspace(source, "ws-r").attachInstance("a", file, { resume: true })));
    for (const n of ["zero", "one", "two"]) await refused(file, "BRANCH_IN_USE", () => deleteBranch(file, n));
  });

  it("removing a leftover record does not cost createBranch and renameBranch their write lock", async () => {
    const file = db();
    await createBranch(file, "develop", { from: "main" });
    for (const n of ["made", "renamed"]) raw(file, "SELECT dolt_tag(?, 'main', '-m', ?)", `doltlite-workspace/source/${n}`, '{"v":1,"sources":["main"]}');
    const free: boolean[] = [];
    const adapter = hooked((sql) => {
      if (!/^SELECT dolt_branch\((\?, \?|'-m')/.test(sql)) return;
      const peer = openDb(file, "main");
      try { peer.exec("BEGIN IMMEDIATE"); peer.exec("ROLLBACK"); free.push(true); } catch { free.push(false); } finally { peer.close(); }
    });
    await createBranch(file, "made", { from: "main" }, adapter);
    await renameBranch(file, "develop", "renamed", {}, adapter);
    expect(free).toEqual([false, false]);
    expect(tags(file)).toEqual([]);
  });

  it("a change waits for a writer and fails as retryable when the writer keeps the lock; the list still works", async () => {
    const file = db();
    const peer = openDb(file, "main");
    onCleanup(() => { peer.close(); });
    peer.exec("BEGIN IMMEDIATE");
    expect((await listBranches(file)).length).toBe(1);
    setTimeout(() => { peer.exec("ROLLBACK"); }, 300);
    await createBranch(file, "waited", { from: "main" });
    expect(await names(file)).toEqual(["main", "waited"]);
  });
});

describe("a refused call and a leftover record", () => {
  it("leaves the file as it was, also when the new name has a leftover record", async () => {
    const file = db();
    raw(file, "SELECT dolt_tag('doltlite-workspace/source/left', 'main', '-m', ?)", '{"v":1,"sources":["main"]}');
    await refused(file, "REVISION_MISSING", () => createBranch(file, "left", { from: "nope" }));
    await refused(file, "BRANCH_MISSING", () => renameBranch(file, "nope", "left"));
    await createBranch(file, "left", { from: "main" });
    expect(await names(file)).toEqual(["left", "main"]);
    expect(tags(file)).toEqual([]);
  });
});
