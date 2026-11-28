import { describe, it, expect } from "../support/t.js";
import { createWorld, attachWorld, ignoredSnapshot, worldState, peerCommit, IGNORED, inspect } from "../support/world.js";
import { addCustomer, createDraftInvoice, listActiveCustomers, markInvoicePaid, openInvoicesFor, upgradeCustomer } from "../support/app-queries.js";

describe("[S01] happy path across three databases (T37, D3, D4, D15)", () => {
  it("[S01][T37] the app works broadly on catalog and narrowly on crm and billing; save, diff, log, preview, merge back and destroy keep everything else untouched", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);
    const sandbox = ws.sandboxBranchName;
    const heads = { catalog: inspect.branchHead(world.catalog, "main"), crm: inspect.branchHead(world.crm, "main"), billing: inspect.branchHead(world.billing, "main") };
    const ignoredBefore = ignoredSnapshot(world, sandbox);

    // catalog: used broadly, free SQL
    await ws.executeInstance("catalog", "INSERT INTO categories (id, name) VALUES (21, 'Category 21')");
    await ws.executeInstance("catalog", "UPDATE products SET price_cents = price_cents + 100 WHERE id <= 5");
    await ws.executeInstance("catalog", "DELETE FROM product_categories WHERE product_id = 1");
    await ws.executeInstance("catalog", "INSERT INTO products (id, sku, name, price_cents, image) VALUES (501, 'sku-000501', 'Product 0501', 1999, x'cafe')");
    await ws.executeInstance("catalog", "INSERT INTO product_categories VALUES (501, 21)");

    // crm and billing: only through the app's own queries
    expect((await listActiveCustomers(ws, "free")).length).toBeGreaterThan(100);
    await upgradeCustomer(ws, "cust-0001", "pro");
    await upgradeCustomer(ws, "cust-0002", "enterprise");
    await addCustomer(ws, "cust-9999", "Customer 9999");
    const open = await openInvoicesFor(ws, "cust-0002");
    expect(open.length).toBeGreaterThan(0);
    await markInvoicePaid(ws, open[0]?.id as number);
    const draft = await createDraftInvoice(ws, "cust-9999", 4200);
    expect(draft).toBe(1001);

    const status = await ws.status();
    expect(status.map((s) => [s.id, s.uncommitted.map((u) => u.table_name)])).toEqual([
      ["catalog", ["categories", "product_categories", "products"]], ["crm", ["customers"]], ["billing", ["invoices"]]
    ]);
    const saved = await ws.saveWork("app changes");
    expect(saved.map((o) => o.status)).toEqual(["succeeded", "succeeded", "succeeded"]);

    const diff = await ws.diff();
    expect(diff.map((d) => [d.instanceId, d.tables.map((t) => t.name)])).toEqual([
      ["catalog", ["categories", "product_categories", "products"]], ["crm", ["customers"]], ["billing", ["invoices"]]
    ]);
    const log = await ws.log();
    expect(log.map((l) => l.commits.map((c) => c.message))).toEqual([["app changes"], ["app changes"], ["app changes"]]);

    const preview = await ws.previewMerge();
    expect(preview.clean).toBe(true);
    const outcomes = await ws.mergeBack();
    expect(outcomes.map((o) => o.status)).toEqual(["succeeded", "succeeded", "succeeded"]);

    // the source branches contain exactly the intended changes
    for (const id of ["catalog", "crm", "billing"] as const) {
      const changed = inspect.rows(world[id], "main", "SELECT from_table_name, to_table_name FROM dolt_diff_summary(?, 'HEAD')", [heads[id]]).map((r) => String(r.to_table_name || r.from_table_name));
      expect(changed.sort()).toEqual(diff.find((d) => d.instanceId === id)?.tables.map((t) => t.name).sort());
    }
    expect(inspect.rows(world.catalog, "main", "SELECT count(*) AS c FROM categories")).toEqual([{ c: 21 }]);
    expect(inspect.rows(world.catalog, "main", "SELECT price_cents FROM products WHERE id = 2")).toEqual([{ price_cents: ((2 * 37) % 9000) + 100 + 100 }]);
    expect(inspect.rows(world.catalog, "main", "SELECT count(*) AS c FROM product_categories WHERE product_id = 1")).toEqual([{ c: 0 }]);
    expect(inspect.rows(world.crm, "main", "SELECT id, tier FROM customers WHERE id IN ('cust-0001','cust-0002','cust-9999') ORDER BY id")).toEqual([
      { id: "cust-0001", tier: "pro" }, { id: "cust-0002", tier: "enterprise" }, { id: "cust-9999", tier: "free" }
    ]);
    expect(inspect.rows(world.billing, "main", "SELECT status FROM invoices WHERE id = ?", [open[0]?.id])).toEqual([{ status: "paid" }]);
    expect(inspect.rows(world.billing, "main", "SELECT total_cents FROM invoices WHERE id = 1001")).toEqual([{ total_cents: 4200 }]);

    // ignored tables are unchanged everywhere, on the sandbox and on the source
    expect(ignoredSnapshot(world, sandbox)).toEqual(ignoredBefore);

    await ws.destroy();
    for (const id of ["catalog", "crm", "billing"] as const) expect(inspect.branches(world[id]).map((b) => b.name)).toEqual(["main"]);
    expect(JSON.parse(JSON.stringify([saved, outcomes, diff, log, preview, status]))).toEqual([saved, outcomes, diff, log, preview, status]);
    expect(IGNORED.crm).toEqual(["interactions", "campaigns"]);
  });
});

describe("[S02] a peer changes a table the app ignores (T37, D18, D41)", () => {
  it("[S02][T37] sync brings the peer's change into the sandbox, the merge back conflicts with nothing, and everything lands", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);
    const sandbox = ws.sandboxBranchName;

    await upgradeCustomer(ws, "cust-0003", "enterprise");
    await ws.saveWork("app work");

    // the peer touches `interactions`, a table the app never uses, directly on the crm source branch
    peerCommit(world.crm, "main", "INSERT INTO interactions (id, customer_id, kind, at) VALUES (9001, 'cust-0003', 'call', '2025-06-01')", "peer interaction");
    const peerHash = inspect.tableHash(world.crm, "main", "interactions");
    const sourceHeads = { catalog: inspect.branchHead(world.catalog, "main"), crm: inspect.branchHead(world.crm, "main"), billing: inspect.branchHead(world.billing, "main") };
    expect(inspect.tableHash(world.crm, sandbox, "interactions")).not.toBe(peerHash);
    expect((await ws.status()).find((s) => s.id === "crm")?.behindSource).toBe(1);

    const sync = await ws.syncFromSource();
    expect(sync.map((o) => [o.instanceId, o.status])).toEqual([["catalog", "skipped"], ["crm", "succeeded"], ["billing", "skipped"]]);
    expect(inspect.tableHash(world.crm, sandbox, "interactions")).toBe(peerHash); // the sandbox received the peer's change
    expect(inspect.rows(world.crm, sandbox, "SELECT tier FROM customers WHERE id = 'cust-0003'")).toEqual([{ tier: "enterprise" }]);
    expect(inspect.branchHead(world.crm, "main")).toBe(sourceHeads.crm); // sync never touches the source

    const merged = await ws.mergeBack();
    expect(merged.map((o) => o.status)).toEqual(["skipped", "succeeded", "skipped"]);
    expect(inspect.tableHash(world.crm, "main", "interactions")).toBe(peerHash); // the peer's change survived
    expect(inspect.rows(world.crm, "main", "SELECT count(*) AS c FROM interactions")).toEqual([{ c: 5001 }]);
    expect(inspect.rows(world.crm, "main", "SELECT tier FROM customers WHERE id = 'cust-0003'")).toEqual([{ tier: "enterprise" }]);
    expect(inspect.rows(world.crm, "main", "SELECT count(*) AS c FROM campaigns")).toEqual([{ c: 50 }]);
    expect(inspect.tableHash(world.crm, sandbox, "campaigns")).toBe(inspect.tableHash(world.crm, "main", "campaigns"));
    expect(inspect.isDirty(world.crm, "main")).toBe(false);
    void worldState;
  });
});
