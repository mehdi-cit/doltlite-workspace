import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { waitFor } from "../support/wait.js";
import { Peer } from "../support/peer.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";
import { subscribe, type HintEvent } from "../../src/internal/registry.js";
import { enableHints, type ConflictHint } from "../../src/hints/index.js";
import type { WorkspaceOptions } from "../../src/types.js";

const T = { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE u(id INTEGER PRIMARY KEY, v TEXT);", seed: "INSERT INTO t VALUES (1,'base'),(2,'base'),(3,'base'),(4,'base'); INSERT INTO u VALUES (1,'base');" };

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

/** Two workspaces (as two agents would use) on one file. */
async function two(opts: { schema?: string; seed?: string } = {}, a: WorkspaceOptions = {}, b: WorkspaceOptions = {}) {
  const { file } = fixture({ noBranch: true, schema: opts.schema ?? T.schema, seed: opts.seed ?? T.seed });
  const one = newWs(a);
  const second = newWs(b);
  await one.attachInstance("a", file);
  await second.attachInstance("a", file);
  return { file, one, second };
}

async function work(ws: Workspace, sql: string, message: string): Promise<void> {
  await ws.executeInstance("a", sql);
  await ws.saveWork(message);
}

const stop = (h: { stop(): void }) => onCleanup(() => h.stop());

describe("conflictHints: table and row overlap (D16, D17)", () => {
  it("[D16] reports the tables and rows two sandboxes both changed, with the other branch and its state", async () => {
    const { one, second } = await two();
    await work(one, "UPDATE t SET v = 'one' WHERE id IN (1, 2)", "one");
    await work(second, "UPDATE t SET v = 'two' WHERE id IN (2, 3)", "two");
    const hints = enableHints(second);
    stop(hints);
    const list = await hints.conflictHints();
    expect(list).toEqual([
      { instanceId: "a", kind: "sandbox-overlap", otherBranch: one.sandboxBranchName, otherState: "committed", table: "t", level: "table" },
      { instanceId: "a", kind: "sandbox-overlap", otherBranch: one.sandboxBranchName, otherState: "committed", table: "t", level: "row", pk: { id: 2 } }
    ]);
    // symmetric for the other workspace
    const back = await enableHints(one).conflictHints();
    expect(back.map((h) => [h.level, h.otherBranch, h.pk])).toEqual([["table", second.sandboxBranchName, undefined], ["row", second.sandboxBranchName, { id: 2 }]]);
    expect(JSON.parse(JSON.stringify(list))).toEqual(list);
  });

  it("[D16] same table but different rows is a table-level hint only (a possible false alarm)", async () => {
    const { one, second } = await two();
    await work(one, "UPDATE t SET v = 'one' WHERE id = 1", "one");
    await work(second, "UPDATE t SET v = 'two' WHERE id = 4", "two");
    const list = await enableHints(second).conflictHints();
    expect(list.map((h) => [h.level, h.table])).toEqual([["table", "t"]]);
  });

  it("different tables give no hints, and nothing at all without own changes", async () => {
    const { one, second } = await two();
    await work(one, "UPDATE t SET v = 'one' WHERE id = 1", "one");
    expect(await enableHints(second).conflictHints()).toEqual([]);
    await work(second, "UPDATE u SET v = 'two' WHERE id = 1", "two");
    expect(await enableHints(second).conflictHints()).toEqual([]);
  });

  it("[D17] only branches that start with the prefix count, compared with substr: a prefix with '_' does not match unrelated branches", async () => {
    const { file } = fixture({ noBranch: true, schema: T.schema, seed: T.seed });
    const mine = newWs({ sandboxPrefix: "w_" });
    const real = newWs({ sandboxPrefix: "w_", sandboxBranchName: "w_real" });
    await mine.attachInstance("a", file);
    await real.attachInstance("a", file);
    // "wXother" matches the LIKE pattern 'w_%' but does not start with "w_"; it must be ignored
    const c = openDb(file, "main");
    c.prepare("SELECT dolt_branch('wXother', 'main')").get();
    c.close();
    const o = openDb(file, "wXother");
    o.exec("UPDATE t SET v = 'unrelated' WHERE id = 1");
    o.prepare("SELECT dolt_commit('-Am', 'unrelated')").get();
    o.close();
    await work(real, "UPDATE t SET v = 'real' WHERE id = 1", "real");
    await work(mine, "UPDATE t SET v = 'mine' WHERE id = 1", "mine");
    const branches = new Set((await enableHints(mine).conflictHints()).map((h) => h.otherBranch));
    expect([...branches]).toEqual(["w_real"]);
  });

  it("[T35] row keys use the JSON encoding: integers beyond 2^53 become decimal strings", async () => {
    const schema = "CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT);";
    const seed = "INSERT INTO big VALUES (9007199254740993, 'x');";
    const { one, second } = await two({ schema, seed });
    await work(one, "UPDATE big SET v = 'one'", "one");
    await work(second, "UPDATE big SET v = 'two'", "two");
    const list = await enableHints(second).conflictHints();
    expect(list.find((h) => h.level === "row")?.pk).toEqual({ id: "9007199254740993" });
    expect(JSON.parse(JSON.stringify(list))).toEqual(list);
  });

  it("composite and text primary keys are reported by column name", async () => {
    const schema = "CREATE TABLE c(region TEXT NOT NULL, n INTEGER NOT NULL, v TEXT, PRIMARY KEY(region, n));";
    const seed = "INSERT INTO c VALUES ('eu', 1, 'x'), ('us', 2, 'y');";
    const { one, second } = await two({ schema, seed });
    await work(one, "UPDATE c SET v = 'one' WHERE region = 'eu'", "one");
    await work(second, "UPDATE c SET v = 'two' WHERE region = 'eu'", "two");
    expect((await enableHints(second).conflictHints()).find((h) => h.level === "row")?.pk).toEqual({ region: "eu", n: 1 });
  });

  it("a table that was dropped or has no primary key keeps its table-level hint", async () => {
    const schema = "CREATE TABLE keyless(a TEXT, b TEXT);";
    const seed = "INSERT INTO keyless VALUES ('k','x');";
    const { one, second } = await two({ schema, seed });
    await work(one, "UPDATE keyless SET b = 'one'", "one");
    await work(second, "UPDATE keyless SET b = 'two'", "two");
    expect((await enableHints(second).conflictHints()).map((h) => [h.level, h.table])).toEqual([["table", "keyless"]]);
  });
});

describe("conflictHints: the source moved (D16, D41)", () => {
  it("reports 'source-moved' for the same tables and rows the source changed since the merge base, without an otherBranch", async () => {
    const { file, one } = await two();
    await work(one, "UPDATE t SET v = 'sandbox' WHERE id IN (1, 2)", "sandbox");
    const peer = openDb(file, "main");
    peer.exec("UPDATE t SET v = 'source' WHERE id IN (2, 3); UPDATE u SET v = 'source' WHERE id = 1");
    peer.prepare("SELECT dolt_commit('-Am', 'source work')").get();
    peer.close();
    const list = await enableHints(one).conflictHints();
    expect(list).toEqual([
      { instanceId: "a", kind: "source-moved", otherState: "committed", table: "t", level: "table" },
      { instanceId: "a", kind: "source-moved", otherState: "committed", table: "t", level: "row", pk: { id: 2 } }
    ]);
  });

  it("[D41] names a table the app does not use when both sides changed it (here: written by a trigger)", async () => {
    const schema = `${T.schema} CREATE TABLE audit(n INTEGER); CREATE TRIGGER trg AFTER UPDATE ON t BEGIN INSERT INTO audit VALUES (new.id); END;`;
    const { file, one } = await two({ schema });
    await work(one, "UPDATE t SET v = 'sandbox' WHERE id = 1", "sandbox");
    const peer = openDb(file, "main");
    peer.exec("UPDATE t SET v = 'source' WHERE id = 3"); // fires the trigger: audit changes on the source too
    peer.prepare("SELECT dolt_commit('-Am', 'source work')").get();
    peer.close();
    const tables = new Set((await enableHints(one).conflictHints()).filter((h) => h.kind === "source-moved").map((h) => h.table));
    expect([...tables].sort()).toEqual(["audit", "t"]);
  });
});

describe("includeUncommitted (T15, T21, D24)", () => {
  it("[T15] other sandboxes' uncommitted rows are read only with includeUncommitted, through a short-lived read-only connection", async () => {
    const { one, second } = await two();
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    await one.executeInstance("a", "UPDATE t SET v = 'one, not saved' WHERE id = 2"); // uncommitted on the other sandbox
    expect(await enableHints(second).conflictHints()).toEqual([]);
    const withUncommitted = await enableHints(second, { includeUncommitted: true }).conflictHints();
    expect(withUncommitted).toEqual([
      { instanceId: "a", kind: "sandbox-overlap", otherBranch: one.sandboxBranchName, otherState: "uncommitted", table: "t", level: "table" },
      { instanceId: "a", kind: "sandbox-overlap", otherBranch: one.sandboxBranchName, otherState: "uncommitted", table: "t", level: "row", pk: { id: 2 } }
    ]);
  });

  it("[T21] the read-only connection blocks nobody: the other workspace writes, saves and destroys afterwards", async () => {
    const { one, second } = await two();
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    await one.executeInstance("a", "UPDATE t SET v = 'one' WHERE id = 2");
    const hints = enableHints(second, { includeUncommitted: true });
    await hints.conflictHints();
    expect(await one.executeInstance("a", "UPDATE t SET v = 'one again' WHERE id = 2")).toMatchObject({ changes: 1 });
    expect((await one.saveWork("saved")).map((o) => o.status)).toEqual(["succeeded"]);
    await one.destroy({ discard: true }); // an open read-only connection would be a problem on POSIX; it is closed again
  });

  it("with includeUncommitted a sandbox's own unsaved changes count too", async () => {
    const { file, one } = await two();
    await one.executeInstance("a", "UPDATE t SET v = 'sandbox, not saved' WHERE id = 2");
    const peer = openDb(file, "main");
    peer.exec("UPDATE t SET v = 'source' WHERE id = 2");
    peer.prepare("SELECT dolt_commit('-Am', 'source work')").get();
    peer.close();
    expect(await enableHints(one).conflictHints()).toEqual([]);
    expect((await enableHints(one, { includeUncommitted: true }).conflictHints()).map((h) => [h.kind, h.level])).toEqual([["source-moved", "table"], ["source-moved", "row"]]);
  });
});

describe("notifications in the same process (D16)", () => {
  it("saveWork, mergeBack, attach and detach notify through the shared registry", async () => {
    const { file } = fixture({ noBranch: true, schema: T.schema, seed: T.seed });
    const ws = newWs();
    const events: HintEvent[] = [];
    const off = subscribe(await canonical(file), (e) => events.push(e));
    onCleanup(off);
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "UPDATE t SET v = 'x' WHERE id = 1");
    await ws.saveWork("w");
    await ws.mergeBack();
    await ws.detachInstance("a");
    expect(events.map((e) => [e.kind, e.branch])).toEqual([["attached", ws.sandboxBranchName], ["saved", ws.sandboxBranchName], ["merged", "main"], ["detached", ws.sandboxBranchName]]);
  });

  it("a workspace is told at once when another one in the process saves or merges back", async () => {
    const { one, second } = await two();
    const hints = enableHints(second);
    stop(hints);
    const seen: ConflictHint[][] = [];
    hints.on("conflict-risk", (h) => seen.push(h));
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    expect(seen).toEqual([]); // nothing overlaps yet
    await work(one, "UPDATE t SET v = 'one' WHERE id = 2", "one"); // one saves: second hears about it
    await waitFor(() => seen.length >= 1);
    expect(seen[0]?.map((h) => [h.kind, h.level, h.pk])).toEqual([["sandbox-overlap", "table", undefined], ["sandbox-overlap", "row", { id: 2 }]]);
    expect(JSON.parse(JSON.stringify(seen[0]))).toEqual(seen[0]);
    // the same risk is not announced twice in a row
    await one.executeInstance("a", "UPDATE u SET v = 'noise' WHERE id = 1");
    await one.saveWork("unrelated change");
    await waitFor(async () => (await hints.conflictHints()).length === 2);
    expect(seen).toHaveLength(1);
    // one merges back: the source moved for second
    await one.mergeBack();
    await waitFor(() => seen.some((h) => h.some((x) => x.kind === "source-moved")));
    expect(seen.at(-1)?.some((h) => h.kind === "source-moved" && h.table === "t")).toBe(true);
  });

  it("stop() ends notifications, and a throwing handler does not break the others", async () => {
    const { one, second } = await two();
    const hints = enableHints(second);
    const calls: string[] = [];
    hints.on("conflict-risk", () => { calls.push("bad"); throw new Error("handler bug"); });
    hints.on("conflict-risk", () => { calls.push("good"); });
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    await work(one, "UPDATE t SET v = 'one' WHERE id = 2", "one");
    await waitFor(() => calls.includes("good"));
    expect(calls.slice(0, 2)).toEqual(["bad", "good"]);
    hints.stop();
    hints.stop();
    const before = calls.length;
    await work(one, "UPDATE t SET v = 'one more' WHERE id = 3", "more");
    await new Promise((r) => setTimeout(r, 150)); // a negative: nothing to wait for
    expect(calls.length).toBe(before);
  });
});

async function canonical(file: string): Promise<string> {
  const fs = await import("node:fs");
  return fs.realpathSync.native(file);
}

describe("watch: other processes (D16, D24)", () => {
  it("detects a commit made by a peer process on another sandbox, and stop() ends polling", async () => {
    const { file, second } = await two();
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    const c = openDb(file, "main");
    c.prepare("SELECT dolt_branch('ws-otherproc', 'main')").get(); // the sandbox of a workspace living in another process
    c.close();
    const hints = enableHints(second);
    stop(hints);
    const seen: ConflictHint[][] = [];
    hints.on("conflict-risk", (h) => seen.push(h));
    hints.watch({ intervalMs: 40 });
    const peer = new Peer();
    onCleanup(() => peer.exit());
    await peer.send("open", { file, branch: "ws-otherproc" });
    await new Promise((r) => setTimeout(r, 120)); // let the first poll set its baseline
    await peer.send("exec", { sql: "UPDATE t SET v = 'peer' WHERE id = 2" });
    await peer.send("exec", { sql: "SELECT dolt_commit('-Am', 'peer commit')" });
    await waitFor(() => seen.length >= 1, { timeoutMs: 5000 });
    expect(seen[0]?.every((h) => h.otherBranch === "ws-otherproc" && h.otherState === "committed")).toBe(true);
    expect(seen[0]?.map((h) => h.level)).toEqual(["table", "row"]);
    hints.stop();
    const before = seen.length;
    await peer.send("exec", { sql: "UPDATE t SET v = 'peer 2' WHERE id = 3" });
    await peer.send("exec", { sql: "SELECT dolt_commit('-Am', 'peer commit 2')" });
    await new Promise((r) => setTimeout(r, 250));
    expect(seen.length).toBe(before);
    await peer.send("close");
  });

  it("with includeUncommitted a peer's uncommitted edit is noticed through the dirty flag", async () => {
    const { file, second } = await two();
    await work(second, "UPDATE t SET v = 'two' WHERE id = 2", "two");
    const c = openDb(file, "main");
    c.prepare("SELECT dolt_branch('ws-otherproc', 'main')").get();
    c.close();
    const hints = enableHints(second, { includeUncommitted: true });
    stop(hints);
    const seen: ConflictHint[][] = [];
    hints.on("conflict-risk", (h) => seen.push(h));
    hints.watch({ intervalMs: 40 });
    const peer = new Peer();
    onCleanup(() => peer.exit());
    await peer.send("open", { file, branch: "ws-otherproc" });
    await new Promise((r) => setTimeout(r, 120));
    await peer.send("exec", { sql: "UPDATE t SET v = 'peer, not committed' WHERE id = 2" });
    await waitFor(() => seen.length >= 1, { timeoutMs: 5000 });
    expect(seen[0]?.every((h) => h.otherState === "uncommitted")).toBe(true);
    await peer.send("close");
  });

  it("hints never block the workspace: saveWork and mergeBack work while watching", async () => {
    const { one } = await two();
    const hints = enableHints(one);
    stop(hints);
    hints.on("conflict-risk", () => undefined);
    hints.watch({ intervalMs: 30 });
    await one.executeInstance("a", "UPDATE t SET v = 'x' WHERE id = 1");
    expect((await one.saveWork("w"))[0]?.status).toBe("succeeded");
    expect((await one.mergeBack())[0]?.status).toBe("succeeded");
  });
});

describe("enableHints validation", () => {
  it("rejects a bad workspace, event, handler and interval", async () => {
    const { one } = await two();
    expect(() => enableHints({} as unknown as Workspace)).toThrow();
    const hints = enableHints(one);
    stop(hints);
    expect(() => hints.on("other" as unknown as "conflict-risk", () => undefined)).toThrow();
    expect(() => hints.on("conflict-risk", 5 as unknown as () => void)).toThrow();
    for (const intervalMs of [0, 5, NaN, "40" as unknown as number]) {
      let code = "";
      try { hints.watch({ intervalMs }); } catch (e) { code = (e as LibraryError).code; }
      expect(code).toBe("INVALID_ARGUMENT");
    }
  });

  it("conflictHints reports a real failure (a sandbox deleted by a peer) with the instance id", async () => {
    const { file, one } = await two();
    await work(one, "UPDATE t SET v = 'x' WHERE id = 1", "x");
    const peer = openDb(file, "main");
    peer.prepare("SELECT dolt_branch('-D', ?)").get(one.sandboxBranchName);
    peer.close();
    let err: (Error & { instanceId?: string }) | undefined;
    try { await enableHints(one).conflictHints(); } catch (e) { err = e as Error; }
    expect(err?.instanceId).toBe("a");
  });
});
