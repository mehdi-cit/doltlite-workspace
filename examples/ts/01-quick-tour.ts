// Quick tour: attach two databases, edit them, save, look at the changes, preview the merge, merge back, clean up.
// Run: node examples/ts/01-quick-tour.ts   (after npm run build; on Node 22.12 add --experimental-strip-types)
import { Workspace, type InstanceOutcome } from "doltlite-workspace";
import { createDemo } from "./_demo-db.ts";

/** "catalog=succeeded, billing=succeeded" */
const summarize = (outcomes: InstanceOutcome[]): string => outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", ");

const demo = createDemo();
const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "Quick Tour", email: "tour@example.invalid" } });
try {
  // Every attached file gets the same private sandbox branch, copied from "main".
  await ws.attachInstance("catalog", demo.catalog);
  await ws.attachInstance("billing", demo.billing);
  console.log("sandbox branch:", ws.sandboxBranchName);

  // Edit. One executeInstance call is one atomic unit; pass values as params, never build SQL from them.
  await ws.executeInstance("catalog", "UPDATE products SET price_cents = price_cents + ? WHERE id = ?", [100, 1]);
  const invoice = await ws.executeInstance("billing", "INSERT INTO invoices (customer, total_cents, status) VALUES (?, ?, 'draft')", ["cust-3", 4200]);
  console.log("new invoice id:", invoice.lastInsertRowid);

  // Read. queryInstance is read-only and takes exactly one statement. Rows are unknown[]: give them the type you expect.
  const rows = (await ws.queryInstance("catalog", "SELECT price_cents FROM products WHERE id = 1")) as { price_cents: number }[];
  console.log("price of product 1 in the sandbox:", rows[0]?.price_cents);

  // Look at what changed, per database.
  for (const s of await ws.status()) console.log(`status ${s.id}: uncommitted tables = ${s.uncommitted.map((u) => u.table_name).join(", ") || "none"}`);

  // Save (commit) every sandbox, then see the committed diff.
  console.log("saveWork:", summarize(await ws.saveWork("price change and a new invoice")));
  for (const d of await ws.diff()) console.log(`diff ${d.instanceId}: ${d.tables.map((t) => `${t.name} (${t.diffType})`).join(", ")}`);

  // Preview, then merge every sandbox into its source branch: all databases or none.
  const preview = await ws.previewMerge();
  console.log("preview clean:", preview.clean);
  console.log("mergeBack:", summarize(await ws.mergeBack()));

  await ws.destroy(); // deletes the sandbox branches and closes the connections
  console.log("done");
} catch (error) {
  await ws.destroy({ discard: true }).catch(() => undefined);
  throw error;
} finally {
  demo.cleanup();
}
