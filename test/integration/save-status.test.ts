import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import type { WorkspaceOptions } from "../../src/types.js";

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

async function two() {
  const a = fixture({ noBranch: true, name: "a.db" }).file;
  const b = fixture({ noBranch: true, name: "b.db" }).file;
  const ws = newWs();
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  return { ws, a, b };
}

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

describe("saveWork (D4, D28, T13, T24, T33)", () => {
  it("[T33] commits changed instances with one call, skips unchanged ones, and reports hash or skip", async () => {
    const { ws, a, b } = await two();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'new')");
    const outcomes = await ws.saveWork("first save");
    expect(outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "skipped"]]);
    const hash = outcomes[0]?.commitHash;
    expect(/^[0-9a-f]{40}$/.test(hash ?? "")).toBe(true);
    expect(hash).toBe(inspect.branchHead(a, ws.sandboxBranchName));
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: "first save" }]);
    expect(outcomes[1]).toEqual({ instanceId: "b", status: "skipped", detail: "nothing to commit" });
    expect(inspect.branchHead(b, ws.sandboxBranchName)).toBe(inspect.branchHead(b, "main"));
    expect(JSON.parse(JSON.stringify(outcomes))).toEqual(outcomes);
  });

  it("[T13] is idempotent: a second call finds nothing to save", async () => {
    const { ws } = await two();
    await ws.executeInstance("a", "UPDATE t SET v = 'changed' WHERE id = 1");
    await ws.saveWork("once");
    const again = await ws.saveWork("twice");
    expect(again.map((o) => o.status)).toEqual(["skipped", "skipped"]);
  });

  it("commits new tables too (-A) and binds the message (no SQL built from it)", async () => {
    const { ws, a } = await two();
    await ws.executeInstance("a", "CREATE TABLE brand_new(x INTEGER)");
    const message = "it's a \"message\"; DROP TABLE t; --";
    await ws.saveWork(message);
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message }]);
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]);
  });

  it("rejects an empty or whitespace-only message before anything runs", async () => {
    const { ws, a } = await two();
    await ws.executeInstance("a", "INSERT INTO t VALUES (11,'x')");
    for (const m of ["", "   ", "\n\t"]) expect((await thrown<LibraryError>(ws.saveWork(m))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown<LibraryError>(ws.saveWork(5 as unknown as string))).code).toBe("INVALID_ARGUMENT");
    expect(inspect.isDirty(a, ws.sandboxBranchName)).toBe(true);
    expect(inspect.log(a, `main..${ws.sandboxBranchName}`)).toHaveLength(0);
  });

  it("partial failure: the others are saved, the error lists every outcome, and a re-run is safe", async () => {
    const { ws, a, b } = await two();
    await ws.executeInstance("a", "INSERT INTO t VALUES (12,'x')");
    await ws.executeInstance("b", "INSERT INTO t VALUES (13,'y')");
    const peer = openDb(b, "main");
    peer.prepare("SELECT dolt_branch('-D', ?)").get(ws.sandboxBranchName); // the peer deletes b's sandbox
    peer.close();
    const err = await thrown<WorkspaceOperationError>(ws.saveWork("save"));
    expect(err instanceof WorkspaceOperationError).toBe(true);
    expect(err.operation).toBe("saveWork");
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "failed"]]);
    const failed = err.outcomes[1];
    expect(typeof failed?.error?.message).toBe("string");
    expect(failed?.error?.retryable).toBe(false);
    expect((failed as unknown as { cause: Error }).cause instanceof Error).toBe(true);
    expect(JSON.parse(JSON.stringify(err.outcomes))).toEqual(err.outcomes);
    expect(inspect.log(a, `main..${ws.sandboxBranchName}`)).toHaveLength(1);
    const rerun = await thrown<WorkspaceOperationError>(ws.saveWork("save again"));
    expect(rerun.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "failed"]]);
  });

  it("never commits tables matched by dolt_ignore (D29); status reports them as ignoredChanges", async () => {
    const { ws, a } = await two();
    await ws.executeInstance("a", "INSERT INTO dolt_ignore VALUES ('scratch_%', 1)");
    await ws.saveWork("ignore rule");
    await ws.executeInstance("a", "CREATE TABLE scratch_x(id INTEGER PRIMARY KEY); INSERT INTO scratch_x VALUES (1)");
    expect((await ws.status())[0]?.ignoredChanges).toBe(true);
    const outcomes = await ws.saveWork("nothing committable");
    expect(outcomes[0]?.status).toBe("skipped");
    expect(inspect.rows(a, ws.sandboxBranchName, "SELECT count(*) AS c FROM dolt_log('main..' || 'x')".replace("'main..' || 'x'", "?"), [`main..${ws.sandboxBranchName}`])).toEqual([{ c: 1 }]);
    expect((await ws.status())[0]?.ignoredChanges).toBe(true);
  });

  it("saves nothing and returns [] for an empty workspace", async () => {
    expect(await new Workspace().saveWork("nothing")).toEqual([]);
  });
});

describe("listInstances, status, describe (D15, D20, D29, D38)", () => {
  it("lists id, file path, sandbox and source branch", async () => {
    const { ws, a, b } = await two();
    const list = await ws.listInstances();
    expect(list.map((i) => i.id)).toEqual(["a", "b"]);
    expect(list[0]?.filePath).toBe(ws.getInstance("a").filePath);
    expect(list[1]).toEqual({ id: "b", instanceId: "b", filePath: ws.getInstance("b").filePath, sandboxBranch: ws.sandboxBranchName, sourceBranch: "main" });
    void a; void b;
  });

  it("reports uncommitted rows with a boolean staged, unmerged commits, behind-source, sourceDirty and ignoredChanges", async () => {
    const { ws, a } = await two();
    let s = (await ws.status())[0];
    expect(s).toMatchObject({ id: "a", uncommitted: [], unmergedCommits: 0, behindSource: 0, sourceDirty: false, ignoredChanges: false });

    await ws.executeInstance("a", "INSERT INTO t VALUES (20,'x'); CREATE TABLE fresh(a)");
    s = (await ws.status())[0];
    expect(s?.uncommitted).toEqual([{ table_name: "fresh", staged: false, status: "new table" }, { table_name: "t", staged: false, status: "modified" }]);

    await ws.saveWork("save");
    s = (await ws.status())[0];
    expect(s).toMatchObject({ uncommitted: [], unmergedCommits: 1, behindSource: 0 });

    // a peer commits on the source: the sandbox is behind
    const peer = openDb(a, "main");
    peer.exec("INSERT INTO t VALUES (21,'peer')");
    s = (await ws.status())[0];
    expect(s?.sourceDirty).toBe(true); // uncommitted edit on the source branch (D20)
    peer.prepare("SELECT dolt_commit('-Am','peer work')").get();
    peer.close();
    s = (await ws.status())[0];
    expect(s).toMatchObject({ unmergedCommits: 1, behindSource: 1, sourceDirty: false });
  });

  it("describe() returns the sandbox, the prefix and the instance statuses, all JSON-serializable", async () => {
    const { ws } = await two();
    const d = await ws.describe();
    expect(d.sandboxBranch).toBe(ws.sandboxBranchName);
    expect(d.sandboxPrefix).toBe("ws-");
    expect(d.instances.map((i) => i.id)).toEqual(["a", "b"]);
    expect(d.instances).toEqual(await ws.status());
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
  });

  it("status runs under query_only and leaves the connection writable", async () => {
    const { ws } = await two();
    await ws.status();
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (30,'writable')")).toMatchObject({ changes: 1 });
  });

  it("an empty workspace has empty lists", async () => {
    const ws = new Workspace();
    expect(await ws.listInstances()).toEqual([]);
    expect(await ws.status()).toEqual([]);
    expect(await ws.describe()).toMatchObject({ instances: [] });
  });

  it("a status call on an instance whose sandbox a peer deleted fails with the raw error and instanceId", async () => {
    const { ws, b } = await two();
    const peer = openDb(b, "main");
    peer.prepare("SELECT dolt_branch('-D', ?)").get(ws.sandboxBranchName);
    peer.close();
    const e = await thrown<Error & { instanceId?: string }>(ws.status());
    expect(e.instanceId).toBe("b");
  });
});
