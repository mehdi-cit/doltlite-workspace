import { describe, it, expect } from "../support/t.js";
import { createWorld, attachWorld, ignoredSnapshot, worldState, peerCommit, inspect, type World } from "../support/world.js";
import { markInvoicePaid, upgradeCustomer } from "../support/app-queries.js";
import { WorkspaceOperationError } from "../../src/errors.js";
import type { MergeBackOptions } from "../../src/types.js";
import type { Workspace } from "../../src/workspace.js";

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

/**
 * The shared story of S03 and S04: a peer edits products row 7 (and a different row 8) on catalog's source; the app edits row 7 in
 * its sandbox and changes crm and billing cleanly.
 */
async function conflictWorld() {
  const world = createWorld();
  const ws = await attachWorld(world);
  await ws.executeInstance("catalog", "UPDATE products SET name = 'Sandbox name 7', price_cents = 777 WHERE id = 7");
  await upgradeCustomer(ws, "cust-0010", "enterprise");
  await markInvoicePaid(ws, 2);
  await ws.saveWork("app work");
  peerCommit(world.catalog, "main", "UPDATE products SET name = 'Peer name 7', price_cents = 700 WHERE id = 7; UPDATE products SET name = 'Peer name 8' WHERE id = 8", "peer edits");
  return { world, ws };
}

const heads = (world: World) => ({ catalog: inspect.branchHead(world.catalog, "main"), crm: inspect.branchHead(world.crm, "main"), billing: inspect.branchHead(world.billing, "main") });

describe("[S03] cross-database conflict, all or nothing (T01, T02, T10, D3, D14)", () => {
  it("[S03][T01][T02][T10] one conflicting row blocks all three databases; no source branch moves; the sandboxes are intact", async () => {
    const { world, ws } = await conflictWorld();
    const before = { heads: heads(world), state: worldState(world) };
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err instanceof WorkspaceOperationError).toBe(true);
    expect(err.operation).toBe("mergeBack");
    const catalog = err.reports.find((r) => r.instanceId === "catalog");
    expect(catalog?.dataConflicts).toEqual([{ table: "products", count: 1 }]);
    expect(catalog?.schemaConflicts).toEqual([]);
    expect(err.reports.filter((r) => r.instanceId !== "catalog").every((r) => r.dataConflicts.length === 0)).toBe(true);
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["catalog", "failed"], ["crm", "skipped"], ["billing", "skipped"]]);
    expect(heads(world)).toEqual(before.heads); // no source branch moved on any of the three files
    expect(worldState(world)).toEqual(before.state);
    // sandboxes intact, and nothing is left locked
    expect(await ws.queryInstance("catalog", "SELECT name FROM products WHERE id = 7")).toEqual([{ name: "Sandbox name 7" }]);
    expect(await ws.queryInstance("crm", "SELECT tier FROM customers WHERE id = 'cust-0010'")).toEqual([{ tier: "enterprise" }]);
    expect(await ws.executeInstance("billing", "UPDATE invoices SET status = 'sent' WHERE id = 5")).toMatchObject({ changes: 1 });
    expect(JSON.parse(JSON.stringify(err.toJSON()))).toEqual(JSON.parse(JSON.stringify(err.toJSON())));
  });
});

async function resolveWith(options: MergeBackOptions): Promise<{ world: World; ws: Workspace }> {
  const { world, ws } = await conflictWorld();
  const outcomes = await ws.mergeBack(options);
  expect(outcomes.map((o) => o.status)).toEqual(["succeeded", "succeeded", "succeeded"]); // each variant commits all three
  return { world, ws };
}

describe("[S04] resolving S03 three ways (T04, T34, D3a, D3b, D30)", () => {
  const row7 = (world: World) => inspect.rows(world.catalog, "main", "SELECT name, price_cents FROM products WHERE id = 7")[0];
  const row8 = (world: World) => inspect.rows(world.catalog, "main", "SELECT name FROM products WHERE id = 8")[0];

  it("[S04][T04] (a) a table-level plan: the sandbox wins on products, the peer's other edits are kept", async () => {
    const { world } = await resolveWith({ resolutions: { catalog: { tables: { products: "sandbox" } } } });
    expect(row7(world)).toEqual({ name: "Sandbox name 7", price_cents: 777 });
    expect(row8(world)).toEqual({ name: "Peer name 8" }); // D3b: non-conflicting source edits are kept
    expect(inspect.rows(world.crm, "main", "SELECT tier FROM customers WHERE id = 'cust-0010'")).toEqual([{ tier: "enterprise" }]);
    expect(inspect.rows(world.billing, "main", "SELECT status FROM invoices WHERE id = 2")).toEqual([{ status: "paid" }]);
  });

  it("[S04][T34] (b) a row-level plan for row 7 taking the source", async () => {
    const { world } = await resolveWith({ resolutions: { catalog: { tables: { products: { rows: [{ pk: { id: 7 }, take: "source" }] } } } } });
    expect(row7(world)).toEqual({ name: "Peer name 7", price_cents: 700 });
    expect(row8(world)).toEqual({ name: "Peer name 8" });
    expect(inspect.rows(world.crm, "main", "SELECT tier FROM customers WHERE id = 'cust-0010'")).toEqual([{ tier: "enterprise" }]);
  });

  it("[S04][T04] (c) force: true lets the sandbox win on the conflicting row only", async () => {
    const { world } = await resolveWith({ force: true });
    expect(row7(world)).toEqual({ name: "Sandbox name 7", price_cents: 777 });
    expect(row8(world)).toEqual({ name: "Peer name 8" });
    expect(inspect.isDirty(world.catalog, "main")).toBe(false);
  });
});

describe("[S05] sync first, then merge back (D18)", () => {
  it("[S05] a peer edits a different invoice; previewSync, syncFromSource and mergeBack leave a clean history", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);
    const sandbox = ws.sandboxBranchName;
    await markInvoicePaid(ws, 2);
    await ws.saveWork("app work");
    peerCommit(world.billing, "main", "UPDATE invoices SET total_cents = 1 WHERE id = 5", "peer invoice edit");
    const sourceBefore = heads(world);
    const ignored = ignoredSnapshot(world, sandbox);

    const preview = await ws.previewSync();
    expect(preview.clean).toBe(true);
    const sync = await ws.syncFromSource();
    expect(sync.map((o) => [o.instanceId, o.status])).toEqual([["catalog", "skipped"], ["crm", "skipped"], ["billing", "succeeded"]]);
    expect(heads(world)).toEqual(sourceBefore); // the source is untouched by sync
    expect(inspect.rows(world.billing, sandbox, "SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ?", [sync[2]?.commitHash])).toHaveLength(2); // a merge commit on the sandbox only
    expect(inspect.rows(world.billing, sandbox, "SELECT total_cents FROM invoices WHERE id = 5")).toEqual([{ total_cents: 1 }]);
    expect((await ws.status()).map((s) => s.behindSource)).toEqual([0, 0, 0]);

    await ws.executeInstance("billing", "UPDATE invoices SET status = 'sent' WHERE id = 3");
    await ws.saveWork("app continues");
    const outcomes = await ws.mergeBack();
    expect(outcomes.map((o) => o.status)).toEqual(["skipped", "skipped", "succeeded"]);
    expect(inspect.rows(world.billing, "main", "SELECT id, total_cents, status FROM invoices WHERE id IN (2,3,5) ORDER BY id")).toEqual([
      { id: 2, total_cents: 200, status: "paid" }, { id: 3, total_cents: 300, status: "sent" }, { id: 5, total_cents: 1, status: "sent" }
    ]);
    expect(ignoredSnapshot(world, sandbox)).toEqual(ignored);
  });
});
