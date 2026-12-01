// The additions after the first review of GUIDE.md: WorkspaceOperationError.partial, mergeBack({ validate }), agentView(),
// and the sandbox maintenance functions (listSandboxes, deleteSandboxes, compactDatabase).
import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { TEST_HOOK } from "../../src/internal/test-hooks.js";
import { compactDatabase, deleteSandboxes, listSandboxes } from "../../src/maintenance.js";
import type { MergeValidationView } from "../../src/types.js";

function newWs(name?: string): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...(name ? { sandboxBranchName: name } : {}) });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}
const file = (name: string, schema?: string, seed?: string) => fixture({ noBranch: true, name, ...(schema ? { schema } : {}), ...(seed ? { seed } : {}) }).file;
async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}
const hook = (ws: Workspace, fn: (point: string) => void) => { (ws as unknown as Record<symbol, unknown>)[TEST_HOOK] = fn; };

async function three() {
  const a = file("a.db"), b = file("b.db"), c = file("c.db");
  const ws = newWs();
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  await ws.attachInstance("c", c);
  for (const [id, n] of [["a", 10], ["b", 11], ["c", 12]] as const) await ws.executeInstance(id, `INSERT INTO t VALUES (${n},'x')`);
  await ws.saveWork("w");
  return { ws, a, b, c };
}

describe("WorkspaceOperationError.partial", () => {
  it("is true when a mergeBack committed some instances and failed on others, and the sandboxes must be kept to finish", async () => {
    const { ws, b } = await three();
    hook(ws, (p) => { if (p === "beforeCommit:b") throw new Error("injected"); });
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err.partial).toBe(true);
    expect(err.toJSON().partial).toBe(true);
    // the guide's pattern: keep the sandboxes when partial, run mergeBack again
    hook(ws, () => undefined);
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["skipped", "succeeded", "skipped"]);
    expect(inspect.rows(b, "main", "SELECT count(*) AS n FROM t WHERE id = 11")).toEqual([{ n: 1 }]);
  });

  it("is false when nothing was committed (a blocked merge, a failure during prepare)", async () => {
    const { ws, a } = await three();
    const peer = openDb(a, "main");
    try { peer.exec("INSERT INTO t VALUES (10,'peer')"); peer.prepare("SELECT dolt_commit('-Am','peer')").get(); } finally { peer.close(); }
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err.partial).toBe(false);
    expect(new WorkspaceOperationError("x", "m", [{ instanceId: "a", status: "failed" }, { instanceId: "b", status: "skipped" }]).partial).toBe(false);
  });
});

describe("mergeBack({ validate })", () => {
  it("sees every instance as it will be after the merge, and lets a clean merge commit", async () => {
    const { ws, a, b } = await three();
    const seen: unknown[] = [];
    const out = await ws.mergeBack({
      validate: async (view: MergeValidationView) => {
        expect([...view.instanceIds]).toEqual(["a", "b", "c"]);
        for (const id of view.instanceIds) seen.push(await view.query(id, "SELECT max(id) AS m FROM t"));
        return [];
      }
    });
    expect(out.map((o) => o.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(seen).toEqual([[{ m: 10 }], [{ m: 11 }], [{ m: 12 }]]); // the merged rows, before they were committed
    expect(inspect.rows(a, "main", "SELECT count(*) AS n FROM t WHERE id = 10")).toEqual([{ n: 1 }]);
    expect(inspect.rows(b, "main", "SELECT count(*) AS n FROM t WHERE id = 11")).toEqual([{ n: 1 }]);
  });

  it("returning problems rolls every instance back: nothing is committed anywhere, the problems are on the error", async () => {
    const { ws, a, b, c } = await three();
    const before = [a, b, c].map((f) => inspect.branchHead(f, "main"));
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack({ validate: () => ["order 7 refers to a missing customer"] }));
    expect(err).toBeInstanceOf(WorkspaceOperationError);
    expect(err.operation).toBe("mergeBack");
    expect(err.problems).toEqual(["order 7 refers to a missing customer"]);
    expect(err.partial).toBe(false);
    expect(err.outcomes.map((o) => o.status)).toEqual(["failed", "failed", "failed"]);
    expect([a, b, c].map((f) => inspect.branchHead(f, "main"))).toEqual(before);
    for (const f of [a, b, c]) expect(inspect.isDirty(f, "main")).toBe(false);
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["succeeded", "succeeded", "succeeded"]); // the sandboxes are intact
  });

  it("a validator that throws refuses the merge with its own error; nothing is committed", async () => {
    const { ws, a } = await three();
    const before = inspect.branchHead(a, "main");
    await expect(ws.mergeBack({ validate: () => { throw new Error("my rule broke"); } })).rejects.toThrow("my rule broke");
    expect(inspect.branchHead(a, "main")).toBe(before);
  });

  it("catches a broken reference between databases that each merge cleanly (a peer deleted the parent meanwhile)", async () => {
    const crm = file("crm.db", "CREATE TABLE customers(id TEXT PRIMARY KEY)", "INSERT INTO customers VALUES ('cust-0001')");
    const orders = file("orders.db", "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL)", "SELECT 1");
    const ws = newWs();
    await ws.attachInstance("crm", crm);
    await ws.attachInstance("orders", orders);
    await ws.executeInstance("orders", "INSERT INTO orders VALUES (1, 'cust-0001')");
    await ws.saveWork("an order for an existing customer");
    const peer = openDb(crm, "main"); // meanwhile a peer deletes the customer: no row conflicts anywhere
    try { peer.exec("DELETE FROM customers WHERE id = 'cust-0001'"); peer.prepare("SELECT dolt_commit('-Am','peer')").get(); } finally { peer.close(); }
    expect((await ws.previewMerge()).clean).toBe(true); // a plain merge would break the reference
    const validate = async (view: MergeValidationView) => {
      const customers = new Set(((await view.query("crm", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
      const orphans = ((await view.query("orders", "SELECT id, customer_id FROM orders")) as { id: number; customer_id: string }[]).filter((o) => !customers.has(o.customer_id));
      return orphans.map((o) => `order ${o.id} refers to the missing customer ${o.customer_id}`);
    };
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack({ validate }));
    expect(err.problems).toEqual(["order 1 refers to the missing customer cust-0001"]);
    expect(inspect.rows(orders, "main", "SELECT count(*) AS n FROM orders")).toEqual([{ n: 0 }]);
  });

  it("the view is read-only and guarded, takes one statement, and knows only the merged instances", async () => {
    const { ws, a } = await three();
    const codes: string[] = [];
    const tryIt = async (fn: () => Promise<unknown>) => { try { await fn(); codes.push("ok"); } catch (e) { codes.push(e instanceof LibraryError ? e.code : "native"); } };
    const before = inspect.branchHead(a, "main");
    await thrown(ws.mergeBack({
      validate: async (view) => {
        await tryIt(() => view.query("a", "INSERT INTO t VALUES (99,'sneaky')"));
        await tryIt(() => view.query("a", "SELECT dolt_commit('-m', 'x')"));
        await tryIt(() => view.query("a", "SELECT 1; SELECT 2"));
        await tryIt(() => view.query("nope", "SELECT 1"));
        await tryIt(() => view.query("a", "SELECT count(*) FROM t"));
        return ["stop"];
      }
    }));
    expect(codes).toEqual(["native", "NOT_ALLOWED_IN_WORKSPACE", "INVALID_ARGUMENT", "INVALID_ARGUMENT", "ok"]);
    expect(inspect.branchHead(a, "main")).toBe(before);
    expect(inspect.rows(a, "main", "SELECT count(*) AS n FROM t WHERE id = 99")).toEqual([{ n: 0 }]);
    await expect(ws.mergeBack({ validate: "no" as never })).rejects.toThrow(LibraryError);
  });
});

describe("agentView()", () => {
  it("works in the sandboxes but cannot merge, end the workspace, attach files or see paths", async () => {
    const a = file("a.db");
    const ws = newWs();
    await ws.attachInstance("a", a);
    const agent = ws.agentView();
    await agent.executeInstance("a", "INSERT INTO t VALUES (50, 'agent')");
    expect(await agent.queryInstance("a", "SELECT v FROM t WHERE id = 50")).toEqual([{ v: "agent" }]);
    await agent.saveWork("agent work");
    expect((await agent.previewMerge()).clean).toBe(true);
    for (const forbidden of ["mergeBack", "destroy", "detachInstance", "attachInstance", "getInstance", "allInstances"]) {
      expect((agent as unknown as Record<string, unknown>)[forbidden], forbidden).toBeUndefined();
    }
    expect(Object.isFrozen(agent)).toBe(true);
    const text = JSON.stringify([await agent.describe(), await agent.listInstances(), await agent.status()]);
    expect(text).not.toContain("a.db");
    expect(text).not.toContain("filePath");
    expect((await agent.listInstances())[0]).toEqual({ id: "a", instanceId: "a", sandboxBranch: ws.sandboxBranchName, sourceBranch: "main" });
    expect(agent.sandboxBranch).toBe(ws.sandboxBranchName);
    expect((await agent.diff())[0]?.tables.map((t) => t.name)).toEqual(["t"]);
    expect((await agent.log())[0]?.commits.length).toBe(1);
    expect((await agent.previewSync()).clean).toBe(true);
    expect((await agent.syncFromSource()).map((o) => o.status)).toEqual(["skipped"]);
    // the host still decides
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["succeeded"]);
  });
});

describe("listSandboxes / deleteSandboxes / compactDatabase", () => {
  it("lists leftover sandboxes with what deleting them would lose, deletes only safe ones unless forced, and compacts", async () => {
    const f = file("m.db");
    // leftovers of workspaces whose processes are gone: one saved work and never merged, one never used
    const db = openDb(f, "main");
    try {
      db.prepare("SELECT dolt_branch('ws-live')").get();
      db.prepare("SELECT dolt_branch('ws-idle')").get();
      db.prepare("SELECT dolt_branch('release')").get(); // a branch of the user's own that must never be touched
    } finally { db.close(); }
    const w = openDb(f, "ws-live");
    try { w.exec("INSERT INTO t VALUES (60, 'saved')"); w.prepare("SELECT dolt_commit('-Am', 'saved, not merged')").get(); } finally { w.close(); }

    const list = await listSandboxes(f);
    expect(list.map((s) => [s.name, s.unmergedCommits, s.dirty])).toEqual([["ws-idle", 0, false], ["ws-live", 1, false]]);
    expect(typeof list[0]?.latestCommitDate).toBe("string");

    await expect(deleteSandboxes(f, ["release"])).rejects.toThrow(LibraryError);
    await expect(deleteSandboxes(f, ["ws-"])).rejects.toThrow(LibraryError);
    await expect(listSandboxes(f, { prefix: "" })).rejects.toThrow(LibraryError);

    const first = await deleteSandboxes(f, ["ws-idle", "ws-live", "ws-ghost"]);
    expect(first.map((d) => [d.name, d.status])).toEqual([["ws-idle", "deleted"], ["ws-live", "skipped"], ["ws-ghost", "skipped"]]);
    expect(first[1]?.detail).toContain("1 unmerged commit");
    const forced = await deleteSandboxes(f, ["ws-live"], { force: true });
    expect(forced.map((d) => d.status)).toEqual(["deleted"]);
    expect(inspect.branches(f).map((b) => b.name)).toEqual(["main", "release"]);

    const sizeBefore = fs.statSync(f).size;
    expect(await compactDatabase(f)).toMatch(/chunks/);
    expect(fs.statSync(f).size).toBeLessThanOrEqual(sizeBefore);
    expect(inspect.branches(f).map((b) => b.name)).toEqual(["main", "release"]); // still readable, nothing else lost
    await expect(listSandboxes(`${f}.missing`)).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
  });

  it("compactDatabase fails, changing nothing, while another connection has the file open", async () => {
    // ISSUE M-3: the refusal used to come from Windows' file locking only; on Linux and macOS dolt_gc ran under the feet of
    // the open connection. The library now refuses on every platform while this process has a connection open on the file.
    const f = file("busy.db");
    const ws = newWs();
    await ws.attachInstance("m", f);
    await expect(compactDatabase(f)).rejects.toMatchObject({ code: "FILE_IN_USE" });
    await ws.executeInstance("m", "INSERT INTO t VALUES (70, 'still fine')");
    expect(await ws.queryInstance("m", "SELECT v FROM t WHERE id = 70")).toEqual([{ v: "still fine" }]);
    // a standalone connection counts too, and closing every connection lets it run
    await ws.saveWork("w");
    await ws.close();
    const standalone = new DoltLiteInstance(f, doltliteAdapter, { branch: "main" });
    await standalone.query("SELECT 1");
    await expect(compactDatabase(f)).rejects.toMatchObject({ code: "FILE_IN_USE" });
    await standalone.close();
    expect(await compactDatabase(f)).toMatch(/chunks/);
  });
});
