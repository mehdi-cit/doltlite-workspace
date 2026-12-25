# Building an application on doltlite-workspace: the realistic example, end to end

Most applications that use `doltlite-workspace` look like this one: several DoltLite databases, some of them seen only through queries, an in-memory model the app's own code works on, and one safe step that writes every change back. This folder is a small, complete, tested version of that. Read it as a walk-through of one application; every snippet below is real code from the folder. The self-contained reference for building your own is [`GUIDE.md`](../../GUIDE.md). All data is synthetic.

```sh
npm run build
node examples/realistic/main.ts                    # Node 24 and newer, a fresh temporary folder
node --experimental-strip-types examples/realistic/main.ts      # Node 22.12
node examples/realistic/main.ts --data ./my-data   # a folder that already exists; a second run finds the databases already there
npm run typecheck:examples
```

## 1. The shape of the application

```
 startup        createDatabase (if missing)  ->  housekeeping (leftover sandboxes, compact)  ->  one Workspace, attach all
 read           queryInstance: any SELECT, including queries that show only part of a table
 model          rows -> your own objects (the mapper, or your own code)
 work           your logic edits the objects: create, update, delete, import
 convert        objects -> a neutral change set -> ordered, parameterized SQL
 write          through ws.agentView(): executeInstance in the sandbox -> saveWork -> previewMerge
 merge          only the code holding the Workspace: mergeBack({ validate })
 verify         read the real branches again and check what changed
 always         destroy() at the end; destroy({ discard: true }) if anything failed, unless the merge was partial
```

The point of the library is the **write** step. Everything you do in the sandbox is private: the real branches (`main`) of all databases change **together at `mergeBack`, or not at all**. Until then a crash, a failing statement or a conflicting peer leaves the real data as it was.

Files of the example:

| File | Role |
|---|---|
| `main.ts` | The flow above, in order. `run(options)` is also what the tests call. |
| `databases.ts` | Schemas, seed data, "create if missing", startup housekeeping. |
| `sources.ts` | The queries, including the two subset queries. |
| `domain.ts` | The application's own classes. They know nothing about databases. |
| `mappings.ts` | How rows and objects map to each other, both ways. |
| `scenario.ts` | The application's logic: plain TypeScript on plain objects. |
| `save.ts` | Cross-database validation, ordering, SQL; applying in the sandbox through an agent view; the checked merge. |
| `verify.ts` | The integrity proof, with plain SQL and no mapper. |

## 2. Startup: create the databases if they are missing

`createDatabase` is the one place the library creates a file. It never overwrites (`FILE_EXISTS`), commits your schema as the first commit (a sandbox starts at the committed tip), and leaves nothing behind if the schema fails. So it is safe to call on every start:

```ts
try {
  await createDatabase(file, { schema, commitMessage: "schema and seed data", committer: { name: "My App", email: "app@example.invalid" } });
  created = true;
} catch (error) {
  if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error;
  created = false; // already there: untouched
}
```

The folder must already exist; the library never creates folders. For real schema changes later, write your own migration and run it as a normal change through a workspace (so it is saved and merged like data).

### Housekeeping before anything is attached

A run that crashes or is killed leaves its sandbox branches in the files, and a file never shrinks by itself. So at startup, before attaching, the example cleans up (`housekeeping` in `databases.ts`):

```ts
for (const [id, file] of Object.entries(files)) {
  const leftovers = await listSandboxes(file);                                // { name, dirty, unmergedCommits, ... } per ws-… branch
  if (leftovers.length === 0) continue;
  const results = await deleteSandboxes(file, leftovers.map((s) => s.name));  // keeps any that hold unmerged or uncommitted work
  if (results.some((r) => r.status === "deleted")) await compactDatabase(file); // dolt_gc: needs the file to itself
}
```

It prints `housekeeping: no leftover sandboxes`, or for example `housekeeping: removed 1 leftover sandbox(es), kept 1 that hold unmerged work (crm:ws-crashed-work); compacted crm`.

- **Why it is safe here:** this app runs one workspace at a time, and none is running yet, so every sandbox found now is a leftover. An app with several processes must first ask its own records which sandboxes are still in use; deleting a live sandbox makes that workspace's next write fail.
- **Work is never thrown away silently:** `deleteSandboxes` skips sandboxes with unmerged commits or uncommitted changes unless you pass `force: true`, and it only accepts names with the sandbox prefix (`ws-`), so your own branches are never touched. The kept ones are named in the log for a person to look at (or resume, if you stored the sandbox name: see GUIDE.md, crash-safe jobs).
- **Compaction needs the file to itself:** `compactDatabase` fails (changing nothing) while any other connection has the file open. Startup, before attaching, is the right moment.

## 3. One workspace for the whole task

```ts
const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "My App", email: "app@example.invalid" } });
for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file); // ids: "crm", "catalog", "orders"
```

Every attached database gets the same private sandbox branch. Think of one `Workspace` as one unit of work across all your databases. Create one per task or request, not one for the process lifetime, and always end it:

```ts
try { /* ... the work ... */ await ws.destroy(); }
catch (error) {
  if (error instanceof WorkspaceOperationError && error.partial) throw error; // half-merged: keep the sandboxes, run mergeBack again
  await ws.destroy({ discard: true }).catch(() => undefined);                  // nothing merged: drop the sandboxes
  throw error;
}
```

## 4. Read: queries, including subsets

`queryInstance(id, sql, params?)` runs one read-only statement. Anything a SELECT can express works, so the app may see only part of a table:

```ts
// Q1: which rows and columns the app sees
"SELECT id, display_name, tier FROM customers WHERE active = 1 ORDER BY id"
// Q2: a join
"SELECT a.customer_id, a.region FROM addresses a JOIN customers c ON c.id = a.customer_id WHERE c.active = 1 AND a.kind = 'default' ORDER BY a.customer_id"
```

### A subset limits what you read, not what you can change

Data seen through a query is **fully writable**: update it, add rows, delete rows, even change a column the query filters on. What a subset guarantees is the other direction: **what you never read, you never write.** An update carries only the columns that changed, and rows the query does not return are never part of the model, so they cannot be altered or deleted by accident. In this example, through the two queries the app:

| Change made through the subset | Written to `crm.db` |
|---|---|
| New customer with an order | `customers` and `addresses` rows (hidden columns take their defaults) |
| Tier upgrade | `UPDATE customers SET tier = ?` (one column) |
| Region change (comes from the join Q2) | `UPDATE addresses SET region = ?` |
| Close a customer (`active = 0`, the column Q1 filters on) | `UPDATE customers SET active = ?`; the customer leaves the subset on the next read |
| Delete a customer | `DELETE` of its `customers` and `addresses` rows |

And these are provably untouched afterwards: `credit_limit_cents` and `internal_notes` of every surviving customer, customers that were already inactive (and their orders), and the 5,000-row `interactions` table.

### What to design for when writing through a query

- **Every written row must map back to a table row.** A join like Q2 works because it maps back to `addresses`. A value that is aggregated or computed has no row to write to; keep it out of `toRows`, or write its source columns.
- **Hidden rows can collide with new ones.** A new customer id could equal an id the subset hides. The example passes the ids in use as `known` rows (ids only, never the hidden content), so new ids avoid them. If you cannot ask for ids, a collision is still caught by the primary key and the whole write is refused.
- **Deleting a row can leave hidden rows that depend on it.** Deleting `cust-0005` removes its `customers` and `addresses` rows, but its hidden `interactions` stay: the app does not own them. Decide per application: close instead of delete (as `cust-0004` shows), extend the mapping to cover the dependents, or forbid the delete in `validate`.
- **A write can move a row out of the subset.** After `close()` the customer is no longer returned by Q1. That is usually what you want; just do not expect to read it back through the same query.

## 5. Model: rows to your own objects

The application's classes (`domain.ts`) are ordinary: methods, `Map` and `Set` containers, value objects such as `Money`, back references. The mapper (`doltlite-workspace/mapper`, see [its README](../../src/mapper/README.md)) builds them from rows:

```ts
const a = compose<AccountsGraph>(accountsMapping, sources.accounts); // { roots, snapshot }
const b = compose<CatalogGraph>(catalogMapping, sources.catalog);
```

Two graphs are built here, independently, and `catalog.db` feeds both:

- **Graph A** (customers with orders; callback style): full control for classes with behavior. Products are read-only *references* here: A never writes them.
- **Graph B** (the catalog; declarative style): `fields` plus converters for plain tables, and a many-to-many link table (`product_categories`) held as `Set` containers. B owns the products.

You do not have to use the mapper. Without it you read rows with `queryInstance`, run your own SQL with `executeInstance`, and the rest of this guide (sandbox, save, preview, merge back) is unchanged. The mapper is for when your model is richer than rows, or when several sources of change must be combined safely.

## 6. Work: plain code on plain objects

`scenario.ts` has no rows and no SQL. It gets the compose results and finds objects by key with `lookup`, which returns the very instances the mapper built (roots, children and references alike). A product no order line used before is still reachable, and a new line points at the same shared `Product` object as the existing ones:

```ts
const product = (id: number) => a.lookup<Product>("product", { id });    // a reference of graph A (never written by A)
const byId = (id: string) => a.lookup<Customer>("customer", { id });     // a root
const category = (id: number) => b.lookup<Category>("category", { id }); // graph B

byId("cust-0002").upgrade("enterprise");              // a class method
byId("cust-0001").orders.delete(101);                  // remove a Map entry: the order and its lines will be deleted
(byId("cust-0001").orders.get(100) as Order).addLine(product(5), 1);
byId("cust-0004").close();                             // writes active = 0
graph.customer.splice(index, 1);                       // delete a customer
category(1).products.delete(product(2));               // delete a link row
category(3).products.add(product(5));                  // add a link row
```

### Objects that did not come from a database

A price list arrives as JSON text. Treat it as untrusted: parse it, check its shape with an allowlist, then map it straight to rows. An existing sku becomes a price update (only the price column); a new sku becomes a new product:

```ts
const imported = parsePriceList(json);   // throws on a wrong shape, a bad sku or a negative price
diff(importMapping, undefined, { priceItem: imported }, { existing: [...allProducts, ...rowsInserted(changeB)] });
```

`existing` tells the mapper which rows are already there (including rows another source of change is about to insert), so ids are not handed out twice and a collision with another change is found later by `merge`.

## 7. Convert: neutral change set, then ordered SQL

```ts
const changeA = diff(accountsMapping, a.snapshot, a.roots, { known: sources.reserved });
const changeB = diff(catalogMapping, b.snapshot, b.roots);
const changeImport = diff(importMapping, undefined, { priceItem: imported }, { existing: [...] });
const change = merge([changeA, changeB, changeImport]); // identical edits coalesce, contradictions throw
```

`diff` compares the rows the objects stand for now with the rows read at compose time, so the result holds only real changes (inserts, updates with only the changed columns, deletes). It is plain data you can log, test, store (`serializeChangeSet`) or review before anything is written. `merge` refuses contradictions: two sources setting one column to different values, or updating a row another deletes.

Then check the rules SQL cannot enforce across databases, on the data **as it will be**, before writing anything (`validatePlan` in `save.ts`: every order has an existing customer, every line an existing order and product), order the statements and turn them into SQL:

```ts
const statements = toSql(order(change, [accountsMapping, catalogMapping, importMapping], CROSS_DATABASE_ORDER));
```

`order` puts inserts of parents first and deletes of children first; `CROSS_DATABASE_ORDER` adds the dependencies between databases (customers before orders, products before lines). Every value in the result is a bound parameter; no SQL text is ever built from data.

## 8. Write in the sandbox through an agent view, merge from the code that owns the workspace

The step that applies the statements does not get the `Workspace`. It gets `ws.agentView()`, a narrowed object that can write, save and look (query, execute, status, diff, log, describe, saveWork, the previews, syncFromSource) but has **no `mergeBack`, `destroy`, attach or instance access, and never shows file paths** (`applyInSandbox` in `save.ts`):

```ts
export async function applyInSandbox(sandbox: AgentWorkspace, statements: readonly SqlStatement[]): Promise<SandboxReport> {
  for (const s of statements) await sandbox.executeInstance(s.db, s.sql, s.params); // in the sandboxes only
  await sandbox.saveWork("realistic example: orders, catalog and customers");         // commit every sandbox
  const preview = await sandbox.previewMerge();                                        // would it merge cleanly? nothing changes
  if (!preview.clean) throw new Error("the merge would conflict ...");
  // ...collects the changed tables from sandbox.diff()
}
```

Only `main.ts`, which created and holds the `Workspace`, changes real branches:

```ts
const report = await applyInSandbox(ws.agentView(), statements);
log(`mergeBack: ${await mergeChecked(ws)}`);   // ws.mergeBack({ validate: crossDatabaseRules }): all databases or none
```

Here the narrowed step is the app's own code, which shows the least-privilege shape: whoever writes cannot publish. Swap `applyInSandbox` for an AI agent, a plugin or a script you do not fully trust, hand it the same `AgentWorkspace`, and nothing else changes: the guard keeps its SQL inside the sandbox, the view keeps it away from merging and file paths, and your code reviews (`diff`, `previewMerge`) and decides. Give such an agent `WORKSPACE_AGENT_GUIDE` (it explains the view) and its own `committer`.

`mergeBack({ validate })` then re-checks the rules between databases (`crossDatabaseRules` in `save.ts`) on the data as it will be after the merge, with every file locked: a peer who changed a source meanwhile cannot slip a broken reference in between the check and the commit.

What can go wrong, and what happens (each is a test in `test/examples/realistic.test.ts`):

| Situation | Result |
|---|---|
| A statement fails | Thrown inside `applyInSandbox`, before `saveWork`; `destroy({ discard: true })` drops the sandboxes; no source moved. |
| A peer (another process, a teammate) changed the same row on `main` meanwhile | `previewMerge` is not clean; nothing is merged in any database. See `examples/ts/02-conflict.ts` for row-level resolutions. |
| Your own sources of change contradict each other (import vs graph B) | `merge` throws before any SQL runs. |
| A peer deleted a customer an order points to (no row conflict anywhere) | The `validate` hook (`crossDatabaseRules` in `save.ts`) sees the merged data with every file locked and refuses; nothing is merged. |
| `mergeBack` committed some databases and failed on others | The error has `partial: true`; `main.ts` then keeps the sandboxes (discarding would lose the rest) so `mergeBack` can be run again. |
| The process crashes mid-work | The sandboxes survive on disk. The next start's housekeeping removes the empty ones and keeps (and names) any holding work; a job that stored its sandbox name can resume instead (`examples/ts/03-crash-recovery.ts`). |
| Hostile or malformed input | Refused at the boundary (`parsePriceList`, mapping `validate`), and values are parameters anyway. |

## 9. Verify

`verify.ts` reads the real `main` branches with plain SQL (a separate `DoltLiteInstance` per file, no workspace, no mapper) and compares them with a hand-written list of expected changes, so a bug in the mapping cannot hide from it:

- each database changed only its own tables;
- every table's rows equal the expected rows exactly;
- the hidden parts are unchanged (the `interactions` table hash, hidden columns, inactive customers and their orders);
- references across databases are intact.

A production app would not repeat this on every run, but the same pattern, a small independent check of the properties you promise, is the best protection when many sources of change meet.

## 10. Checklist for your own application

- **Folder and files:** the data folder must exist; the library creates database files, never folders. A database file has a hidden lock sidecar (`.<name>.db-lock`) next to it while open. Back up the files with no workspace running.
- **One unit of work, one workspace**, always ended; never discard after a partial merge (`error.partial`). Do not share a workspace between unrelated tasks.
- **Least privilege:** hand code that only needs to write (an agent, a plugin, a helper) `ws.agentView()`, and keep `mergeBack` and `destroy` in the code that owns the workspace.
- **Housekeeping:** at startup (or in a maintenance window) remove leftover sandboxes with `listSandboxes` / `deleteSandboxes` and reclaim space with `compactDatabase`, while nothing else has the files open.
- **Parameters, always.** Pass values as `params`; never build SQL from data. The guard refuses commits, branch switches and similar escapes inside a workspace.
- **Validate at the boundary:** external input (JSON, user input, an agent's output) is checked before it becomes objects; use allowlists.
- **Keys:** decide who creates new ids (the app, `newKey`, a database default) and tell the mapper about ids it cannot see (`known`).
- **Committer identity:** set `committer` so history says who changed what.
- **Test with a real file:** the example's tests use temporary folders and read the real branches with raw reads, not through your own code.
- **Personal data:** use synthetic data in tests and examples, as here; keep real personal data out of logs and commit messages.
- **Runtime:** Node 22.12 or newer (Node only; Bun is not supported, because the driver can crash it: [BUN_CRASH.md](../../docs/BUN_CRASH.md)). The package is ESM.

## 11. Where to go next

| You want to | Look at |
|---|---|
| The smallest end-to-end flow | `examples/ts/01-quick-tour.ts` |
| Resolve a conflict with a peer | `examples/ts/02-conflict.ts` |
| Survive a crash | `examples/ts/03-crash-recovery.ts` |
| Hand a workspace to an AI agent safely | `ws.agentView()` (section 8 here) and `examples/ts/04-agent.ts` |
| Create databases on first start | `examples/ts/05-create-database.ts` |
| Every mapper option | [`src/mapper/README.md`](../../src/mapper/README.md) |
| Every library call, error code and rule | [`GUIDE.md`](../../GUIDE.md) (self-contained) or the root [`README.md`](../../README.md) |
