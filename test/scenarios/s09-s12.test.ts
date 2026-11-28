import path from "node:path";
import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { createWorld, attachWorld, peerCommit, inspect, ignoredSnapshot } from "../support/world.js";
import { markInvoicePaid, upgradeCustomer } from "../support/app-queries.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { Workspace } from "../../src/workspace.js";
import { TEST_HOOK } from "../../src/internal/test-hooks.js";
import { onCleanup, makeTempDir } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { createStockSqliteDb } from "../support/fixtures-stock.js";
import { Peer } from "../support/peer.js";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `other:${(e as Error).message}`; }
}

describe("[S09] crash and recovery (T13, D3, D5, D35)", () => {
  it("[S09][T13] a crash after the first instance's commit: a new workspace resumes the same sandbox, the re-run skips what is merged and finishes the rest", async () => {
    const world = createWorld();
    const name = "ws-crashtest";
    const first = await attachWorld(world, { sandboxBranchName: name });
    await first.executeInstance("catalog", "UPDATE products SET name = 'crash-1' WHERE id = 1");
    await upgradeCustomer(first, "cust-0001", "pro");
    await markInvoicePaid(first, 2);
    await first.saveWork("work before the crash");
    (first as unknown as Record<symbol, unknown>)[TEST_HOOK] = (point: string) => { if (point === "afterCommit:catalog") throw new Error("process died"); };
    await expect(first.mergeBack()).rejects.toThrow("process died");
    expect(inspect.rows(world.catalog, "main", "SELECT name FROM products WHERE id = 1")).toEqual([{ name: "crash-1" }]);
    expect(inspect.rows(world.crm, "main", "SELECT tier FROM customers WHERE id = 'cust-0001'")).toEqual([{ tier: "free" }]);
    expect(inspect.rows(world.billing, "main", "SELECT status FROM invoices WHERE id = 2")).toEqual([{ status: "sent" }]);
    for (const id of ["catalog", "crm", "billing"] as const) expect(inspect.isDirty(world[id], "main")).toBe(false);

    // the process "dies": its connections are gone, the sandbox branches stay
    for (const inst of first.allInstances()) { const c = inst.connection(); await c.enqueue(() => c.close()); }

    const second = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main", sandboxBranchName: name });
    onCleanup(async () => { try { await second.destroy({ discard: true }); } catch { /* ignore */ } });
    for (const id of ["catalog", "crm", "billing"] as const) await second.attachInstance(id, world[id], { resume: true });
    const outcomes = await second.mergeBack();
    expect(outcomes.map((o) => [o.instanceId, o.status])).toEqual([["catalog", "skipped"], ["crm", "succeeded"], ["billing", "succeeded"]]);
    expect(inspect.rows(world.crm, "main", "SELECT tier FROM customers WHERE id = 'cust-0001'")).toEqual([{ tier: "pro" }]);
    expect(inspect.rows(world.billing, "main", "SELECT status FROM invoices WHERE id = 2")).toEqual([{ status: "paid" }]);
    await second.destroy();
    for (const id of ["catalog", "crm", "billing"] as const) expect(inspect.branches(world[id]).map((b) => b.name)).toEqual(["main"]);
  });

  it("[S09][D35] resume: true on a file that lacks the sandbox throws SANDBOX_MISSING and creates nothing", async () => {
    const world = createWorld();
    const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main", sandboxBranchName: "ws-lost" });
    onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
    await ws.attachInstance("catalog", world.catalog); // only catalog has the sandbox
    let err: LibraryError | undefined;
    try { await ws.attachInstance("crm", world.crm, { resume: true }); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("SANDBOX_MISSING");
    expect(err?.instanceId).toBe("crm");
    expect(inspect.branches(world.crm).map((b) => b.name)).toEqual(["main"]);
    await ws.attachInstance("crm", world.crm); // the caller attaches it again without resume
    expect(inspect.branches(world.crm).map((b) => b.name)).toEqual(["main", "ws-lost"]);
  });
});

describe("[S10] cross-process contention (T12, T36, D33)", () => {
  it("[S10][T36] saveWork waits for a peer process that holds the write lock, and the event loop is never blocked for long", async () => {
    const world = createWorld();
    const ws = await attachWorld(world, { busyTimeoutMs: 5000 });
    await markInvoicePaid(ws, 2);
    const peer = new Peer();
    onCleanup(() => peer.exit());
    await peer.send("open", { file: world.billing, branch: "main" });
    await peer.send("beginImmediate");
    const held = peer.send("hold", { ms: 1500 }).then(() => peer.send("rollback"));

    let ticks = 0;
    let last = Date.now();
    let maxGap = 0;
    const timer = setInterval(() => { ticks++; const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 50);
    const t0 = Date.now();
    let outcomes;
    try { outcomes = await ws.saveWork("saved while a peer holds the lock"); } finally { clearInterval(timer); }
    const elapsed = Date.now() - t0;
    await held;
    expect(outcomes?.map((o) => o.status)).toEqual(["skipped", "skipped", "succeeded"]);
    expect(elapsed >= 1200).toBe(true); // it really waited for the peer
    expect(ticks >= 5).toBe(true); // ...while the timer kept ticking
    expect(maxGap < 1000).toBe(true); // the native wait is a 100 ms slice; a blocked loop would show a gap of the whole 1500 ms
    expect(inspect.rows(world.billing, ws.sandboxBranchName, "SELECT status FROM invoices WHERE id = 2")).toEqual([{ status: "paid" }]);
  });

  it("[S10][T12] with busyTimeoutMs 300 the same wait ends in a retryable error and the call can be repeated", async () => {
    const world = createWorld();
    const ws = await attachWorld(world, { busyTimeoutMs: 300 });
    await markInvoicePaid(ws, 2);
    const peer = new Peer();
    onCleanup(() => peer.exit());
    await peer.send("open", { file: world.billing, branch: "main" });
    await peer.send("beginImmediate");
    let err: WorkspaceOperationError | undefined;
    try { await ws.saveWork("too impatient"); } catch (e) { err = e as WorkspaceOperationError; }
    expect(err instanceof WorkspaceOperationError).toBe(true);
    const failed = err?.outcomes.find((o) => o.status === "failed");
    expect(failed?.instanceId).toBe("billing");
    expect(failed?.error?.retryable).toBe(true);
    await peer.send("rollback");
    expect((await ws.saveWork("second try")).map((o) => o.status)).toEqual(["skipped", "skipped", "succeeded"]);
  });
});

describe("[S11] values round-trip across databases (T35, D31)", () => {
  it("[S11][T35] BLOBs and integers above 2^53: native Uint8Array and bigint through queryInstance, {$base64} and decimal strings in the JSON reports", async () => {
    const world = createWorld();
    const ws = await attachWorld(world);
    const images = (await ws.queryInstance("catalog", "SELECT id, image FROM products WHERE id IN (9, 10) ORDER BY id")) as { id: number; image: unknown }[];
    expect(images[0]?.image).toBe(null);
    expect(images[1]?.image instanceof Uint8Array).toBe(true);
    expect(Buffer.from(images[1]?.image as Uint8Array).toString()).toBe("img-10");
    const big = (await ws.queryInstance("billing", "SELECT id, amount FROM ledger WHERE id IN (99, 100) ORDER BY id")) as { id: number; amount: unknown }[];
    expect(big[0]?.amount).toBe(9900); // within the safe range: a number
    expect(big[1]?.amount).toBe(9007199254741093n); // above it: a bigint, no precision lost

    // the app changes the values; the JSON diff encodes them
    await ws.executeInstance("catalog", "UPDATE products SET image = ? WHERE id = 10", [new Uint8Array([0, 1, 254, 255])]);
    await ws.executeInstance("billing", "UPDATE ledger SET amount = ? WHERE id = 100", [9223372036854775000n]);
    await ws.saveWork("values");
    const diff = await ws.diff({ includeRows: true });
    const p = (diff.find((d) => d.instanceId === "catalog")?.tables[0]?.rows as Record<string, unknown>[])[0];
    expect(p).toMatchObject({ from_image: { $base64: "aW1nLTEw" }, to_image: { $base64: "AAH+/w==" } });
    const l = (diff.find((d) => d.instanceId === "billing")?.tables[0]?.rows as Record<string, unknown>[])[0];
    expect(l).toMatchObject({ from_amount: "9007199254741093", to_amount: "9223372036854775000" });
    expect(JSON.parse(JSON.stringify(diff))).toEqual(diff);
    const after = (await ws.queryInstance("billing", "SELECT amount FROM ledger WHERE id = 100")) as { amount: unknown }[];
    expect(after[0]?.amount).toBe(9223372036854775000n);
    await ws.mergeBack();
    expect(inspect.rows(world.billing, "main", "SELECT CAST(amount AS TEXT) AS s FROM ledger WHERE id = 100")).toEqual([{ s: "9223372036854775000" }]);
  });
});

describe("[S12] attach validation across a mixed set (T22, D24, D29, D34)", () => {
  it("[S12][T22] each bad file throws its code and leaves no stray branch; the good one attaches", async () => {
    const dir = makeTempDir();
    const stock = createStockSqliteDb(dir, "stock.db");
    const missing = path.join(dir, "missing.db");
    const withRule = createDoltliteDb(dir, "rule.db", {
      schema: "CREATE TABLE users(id INTEGER PRIMARY KEY);",
      seed: "INSERT INTO dolt_nonlocal_tables VALUES ('shared_%', 'main', NULL, 'immediate');"
    });
    const good = createDoltliteDb(dir, "good.db", { schema: "CREATE TABLE users(id INTEGER PRIMARY KEY);" });
    const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
    onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });

    expect(await codeOf(ws.attachInstance("stock", stock))).toBe("NOT_A_DOLTLITE_DATABASE");
    expect(await codeOf(ws.attachInstance("missing", missing))).toBe("FILE_NOT_FOUND");
    expect(await codeOf(ws.attachInstance("uri", `file:${good}`))).toBe("INVALID_ARGUMENT");
    expect(await codeOf(ws.attachInstance("rule", withRule))).toBe("UNSUPPORTED_DATABASE");
    await ws.attachInstance("good", good);

    expect(fs.existsSync(missing)).toBe(false);
    expect(inspect.branches(withRule).map((b) => b.name)).toEqual(["main"]); // the branch attach created was cleaned up
    expect(inspect.branches(good).map((b) => b.name)).toEqual(["main", ws.sandboxBranchName]);
    expect((await ws.listInstances()).map((i) => i.id)).toEqual(["good"]);
    void peerCommit; void ignoredSnapshot;
  });
});
