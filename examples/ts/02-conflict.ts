// A conflict: somebody changes the same row on the source branch while your workspace is running.
// mergeBack refuses (nothing is changed anywhere), you look at the report, and resolve it explicitly.
// Run: node examples/ts/02-conflict.ts   (after npm run build; on Node 22.12 add --experimental-strip-types)
import { DoltLiteInstance, Workspace, WorkspaceOperationError, doltliteAdapter, type InstanceOutcome, type ResolutionPlan } from "doltlite-workspace";
import { createDemo, peerCommit } from "./_demo-db.ts";

const summarize = (outcomes: InstanceOutcome[]): string => outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", ");

const demo = createDemo();
const ws = new Workspace({ defaultSourceBranch: "main" });
try {
  await ws.attachInstance("catalog", demo.catalog);
  await ws.attachInstance("billing", demo.billing);
  await ws.executeInstance("catalog", "UPDATE products SET price_cents = 1100 WHERE id = 1"); // your change
  await ws.executeInstance("billing", "UPDATE invoices SET status = 'sent' WHERE id = 1");
  await ws.saveWork("my price and invoice change");

  // Meanwhile a peer changes the same product on the source branch.
  peerCommit(demo.catalog, "main", "UPDATE products SET price_cents = 1500 WHERE id = 1; UPDATE products SET name = 'Rope (long)' WHERE id = 2", "peer price change");

  // 1. A preview tells you what would happen. Rows are included on request.
  const preview = await ws.previewMerge({ includeRows: true, rowLimit: 5 });
  console.log("preview clean:", preview.clean);
  const catalogReport = preview.instances.find((i) => i.instanceId === "catalog");
  console.log("conflicts:", JSON.stringify(catalogReport?.dataConflicts.map((c) => ({ table: c.table, count: c.count }))));

  // 2. mergeBack refuses with a report. billing was fine, but nothing was merged there either: all or nothing.
  try {
    await ws.mergeBack();
  } catch (error) {
    if (!(error instanceof WorkspaceOperationError)) throw error;
    console.log("mergeBack blocked:", summarize(error.outcomes));
  }

  // 3. Resolve: for this one row take the sandbox's value ("sandbox" = your work, "source" = the real branch).
  //    Everything else the peer changed (the rope's name) is kept. Alternatives: a whole table ("sandbox" / "source"),
  //    a default per database, or force: true, which makes the sandbox win on conflicting rows only.
  const resolutions: ResolutionPlan = { catalog: { tables: { products: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } };
  console.log("mergeBack:", summarize(await ws.mergeBack({ resolutions })));

  // Check the real branch with a standalone instance (no sandbox, no guard: this is your own tooling).
  const source = new DoltLiteInstance(demo.catalog, doltliteAdapter, { branch: "main" });
  try {
    const rows = (await source.query("SELECT id, name, price_cents FROM products WHERE id IN (1, 2) ORDER BY id")) as { id: number; name: string; price_cents: number }[];
    console.log("source now:", JSON.stringify(rows));
  } finally {
    await source.close();
  }

  await ws.destroy();
  console.log("done");
} catch (error) {
  await ws.destroy({ discard: true }).catch(() => undefined);
  throw error;
} finally {
  demo.cleanup();
}
