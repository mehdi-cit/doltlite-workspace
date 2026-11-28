// A realistic application on top of doltlite-workspace and its mapper: three DoltLite databases (one exposed only as a read-only
// subset), two independent in-memory object graphs, an import of objects that never came from a database, and a safe write-back.
// Run: node examples/realistic/main.ts [--data <folder>]   (after npm run build; on Node 22.12 add --experimental-strip-types)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DoltLiteInstance, Workspace, WorkspaceOperationError, doltliteAdapter } from "doltlite-workspace";
import { compose, diff, merge, rowsInserted } from "doltlite-workspace/mapper";
import type { SqlStatement } from "doltlite-workspace/mapper";
import { ensureDatabases, housekeeping, type DatabaseFiles } from "./databases.ts";
import type { Customer } from "./domain.ts";
import { accountsMapping, catalogMapping, importMapping } from "./mappings.ts";
import { applyInSandbox, mergeChecked, planStatements, validatePlan } from "./save.ts";
import { PRICE_LIST_JSON, editAccounts, editCatalog, parsePriceList, type AccountsGraph, type CatalogGraph } from "./scenario.ts";
import { readSources } from "./sources.ts";
import { readState, verify, type Check, type Query } from "./verify.ts";

export interface RunOptions {
  /** A folder that already exists. Default: a fresh temporary folder, removed at the end. */
  dataDir?: string;
  log?: (line: string) => void;
  /** JSON text of the price list to import. Default: the example's own. */
  priceList?: string;
  /** Seams for tests: change the SQL before it is applied, or act between saveWork and the merge (a peer changing a source). */
  hooks?: { editStatements?: (s: SqlStatement[]) => SqlStatement[]; beforeMerge?: (files: DatabaseFiles) => Promise<void> | void };
}

export interface RunResult {
  files: DatabaseFiles;
  created: Record<keyof DatabaseFiles, boolean>;
  checks: Check[];
  statements: number;
  counts: { inserts: number; updates: number; deletes: number };
}

export async function run(options: RunOptions = {}): Promise<RunResult> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const ownFolder = options.dataDir === undefined;
  const folder = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dlw-realistic-"));
  try {
    // 1. Startup: create each database when it is missing (a database that is there is never touched).
    const { files, created } = await ensureDatabases(folder);
    log(`databases: ${(Object.keys(files) as (keyof DatabaseFiles)[]).map((k) => `${k}=${created[k] ? "created" : "already there"}`).join(", ")}`);

    // Housekeeping before anything is attached: sandboxes left by a crashed run are removed (unless they hold work), files compacted.
    const kept = await housekeeping(files);
    log(kept.removed.length + kept.kept.length === 0
      ? "housekeeping: no leftover sandboxes"
      : `housekeeping: removed ${kept.removed.length} leftover sandbox(es)${kept.kept.length > 0 ? `, kept ${kept.kept.length} that hold unmerged work (${kept.kept.join(", ")})` : ""}; compacted ${kept.compacted.join(", ") || "nothing"}`);

    // 2. One workspace, one sandbox branch per database.
    const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "Realistic Example", email: "example@example.invalid" } });
    let state;
    try {
      for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
      const query: Query = async (db, sql) => (await ws.queryInstance(db, sql)) as never;
      state = await readState(query);

      // 3. Read: the subset database only through its two queries; the others in full.
      const sources = await readSources(ws);
      log(`read: ${sources.accounts.activeCustomers?.length} active customers (Q1), ${sources.accounts.customerRegions?.length} regions (Q2), ${sources.accounts.orders?.length} orders, ${sources.catalog.products?.length} products`);

      // The demo edits are a one-time story: on a folder where they were already applied there is nothing left to show.
      if (sources.allProducts.some((r) => r.row.sku === "sku-000007")) {
        log("the scenario was already applied to this folder; nothing to do (delete the folder to start over)");
        await ws.destroy();
        return { files, created, checks: [], statements: 0, counts: { inserts: 0, updates: 0, deletes: 0 } };
      }

      // 4. Compose the two independent graphs.
      const a = compose<AccountsGraph>(accountsMapping, sources.accounts);
      const b = compose<CatalogGraph>(catalogMapping, sources.catalog);
      log(`graph A: ${a.roots.customer.length} customers with ${a.roots.customer.reduce((n: number, c: Customer) => n + c.orders.size, 0)} orders (orders of hidden customers are not part of it)`);
      log(`graph B: ${b.roots.category.length} categories, ${b.roots.product.length} products`);

      // 5. Manipulate: plain objects, plain methods.
      editAccounts(a.roots, sources.accounts.products ?? []);
      editCatalog(b.roots);
      const imported = parsePriceList(options.priceList ?? PRICE_LIST_JSON);

      // 6. Convert back to a neutral change set: each graph and the import on its own, then merged (contradictions are refused).
      const changeA = diff(accountsMapping, a.snapshot, a.roots, { known: sources.reserved });
      const changeB = diff(catalogMapping, b.snapshot, b.roots);
      const changeImport = diff(importMapping, undefined, { priceItem: imported }, { existing: [...sources.allProducts, ...rowsInserted(changeB)] });
      const change = merge([changeA, changeB, changeImport]);
      const problems = validatePlan(sources, change);
      if (problems.length > 0) throw new Error(`the plan breaks cross-database rules: ${problems.join("; ")}`);
      const plan = planStatements(change, [accountsMapping, catalogMapping, importMapping]);
      const statements = options.hooks?.editStatements?.(plan.statements) ?? plan.statements;
      log(`change set: ${plan.counts.inserts} inserts, ${plan.counts.updates} updates, ${plan.counts.deletes} deletes in ${change.tables.length} tables, ${statements.length} statements`);

      // 7. Save: the write-back step gets only the narrowed agent view (write, save, preview), never the Workspace.
      const report = await applyInSandbox(ws.agentView(), statements, () => options.hooks?.beforeMerge?.(files));
      //    Merge: only this code, which holds the Workspace, changes real branches. Anything that fails leaves them untouched.
      log(`mergeBack: ${await mergeChecked(ws)}`);
      await ws.destroy();

      // 8. Verify with plain SQL on the real branches.
      const checks = await verifyOnSources(files, state, report.changedTables);
      for (const c of checks) log(`${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail === "" ? "" : ` (${c.detail})`}`);
      if (checks.some((c) => !c.ok)) throw new Error("integrity verification failed");
      log(`all ${checks.length} integrity checks passed`);
      return { files, created, checks, statements: statements.length, counts: plan.counts };
    } catch (error) {
      // a merge that committed some databases and failed on others must be finished, not thrown away: keep the sandboxes
      if (error instanceof WorkspaceOperationError && error.partial) throw error;
      await ws.destroy({ discard: true }).catch(() => undefined); // nothing was merged: drop the sandboxes, the sources are unchanged
      throw error;
    }
  } finally {
    if (ownFolder) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Read the real `main` branches directly, with no workspace and no mapper. */
async function verifyOnSources(files: DatabaseFiles, before: Awaited<ReturnType<typeof readState>>, changedTables: Record<string, string[]>): Promise<Check[]> {
  const instances = Object.fromEntries(Object.entries(files).map(([id, file]) => [id, new DoltLiteInstance(file, doltliteAdapter, { branch: "main" })]));
  try {
    const query: Query = async (db, sql) => (await (instances[db] as DoltLiteInstance).query(sql)) as never;
    return verify(before, await readState(query), changedTables);
  } finally {
    await Promise.all(Object.values(instances).map((i) => i.close()));
  }
}

function parseArgs(argv: string[]): { dataDir?: string } {
  const i = argv.indexOf("--data");
  if (i === -1) return {};
  const dir = argv[i + 1];
  if (dir === undefined || dir.startsWith("--")) throw new Error("--data needs a folder");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`the folder ${dir} does not exist; create it first`);
  return { dataDir: path.resolve(dir) };
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(parseArgs(process.argv.slice(2))).catch((error: unknown) => {
    process.stderr.write(`failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
