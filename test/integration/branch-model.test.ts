import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { createStockSqliteDb } from "../support/fixtures-stock.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import type { WorkspaceOptions } from "../../src/types.js";

const win = process.platform === "win32";

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* partial failure tests leave instances behind */ } });
  return ws;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `other:${(e as Error).message}`; }
}

const names = (file: string) => inspect.branches(file).map((b) => String(b.name));
const owner = (ws: Workspace, id: string) => ws.getInstance(id).state.owner;
const q = (ws: Workspace, id: string, sql: string, params: unknown[] = []) => {
  const conn = ws.getInstance(id).connection();
  return conn.enqueue(() => conn.all(sql, params));
};
const plain = (name = "p.db") => fixture({ noBranch: true, name }).file;
function commitRaw(file: string, branch: string, sql: string, msg: string): void {
  const c = openDb(file, branch);
  try { c.exec(sql); c.prepare("SELECT dolt_commit('-Am', ?)").get(msg); } finally { c.close(); }
}
function branchFrom(file: string, name: string, from = "main"): void {
  const c = openDb(file, "main");
  try { c.prepare("SELECT dolt_branch(?, ?)").get(name, from); } finally { c.close(); }
}

describe("Workspace construction", () => {
  it("generates a sandbox name with the prefix, or uses a custom name that starts with it", () => {
    const a = new Workspace();
    const b = new Workspace();
    expect(/^ws-[a-z0-9]{8}$/.test(a.sandboxBranchName)).toBe(true);
    expect(a.sandboxBranchName).not.toBe(b.sandboxBranchName);
    expect(a.sandboxPrefix).toBe("ws-");
    expect(new Workspace({ sandboxBranchName: "ws-mine" }).sandboxBranchName).toBe("ws-mine");
    expect(new Workspace({ sandboxPrefix: "agent_" }).sandboxBranchName.startsWith("agent_")).toBe(true);
  });

  it("rejects bad options with the documented codes", () => {
    const code = (o: WorkspaceOptions) => { try { new Workspace(o); return "none"; } catch (e) { return (e as LibraryError).code; } };
    expect(code({ sandboxBranchName: "mine" })).toBe("INVALID_SANDBOX_NAME");
    expect(code({ busyTimeoutMs: -1 })).toBe("INVALID_ARGUMENT");
    expect(code({ sandboxPrefix: "" })).toBe("INVALID_ARGUMENT");
    expect(code({ committer: { name: "" } })).toBe("INVALID_ARGUMENT");
  });
});

describe("attachInstance: source branch resolution (D7, D6)", () => {
  it("[T09] resolves option, then instance config, then workspace default; the sandbox starts at that branch's committed tip", async () => {
    const files = { a: plain("a.db"), b: plain("b.db"), c: plain("c.db") };
    for (const [key, file] of Object.entries(files)) {
      for (const b of ["dev", "cfg", "wsdef"]) branchFrom(file, b);
      commitRaw(file, "dev", `INSERT INTO t VALUES (11, 'dev-${key}')`, "dev work");
      commitRaw(file, "cfg", `INSERT INTO t VALUES (12, 'cfg-${key}')`, "cfg work");
      commitRaw(file, "wsdef", `INSERT INTO t VALUES (13, 'wsdef-${key}')`, "wsdef work");
    }
    const ws = newWs({ defaultSourceBranch: "wsdef" });
    await ws.attachInstance("a", files.a, { sourceBranch: "dev", config: { defaultSourceBranch: "cfg" } });
    await ws.attachInstance("b", files.b, { config: { defaultSourceBranch: "cfg" } });
    await ws.attachInstance("c", files.c);
    expect(owner(ws, "a")?.sourceBranch).toBe("dev");
    expect(owner(ws, "b")?.sourceBranch).toBe("cfg");
    expect(owner(ws, "c")?.sourceBranch).toBe("wsdef");
    expect(inspect.branchHead(files.a, ws.sandboxBranchName)).toBe(inspect.branchHead(files.a, "dev"));
    expect(inspect.branchHead(files.b, ws.sandboxBranchName)).toBe(inspect.branchHead(files.b, "cfg"));
    expect(inspect.branchHead(files.c, ws.sandboxBranchName)).toBe(inspect.branchHead(files.c, "wsdef"));
    expect(ws.getInstance("a").id).toBe("a");
    expect(ws.getInstance("a").filePath).toBe(fs.realpathSync.native(files.a));
    // deleting a fresh sandbox from its (non-default) source branch works: nothing is unmerged
    await ws.destroy();
    for (const f of Object.values(files)) expect(names(f).some((n) => n.startsWith("ws-"))).toBe(false);
  });

  it("throws NO_SOURCE_BRANCH when no tier yields a name, and SOURCE_BRANCH_MISSING when it does not exist; nothing is created", async () => {
    const file = plain();
    const ws = newWs({ defaultSourceBranch: undefined as unknown as string });
    const bare = new Workspace({ busyTimeoutMs: 500 });
    expect(await codeOf(bare.attachInstance("a", file))).toBe("NO_SOURCE_BRANCH");
    expect(await codeOf(ws.attachInstance("a", file, { sourceBranch: "nope" }))).toBe("SOURCE_BRANCH_MISSING");
    expect(names(file)).toEqual(["main"]);
  });

  it("refuses a source branch equal to the sandbox branch", async () => {
    const file = plain();
    const ws = newWs({ sandboxBranchName: "ws-x" });
    branchFrom(file, "ws-x");
    expect(await codeOf(ws.attachInstance("a", file, { sourceBranch: "ws-x", resume: true }))).toBe("INVALID_ARGUMENT");
  });
});

describe("attachInstance: create, exists, resume (D5, D35)", () => {
  it("[T09] the sandbox starts at the source's committed tip; uncommitted source edits are not included", async () => {
    const file = plain();
    const m = openDb(file, "main");
    m.exec("INSERT INTO t VALUES (99, 'uncommitted on source')");
    m.close();
    const ws = newWs();
    await ws.attachInstance("a", file);
    expect(inspect.branchHead(file, ws.sandboxBranchName)).toBe(inspect.branchHead(file, "main"));
    expect(await q(ws, "a", "SELECT count(*) AS c FROM t WHERE id = 99")).toEqual([{ c: 0 }]);
    expect(await q(ws, "a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
    expect(inspect.isDirty(file, "main")).toBe(true); // the source's own edit is untouched
  });

  it("throws SANDBOX_EXISTS unless resume is true", async () => {
    const file = plain();
    const ws1 = newWs({ sandboxBranchName: "ws-same" });
    await ws1.attachInstance("a", file);
    const ws2 = newWs({ sandboxBranchName: "ws-same" });
    expect(await codeOf(ws2.attachInstance("a", file))).toBe("SANDBOX_EXISTS");
    expect(names(file)).toEqual(["main", "ws-same"]);
  });

  it("resume: true sees earlier uncommitted work, and the same source values are re-supplied by the caller (D6)", async () => {
    const file = plain();
    const ws1 = newWs({ sandboxBranchName: "ws-crash" });
    await ws1.attachInstance("a", file);
    await q(ws1, "a", "INSERT INTO t VALUES (50, 'uncommitted before the crash')");
    const c = ws1.getInstance("a").connection();
    await c.enqueue(() => c.close()); // simulate the process dying
    const ws2 = newWs({ sandboxBranchName: "ws-crash" });
    await ws2.attachInstance("a", file, { resume: true });
    expect(await q(ws2, "a", "SELECT v FROM t WHERE id = 50")).toEqual([{ v: "uncommitted before the crash" }]);
  });

  it("[T09] resume: true on a file without the sandbox throws SANDBOX_MISSING and creates nothing (D35)", async () => {
    const file = plain();
    const ws = newWs();
    let err: LibraryError | undefined;
    try { await ws.attachInstance("a", file, { resume: true }); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("SANDBOX_MISSING");
    expect(err?.instanceId).toBe("a");
    expect(err?.message).toContain(ws.sandboxBranchName);
    expect(err?.message).toContain("crash");
    expect(names(file)).toEqual(["main"]);
    expect(() => ws.getInstance("a")).toThrow();
  });

  it("[T09] after a failed attach it deletes only the branch it created; a pre-existing sandbox is kept", async () => {
    const bad = plain("bad.db");
    commitRaw(bad, "main", "INSERT INTO dolt_nonlocal_tables VALUES ('zzz', 'main', NULL, 'immediate')", "add a nonlocal rule");
    const ws = newWs({ sandboxBranchName: "ws-clean" });
    expect(await codeOf(ws.attachInstance("bad", bad))).toBe("UNSUPPORTED_DATABASE");
    expect(names(bad)).toEqual(["main"]); // the branch it created was deleted
    // a sandbox that already existed (resume) is NOT deleted when attach is refused
    branchFrom(bad, "ws-clean");
    expect(await codeOf(ws.attachInstance("bad", bad, { resume: true }))).toBe("UNSUPPORTED_DATABASE");
    expect(names(bad)).toEqual(["main", "ws-clean"]);
    expect(() => ws.getInstance("bad")).toThrow();
  });

  it("rejects a duplicate or empty instance id and an unknown instance", async () => {
    const file = plain();
    const other = plain("o.db");
    const ws = newWs();
    await ws.attachInstance("a", file);
    expect(await codeOf(ws.attachInstance("a", other))).toBe("INVALID_ARGUMENT");
    expect(await codeOf(ws.attachInstance("", other))).toBe("INVALID_ARGUMENT");
    expect(() => ws.getInstance("zzz")).toThrow();
    expect(await codeOf(ws.detachInstance("zzz"))).toBe("INVALID_ARGUMENT");
    expect(names(other)).toEqual(["main"]);
  });

  it("two attaches of one id at the same time: exactly one wins", async () => {
    const f1 = plain("one.db");
    const f2 = plain("two.db");
    const ws = newWs();
    const results = await Promise.all([codeOf(ws.attachInstance("same", f1)), codeOf(ws.attachInstance("same", f2))]);
    expect(results.filter((r) => r === "none")).toHaveLength(1);
    expect(results.filter((r) => r === "INVALID_ARGUMENT")).toHaveLength(1);
  });

  it("a workspace-owned instance cannot be closed directly", async () => {
    const ws = newWs();
    await ws.attachInstance("a", plain());
    expect(await codeOf(ws.getInstance("a").close())).toBe("INVALID_ARGUMENT");
  });
});

describe("attachInstance: file validations (T22, D24, D29)", () => {
  it("[T22] refuses a stock SQLite file, a missing path, a file: URI and :memory: without leaving a stray branch", async () => {
    const dir = makeTempDir();
    const stock = createStockSqliteDb(dir, "stock.db");
    const missing = path.join(dir, "missing.db");
    const good = plain("good.db");
    const ws = newWs();
    expect(await codeOf(ws.attachInstance("stock", stock))).toBe("NOT_A_DOLTLITE_DATABASE");
    expect(await codeOf(ws.attachInstance("missing", missing))).toBe("FILE_NOT_FOUND");
    expect(fs.existsSync(missing)).toBe(false);
    expect(await codeOf(ws.attachInstance("uri", `file:${good}`))).toBe("INVALID_ARGUMENT");
    expect(await codeOf(ws.attachInstance("mem", ":memory:"))).toBe("UNSUPPORTED_DATABASE");
    expect(names(good)).toEqual(["main"]);
    await ws.attachInstance("good", good);
    expect(names(good)).toEqual(["main", ws.sandboxBranchName]);
  });

  it("[T22] a fresh DoltLite file has the default branch and an initial commit, so the sandbox can be created", async () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "fresh.db", { schema: "CREATE TABLE x(a)" });
    const ws = newWs();
    await ws.attachInstance("fresh", file);
    expect(await q(ws, "fresh", "SELECT count(*) AS c FROM dolt_log")).toEqual([{ c: 2 }]);
  });

  it("[T32] refuses a database with a dolt_nonlocal_tables rule (D29)", async () => {
    const file = plain();
    commitRaw(file, "main", "INSERT INTO dolt_nonlocal_tables VALUES ('shared_%', 'main', NULL, 'immediate')", "rule");
    const ws = newWs();
    let err: LibraryError | undefined;
    try { await ws.attachInstance("a", file); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNSUPPORTED_DATABASE");
    expect(err?.message).toContain("dolt_nonlocal_tables");
  });

  it("[T23] applies the committer on the sandbox connection", async () => {
    const file = plain();
    const ws = newWs({ committer: { name: "Agent One", email: "agent.one@example.invalid" } });
    await ws.attachInstance("a", file);
    const conn = ws.getInstance("a").connection();
    await conn.enqueue(async () => { await conn.run("INSERT INTO t VALUES (60, 'x')"); await conn.scalar("SELECT dolt_commit('-Am', ?)", ["agent work"]); });
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT committer, email FROM dolt_log LIMIT 1")).toEqual([{ committer: "Agent One", email: "agent.one@example.invalid" }]);
  });

  it("[T16] works for a path with a space and an '@', and a sandbox name with '/' and '@'", async () => {
    const dir = path.join(makeTempDir(), "my dir @v2");
    fs.mkdirSync(dir);
    const file = createDoltliteDb(dir, "we@ird name.db", { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)", seed: "INSERT INTO t VALUES (1,'a')" });
    const ws = newWs({ sandboxBranchName: "ws-feature/x@y" });
    await ws.attachInstance("odd", file);
    expect(await q(ws, "odd", "SELECT active_branch() AS b")).toEqual([{ b: "ws-feature/x@y" }]);
    expect(names(file)).toEqual(["main", "ws-feature/x@y"]);
    await ws.detachInstance("odd");
    expect(names(file)).toEqual(["main"]);
  });
});

describe("detachInstance and destroy (D10, D11, D29)", () => {
  it("deletes a fresh sandbox and closes its connection", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    const conn = ws.getInstance("a").connection();
    await ws.detachInstance("a");
    expect(conn.isClosed).toBe(true);
    expect(names(file)).toEqual(["main"]);
    expect(() => ws.getInstance("a")).toThrow();
  });

  it("refuses with UNMERGED_WORK for uncommitted changes, changes nothing, and leaves the connection open", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    await q(ws, "a", "INSERT INTO t VALUES (70, 'uncommitted')");
    let err: LibraryError | undefined;
    try { await ws.detachInstance("a"); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNMERGED_WORK");
    expect(err?.message).toContain("a: uncommitted changes");
    expect(err?.instanceId).toBe("a");
    expect(names(file)).toEqual(["main", ws.sandboxBranchName]);
    expect(await q(ws, "a", "SELECT count(*) AS c FROM t WHERE id = 70")).toEqual([{ c: 1 }]);
  });

  it("refuses with UNMERGED_WORK for commits that are not in the source", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    const conn = ws.getInstance("a").connection();
    await conn.enqueue(async () => { await conn.run("INSERT INTO t VALUES (71, 'x')"); await conn.scalar("SELECT dolt_commit('-Am', 'work')"); });
    let err: LibraryError | undefined;
    try { await ws.destroy(); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNMERGED_WORK");
    expect(err?.message).toContain("1 commit(s) not merged into main");
    expect(names(file)).toEqual(["main", ws.sandboxBranchName]);
  });

  it("[T32] content in a table matched by dolt_ignore counts as unmerged work (D29)", async () => {
    const file = plain();
    commitRaw(file, "main", "INSERT INTO dolt_ignore VALUES ('scratch_%', 1)", "ignore scratch tables");
    const ws = newWs();
    await ws.attachInstance("a", file);
    await q(ws, "a", "CREATE TABLE scratch_notes(id INTEGER PRIMARY KEY)");
    await q(ws, "a", "INSERT INTO scratch_notes VALUES (1)");
    expect(await q(ws, "a", "SELECT count(*) AS c FROM dolt_status")).toEqual([{ c: 0 }]);
    let err: LibraryError | undefined;
    try { await ws.detachInstance("a"); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNMERGED_WORK");
    expect(err?.message).toContain("dolt_ignore");
    await ws.detachInstance("a", { discard: true });
    expect(names(file)).toEqual(["main"]);
  });

  it("discard: true deletes unmerged work with -D", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    const conn = ws.getInstance("a").connection();
    await conn.enqueue(async () => { await conn.run("INSERT INTO t VALUES (72, 'x')"); await conn.scalar("SELECT dolt_commit('-Am', 'work')"); await conn.run("INSERT INTO t VALUES (73, 'y')"); });
    await ws.destroy({ discard: true });
    expect(names(file)).toEqual(["main"]);
  });

  it("destroy checks every instance first: if one has unmerged work nothing is deleted anywhere", async () => {
    const f1 = plain("one.db");
    const f2 = plain("two.db");
    const ws = newWs();
    await ws.attachInstance("one", f1);
    await ws.attachInstance("two", f2);
    await q(ws, "two", "INSERT INTO t VALUES (74, 'x')");
    let err: LibraryError | undefined;
    try { await ws.destroy(); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNMERGED_WORK");
    expect(err?.message).toContain("two:");
    expect(err?.message).not.toContain("one:");
    expect(names(f1)).toEqual(["main", ws.sandboxBranchName]);
    expect(names(f2)).toEqual(["main", ws.sandboxBranchName]);
    expect(await q(ws, "one", "SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]); // connections stayed open
  });

  it("[T08] a branch another connection has checked out: refused on POSIX, deleted on Windows when clean (no in-use detection)", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    const other = openDb(file, ws.sandboxBranchName); // someone else parked on the sandbox, nothing uncommitted
    try {
      let err: (Error & { instanceId?: string; retryable?: boolean }) | undefined;
      try { await ws.detachInstance("a"); } catch (e) { err = e as Error; }
      if (win) {
        expect(err).toBeUndefined();
        expect(names(file)).toEqual(["main"]);
      } else {
        expect(err?.message).toContain("in use in other sessions");
        expect(err?.instanceId).toBe("a");
        expect(err?.retryable).toBe(false);
        expect(names(file)).toEqual(["main", ws.sandboxBranchName]);
        expect(await q(ws, "a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]); // put back on its sandbox
      }
    } finally { other.close(); }
  });

  it("[T08] with discard: true the branch is deleted even though another connection has it checked out", async () => {
    const file = plain();
    const ws = newWs();
    await ws.attachInstance("a", file);
    const other = openDb(file, ws.sandboxBranchName);
    try {
      await ws.detachInstance("a", { discard: true });
      expect(names(file)).toEqual(["main"]);
    } finally { other.close(); }
  });

  it("[T25] a peer that deleted the sandbox: the other workspace can still read, but writes name the missing branch; destroy reports it per instance and can be repeated", async () => {
    const f1 = plain("one.db");
    const f2 = plain("two.db");
    const ws = newWs();
    await ws.attachInstance("one", f1);
    await ws.attachInstance("two", f2);
    const peer = openDb(f2, "main");
    peer.prepare("SELECT dolt_branch('-D', ?)").get(ws.sandboxBranchName);
    peer.close();
    expect(await q(ws, "two", "SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]);
    let writeErr = "";
    try { await q(ws, "two", "INSERT INTO t VALUES (80, 'x')"); } catch (e) { writeErr = (e as Error).message; }
    expect(writeErr).toContain(ws.sandboxBranchName);
    let err: WorkspaceOperationError | undefined;
    try { await ws.destroy({ discard: true }); } catch (e) { err = e as WorkspaceOperationError; }
    expect(err instanceof WorkspaceOperationError).toBe(true);
    expect(err?.operation).toBe("destroy");
    expect(err?.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["one", "succeeded"], ["two", "failed"]]);
    expect(typeof err?.outcomes[1]?.error?.message).toBe("string");
    expect(JSON.parse(JSON.stringify(err?.outcomes))).toEqual(err?.outcomes);
    expect(names(f1)).toEqual(["main"]);
    // repeating the call finishes what is left; the failed instance keeps failing until the branch question is settled
    let again: WorkspaceOperationError | undefined;
    try { await ws.destroy({ discard: true }); } catch (e) { again = e as WorkspaceOperationError; }
    expect(again?.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["two", "failed"]]);
    expect(again?.outcomes[0]?.error?.message).toBe(err?.outcomes[1]?.error?.message);
  });

  it("detaching one of several instances leaves the others attached and working", async () => {
    const f1 = plain("one.db");
    const f2 = plain("two.db");
    const ws = newWs();
    await ws.attachInstance("one", f1);
    await ws.attachInstance("two", f2);
    await ws.detachInstance("one");
    expect(() => ws.getInstance("one")).toThrow();
    expect(await q(ws, "two", "SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]);
    expect(names(f1)).toEqual(["main"]);
    expect(names(f2)).toEqual(["main", ws.sandboxBranchName]);
    await ws.destroy();
    expect(names(f2)).toEqual(["main"]);
  });

  it("destroy on an empty workspace does nothing", async () => {
    await new Workspace().destroy();
  });
});
