import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { createWorld, attachWorld, worldState, peerCommit, peerEditUncommitted, inspect } from "../support/world.js";
import { markInvoicePaid, upgradeCustomer } from "../support/app-queries.js";
import { LibraryError } from "../../src/errors.js";
import { onCleanup } from "../support/tmp.js";
import { Workspace } from "../../src/workspace.js";
import { mutexFor } from "../../src/internal/registry.js";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `other:${(e as Error).message}`; }
}

describe("[S06] refusals change nothing (D20, D27, D29, T32)", () => {
  it("[S06] UNSAVED_WORK, SOURCE_DIRTY, UNMERGED_WORK and ignored-table content: each refusal leaves heads, working sets and branches as they were", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);

    // UNSAVED_WORK
    await upgradeCustomer(ws, "cust-0001", "pro");
    let before = worldState(world);
    expect(await codeOf(ws.mergeBack())).toBe("UNSAVED_WORK");
    expect(await codeOf(ws.syncFromSource())).toBe("UNSAVED_WORK");
    expect(worldState(world)).toEqual(before);
    await ws.saveWork("saved");

    // SOURCE_DIRTY: a peer is working, uncommitted, on crm's source branch
    const closePeer = peerEditUncommitted(world.crm, "main", "UPDATE customers SET active = 0 WHERE id = 'cust-0005'");
    before = worldState(world);
    expect(await codeOf(ws.mergeBack())).toBe("SOURCE_DIRTY");
    expect(await codeOf(ws.previewMerge())).toBe("SOURCE_DIRTY");
    expect(worldState(world)).toEqual(before);
    closePeer();
    peerCommit(world.crm, "main", "UPDATE customers SET active = 0 WHERE id = 'cust-0005'", "peer finished"); // the same edit, now committed
    const sync = await ws.syncFromSource(); // a dirty source never blocked sync, a clean one certainly does not
    expect(sync.find((o) => o.instanceId === "crm")?.status).toBe("succeeded");

    // UNMERGED_WORK: destroy refuses while commits are not merged, and deletes nothing
    before = worldState(world);
    expect(await codeOf(ws.destroy())).toBe("UNMERGED_WORK");
    expect(await codeOf(ws.detachInstance("crm"))).toBe("UNMERGED_WORK");
    expect(worldState(world)).toEqual(before);
    expect((await ws.mergeBack()).map((o) => o.status)).toEqual(["skipped", "succeeded", "skipped"]);

    // ignored-table content: invisible to dolt_status, but destroy still refuses (D29)
    await ws.executeInstance("crm", "INSERT INTO dolt_ignore VALUES ('scratch_%', 1)");
    await ws.saveWork("ignore rule");
    await ws.mergeBack();
    await ws.executeInstance("crm", "CREATE TABLE scratch_notes(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO scratch_notes VALUES (1, 'work in progress')");
    expect((await ws.status()).find((s) => s.id === "crm")).toMatchObject({ uncommitted: [], ignoredChanges: true });
    before = worldState(world);
    let err: LibraryError | undefined;
    try { await ws.destroy(); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNMERGED_WORK");
    expect(err?.message).toContain("dolt_ignore");
    expect(worldState(world)).toEqual(before);
    expect(await codeOf(ws.destroy({ discard: true }))).toBe("none");
    for (const id of ["catalog", "crm", "billing"] as const) expect(inspect.branches(world[id]).map((b) => b.name)).toEqual(["main"]);
  });
});

/** A plain function standing in for an agent: it is given only the Workspace. */
async function agent(ws: Workspace): Promise<Record<string, string>> {
  const attempts: [string, () => Promise<unknown>][] = [
    ["dolt_checkout", () => ws.executeInstance("crm", "SELECT dolt_checkout('main')")],
    ["DOLT_CHECKOUT", () => ws.executeInstance("crm", "SELECT DOLT_CHECKOUT('main')")],
    ["delete other sandbox", () => ws.executeInstance("crm", "SELECT dolt_branch('-D', 'ws-someone-else')")],
    ["dolt_commit", () => ws.executeInstance("crm", "SELECT dolt_commit('-Am', 'sneaky')")],
    ["ATTACH", () => ws.executeInstance("crm", "ATTACH DATABASE 'other.db' AS other")],
    ["BEGIN", () => ws.executeInstance("crm", "BEGIN")],
    ["SAVEPOINT", () => ws.executeInstance("crm", "SAVEPOINT x")],
    ["query_only off", () => ws.queryInstance("crm", "PRAGMA query_only=0")],
    ["multi-statement query", () => ws.queryInstance("crm", "SELECT 1; DELETE FROM customers")],
    ["nonlocal rule", () => ws.executeInstance("crm", "INSERT INTO dolt_nonlocal_tables VALUES ('customers', 'main', NULL, 'immediate')")],
    ["workspace table write", () => ws.executeInstance("catalog", "DELETE FROM dolt_workspace_products")],
    ["VACUUM INTO", () => ws.executeInstance("catalog", "VACUUM INTO 'escaped-copy.db'")]
  ];
  const codes: Record<string, string> = {};
  for (const [name, attempt] of attempts) codes[name] = await codeOf(attempt());
  return codes;
}

describe("[S07] agent escape attempts (T28, D26, D39)", () => {
  it("[S07][T28] every attempt throws its documented code; the sandboxes stay put; nothing changes in any file", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);
    const before = worldState(world);
    const codes = await agent(ws);
    expect(codes).toEqual({
      "dolt_checkout": "NOT_ALLOWED_IN_WORKSPACE",
      "DOLT_CHECKOUT": "NOT_ALLOWED_IN_WORKSPACE",
      "delete other sandbox": "NOT_ALLOWED_IN_WORKSPACE",
      "dolt_commit": "NOT_ALLOWED_IN_WORKSPACE",
      "ATTACH": "NOT_ALLOWED_IN_WORKSPACE",
      "BEGIN": "TRANSACTION_CONTROL_NOT_ALLOWED",
      "SAVEPOINT": "TRANSACTION_CONTROL_NOT_ALLOWED",
      "query_only off": "NOT_ALLOWED_IN_WORKSPACE",
      "multi-statement query": "INVALID_ARGUMENT",
      "nonlocal rule": "NOT_ALLOWED_IN_WORKSPACE",
      "workspace table write": "NOT_ALLOWED_IN_WORKSPACE",
      "VACUUM INTO": "NOT_ALLOWED_IN_WORKSPACE"
    });
    expect(fs.existsSync(path.join(process.cwd(), "escaped-copy.db"))).toBe(false);
    for (const id of ["catalog", "crm", "billing"] as const) {
      expect(await ws.queryInstance(id, "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
      expect(await ws.queryInstance(id, "SELECT count(*) AS c FROM dolt_nonlocal_tables")).toEqual([{ c: 0 }]);
    }
    expect(worldState(world)).toEqual(before);
    expect(await ws.queryInstance("crm", "SELECT count(*) AS c FROM customers")).toEqual([{ c: 300 }]);
    // the app still works afterwards
    expect(await upgradeCustomer(ws, "cust-0001", "pro")).toMatchObject({ changes: 1 });
  });
});

describe("[S08] two workspaces on the same three files (T14, D2)", () => {
  it("[S08][T14] parallel work and mergeBack in opposite instance order: no deadlock, both sets of changes land, sandboxes stay private", async () => {
    const world = createWorld();
    const one = await attachWorld(world, { busyTimeoutMs: 10000 }, ["catalog", "crm", "billing"]);
    const two = await attachWorld(world, { busyTimeoutMs: 10000 }, ["billing", "crm", "catalog"]);
    expect(one.sandboxBranchName).not.toBe(two.sandboxBranchName);

    await Promise.all([
      (async () => {
        await one.executeInstance("catalog", "UPDATE products SET name = 'one-1' WHERE id = 1");
        await upgradeCustomer(one, "cust-0001", "pro");
        await markInvoicePaid(one, 2);
      })(),
      (async () => {
        await two.executeInstance("catalog", "UPDATE products SET name = 'two-2' WHERE id = 2");
        await upgradeCustomer(two, "cust-0002", "enterprise");
        await markInvoicePaid(two, 5);
      })()
    ]);
    // each sandbox only ever contained its own work
    expect(await one.queryInstance("catalog", "SELECT name FROM products WHERE id IN (1,2) ORDER BY id")).toEqual([{ name: "one-1" }, { name: "Product 0002" }]);
    expect(await two.queryInstance("catalog", "SELECT name FROM products WHERE id IN (1,2) ORDER BY id")).toEqual([{ name: "Product 0001" }, { name: "two-2" }]);
    await Promise.all([one.saveWork("one"), two.saveWork("two")]);

    const [r1, r2] = await Promise.all([one.mergeBack(), two.mergeBack()]);
    expect(r1.every((o) => o.status === "succeeded")).toBe(true);
    expect(r2.every((o) => o.status === "succeeded")).toBe(true);
    expect(inspect.rows(world.catalog, "main", "SELECT id, name FROM products WHERE id IN (1,2) ORDER BY id")).toEqual([{ id: 1, name: "one-1" }, { id: 2, name: "two-2" }]);
    expect(inspect.rows(world.crm, "main", "SELECT id, tier FROM customers WHERE id IN ('cust-0001','cust-0002') ORDER BY id")).toEqual([{ id: "cust-0001", tier: "pro" }, { id: "cust-0002", tier: "enterprise" }]);
    expect(inspect.rows(world.billing, "main", "SELECT id, status FROM invoices WHERE id IN (2,5) ORDER BY id")).toEqual([{ id: 2, status: "paid" }, { id: 5, status: "paid" }]);
    for (const id of ["catalog", "crm", "billing"] as const) {
      expect(mutexFor(world[id]).isLocked).toBe(false);
      expect(inspect.isDirty(world[id], "main")).toBe(false);
    }
    void onCleanup;
    void Workspace;
  });
});
