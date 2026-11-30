import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { DoltLiteInstance, type DoltLiteInstanceOptions } from "../../src/instance.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";

function standalone(file: string, options: DoltLiteInstanceOptions = {}): DoltLiteInstance {
  const inst = new DoltLiteInstance(file, doltliteAdapter, { busyTimeoutMs: 500, ...options });
  onCleanup(() => inst.close());
  return inst;
}

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

describe("standalone DoltLiteInstance (D34)", () => {
  it("defaults the id to the file's base name (never the absolute path, ISSUE E-3), accepts an id, and has no execution guard", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    expect(inst.id).toBe(fs.realpathSync.native(file).split(/[\\/]/).pop());
    expect(inst.filePath).toBe(fs.realpathSync.native(file));
    expect(standalone(file, { id: "mine" }).id).toBe("mine");
    expect(inst.isWorkspaceOwned).toBe(false);
    // everything the guard refuses in a workspace is the host's own call here
    expect(await inst.query("SELECT count(*) AS c FROM dolt_log")).toEqual([{ c: 2 }]);
    await inst.execute("PRAGMA query_only=0");
    expect(await inst.currentBranch()).toBe("main");
  });

  it("validates the file at construction (no database is created)", () => {
    expect(() => new DoltLiteInstance("C:/definitely/not/here.db", doltliteAdapter)).toThrow();
    expect(() => new DoltLiteInstance(":memory:", doltliteAdapter)).toThrow();
    const { file } = fixture({ noBranch: true });
    expect(() => new DoltLiteInstance(file, doltliteAdapter, { id: "" })).toThrow();
    expect(() => new DoltLiteInstance(file, doltliteAdapter, { busyTimeoutMs: -1 })).toThrow();
  });

  it("opens the default branch when none is given, and the given branch otherwise", async () => {
    const { file } = fixture({ name: "b.db" }); // has branch ws-a
    expect(await standalone(file).currentBranch()).toBe("main");
    expect(await standalone(file, { branch: "ws-a" }).currentBranch()).toBe("ws-a");
  });

  it("branch, checkout (dolt_connect_branch), add, commit and status work together", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main", committer: { name: "Host Tool", email: "host@example.invalid" } });
    await inst.branch("feature");
    await inst.branch("from-feature", "feature");
    expect(inspect.branches(file).map((b) => b.name)).toEqual(["feature", "from-feature", "main"]);
    await inst.checkout("feature");
    expect(await inst.currentBranch()).toBe("feature");
    await inst.execute("INSERT INTO t VALUES (10,'on feature')");
    expect(await inst.status()).toEqual([{ table_name: "t", staged: false, status: "modified" }]);
    await inst.add("t");
    expect(await inst.status()).toEqual([{ table_name: "t", staged: true, status: "modified" }]);
    const hash = await inst.commit("feature work");
    expect(/^[0-9a-f]{40}$/.test(hash)).toBe(true);
    expect(hash).toBe(inspect.branchHead(file, "feature"));
    expect(inspect.rows(file, "feature", "SELECT committer, email FROM dolt_log LIMIT 1")).toEqual([{ committer: "Host Tool", email: "host@example.invalid" }]);
    await inst.execute("INSERT INTO t VALUES (11,'more')");
    await inst.add(); // no argument: -A
    expect((await inst.status()).every((r) => r.staged)).toBe(true);
    await inst.commit("more");
    expect(await inst.status()).toEqual([]);
  });

  it("commit returns the raw status text when DoltLite gives one, and passes DoltLite errors through raw", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    const e = await thrown<Error & { instanceId?: string }>(inst.commit("nothing staged"));
    expect(e.message).toContain("nothing to commit");
    expect(e.instanceId).toBe(inst.id);
    const e2 = await thrown<Error>(inst.checkout("no-such-branch"));
    expect(e2.message.length > 0).toBe(true);
  });

  it("merge: a clean merge succeeds and leaves no open transaction", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    await inst.branch("topic");
    const topic = openDb(file, "topic");
    topic.exec("INSERT INTO t VALUES (10,'topic')");
    topic.prepare("SELECT dolt_commit('-Am','topic work')").get();
    topic.close();
    await inst.execute("INSERT INTO t VALUES (3,'main')");
    await inst.add();
    await inst.commit("main work");
    expect(await inst.merge("topic")).toEqual({ success: true });
    expect(inspect.rows(file, "main", "SELECT count(*) AS c FROM t")).toEqual([{ c: 4 }]);
    expect(inst.connection().isTransaction).toBe(false);
    await inst.execute("INSERT INTO t VALUES (4,'writable after merge')");
  });

  it("merge: a fast-forward succeeds", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    await inst.branch("topic");
    const topic = openDb(file, "topic");
    topic.exec("INSERT INTO t VALUES (10,'topic')");
    topic.prepare("SELECT dolt_commit('-Am','topic work')").get();
    topic.close();
    expect(await inst.merge("topic")).toEqual({ success: true });
    expect(inspect.branchHead(file, "main")).toBe(inspect.branchHead(file, "topic"));
  });

  it("merge: a conflict rolls back and returns a report, changing nothing", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    await inst.branch("topic");
    const topic = openDb(file, "topic");
    topic.exec("UPDATE t SET v='topic' WHERE id=1");
    topic.prepare("SELECT dolt_commit('-Am','topic edit')").get();
    topic.close();
    await inst.execute("UPDATE t SET v='main' WHERE id=1");
    await inst.add();
    await inst.commit("main edit");
    const head = inspect.branchHead(file, "main");
    const result = await inst.merge("topic");
    expect(result.success).toBe(false);
    expect(result.conflicts).toEqual({
      instanceId: inst.id, sourceBranch: "topic", sandboxBranch: "main", sourceDirty: false,
      dataConflicts: [{ table: "t", count: 1 }], schemaConflicts: [], constraintViolations: []
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(inspect.branchHead(file, "main")).toBe(head);
    expect(inspect.isDirty(file, "main")).toBe(false);
    expect(inst.connection().isTransaction).toBe(false);
  });

  it("merge: an error that is not a conflict is rethrown raw and the transaction is rolled back", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    const e = await thrown<Error & { instanceId?: string }>(inst.merge("no-such-branch"));
    expect(e.message.length > 0).toBe(true);
    expect(e.instanceId).toBe(inst.id);
    expect(inst.connection().isTransaction).toBe(false);
  });

  it("close is idempotent and a closed standalone instance opens a fresh connection on next use", async () => {
    const { file } = fixture({ noBranch: true });
    const inst = standalone(file, { branch: "main" });
    expect(await inst.currentBranch()).toBe("main");
    await inst.close();
    await inst.close();
    expect(await inst.currentBranch()).toBe("main");
  });
});

describe("workspace-owned instances (D34)", () => {
  it("checkout() and merge() throw; the other methods act on the sandbox", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
    onCleanup(async () => { await ws.destroy({ discard: true }); });
    await ws.attachInstance("a", file);
    const inst = ws.getInstance("a");
    expect(inst.isWorkspaceOwned).toBe(true);
    expect((await thrown<LibraryError>(inst.checkout("main"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect((await thrown<LibraryError>(inst.merge("main"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await inst.currentBranch()).toBe(ws.sandboxBranchName);
    await inst.execute("INSERT INTO t VALUES (9,'x')");
    expect(await inst.status()).toEqual([{ table_name: "t", staged: false, status: "modified" }]);
  });

  it("a detached instance reports that it has no connection", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
    onCleanup(async () => { await ws.destroy({ discard: true }); });
    await ws.attachInstance("a", file);
    const inst = ws.getInstance("a");
    await ws.detachInstance("a");
    expect((await thrown<LibraryError>(inst.query("SELECT 1"))).code).toBe("INVALID_ARGUMENT");
  });
});
