# doltlite-workspace: the mini guide

This is a self-contained guide to the part of `doltlite-workspace` that a typical server application needs: several database files edited in one private sandbox, merged all or nothing, with conflicts shown to a person (or an LLM) and resolved, rules between databases, subsets, imports, and sessions that survive restarts and crashes. It is everything an application like the `doltlite-example` mini shop uses, and nothing else. You need no other document and no library source to build such an application. The full reference is `GUIDE.md`; everything here agrees with it.

Contents

1. [The model in one minute](#1-the-model-in-one-minute)
2. [Install and configure](#2-install-and-configure)
3. [Creating databases](#3-creating-databases)
4. [The workspace: attach, read, write](#4-the-workspace-attach-read-write)
5. [Status, review and history](#5-status-review-and-history)
6. [Save and merge back](#6-save-and-merge-back)
7. [Rules between databases: validate](#7-rules-between-databases-validate)
8. [Refusals: classify, read, explain](#8-refusals-classify-read-explain)
9. [Resolving conflicts: two paths](#9-resolving-conflicts-two-paths)
10. [Sync from main](#10-sync-from-main)
11. [Domain objects with the mapper](#11-domain-objects-with-the-mapper)
12. [Subsets: reading part, writing safely](#12-subsets-reading-part-writing-safely)
13. [Imports: a short workspace of their own](#13-imports-a-short-workspace-of-their-own)
14. [Sessions that survive restarts and crashes](#14-sessions-that-survive-restarts-and-crashes)
15. [Housekeeping and leftover sandboxes](#15-housekeeping-and-leftover-sandboxes)
16. [Standalone connections: reading main, simulating a colleague](#16-standalone-connections-reading-main-simulating-a-colleague)
17. [Errors](#17-errors)
18. [Rules to follow and pitfalls](#18-rules-to-follow-and-pitfalls)

---

## 1. The model in one minute

- A **database** is one DoltLite file (`.db`): SQLite with version control. It holds tables, history and branches. The shared data lives on the branch **`main`**.
- A **`Workspace`** is one unit of work over several database files. Each file is attached as an **instance** with an id you choose (`"products"`, `"customers"`, `"orders"`).
- Attaching creates a private **sandbox branch** in every file, all with the same name (`ws-` plus 8 characters), copied from `main`. You read and write **only the sandbox**.
- **`saveWork`** commits the sandboxes. **`mergeBack`** merges every sandbox into `main`, **all or nothing**: if any file would conflict, or your own `validate` rule says no, no file changes.
- **`syncFromSource`** brings what others committed on `main` into your sandboxes.
- An **execution guard** keeps your SQL inside the sandbox (no branch switching, no commits, no `ATTACH`, no transaction control).

```
createDatabase (once) -> attachInstance (sandbox per file) -> edit (SQL in the sandbox) -> saveWork -> mergeBack -> (keep working, or close / destroy)
                                                                     ^                                  |
                                                     syncFromSource -+                                  +-> refused: conflicts / constraints / rules -> resolve -> mergeBack
```

The library never calls a network service. It does not model your data; how rows become objects is up to you (plain SQL, or the optional mapper of section 11).

---

## 2. Install and configure

**Runtime:** Node `>=22.12.0` (Node only: Bun is not supported, because the driver can crash it). ESM package, no top-level await.

**Getting the package.** It is consumed as a local tarball. In the library folder run `npm run pack`: it builds `dist/` and writes `doltlite-workspace-<version>.tgz`. In your application:

```sh
npm install --save-exact ../path/to/doltlite-workspace/doltlite-workspace-0.1.0.tgz @dolthub/doltlite@0.51.15
```

`@dolthub/doltlite` is the required driver (peer dependency). Use exactly the verified version `0.51.15`: the library tests the driver at first use and refuses one it cannot guard (`UNSUPPORTED_DRIVER`). After a library change, run `npm run pack` again and reinstall the same `.tgz` path.

**TypeScript:**

```json
{ "compilerOptions": { "target": "ES2022", "module": "NodeNext", "moduleResolution": "NodeNext", "strict": true, "esModuleInterop": true, "skipLibCheck": true } }
```

Relative imports in your own code use `.js` extensions (NodeNext). Running sources directly with `tsx` works.

**Entry points used here:**

```ts
import {
  Workspace, createDatabase, listSandboxes, findSandbox, deleteSandboxes, DoltLiteInstance, doltliteAdapter,
  LibraryError, WorkspaceOperationError,
  readConflicts, resolveConflicts, refusalOf, setFaultHook,
  type MergeValidationView, type MergeValidator, type ResolutionPlan, type InstanceOutcome, type BatchStatement,
  type RowConflict, type ConflictDecision
} from "doltlite-workspace";
import { defineMapping, field, boolean01, compose, diff, order, toSql, quoteIdentifier, type Mapping, type Row, type RowTarget } from "doltlite-workspace/mapper";
```

---

## 3. Creating databases

`createDatabase(path, { schema?, commitMessage?, committer? })` creates a new file with your schema and makes the **first commit** (required: a never-committed file would look dirty and block merges). It never overwrites: an existing file gives `LibraryError` `FILE_EXISTS`, which you treat as "already there". It never creates folders (`INVALID_ARGUMENT` if the folder is missing). The schema string is trusted SQL (several statements allowed, no parameters): never pass user input.

```ts
import fs from "node:fs/promises";

const COMMITTER = { name: "My App", email: "app@example.invalid" };   // recorded on every commit

await fs.mkdir(dataDir, { recursive: true });
for (const [id, schema] of Object.entries(SCHEMAS)) {
  try {
    await createDatabase(`${dataDir}/${id}.db`, { schema, commitMessage: "schema v1", committer: COMMITTER });
  } catch (error) {
    if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error;   // already there: untouched
  }
}
```

Start databases **empty** (schema only) and fill them through an import (section 13) or your application; keep seed data out of the schema if users must be able to reset and re-import.

Do not declare SQL `REFERENCES` between tables if you want simple write ordering; SQL cannot enforce references between files anyway. Put every reference rule in `validate` (section 7). `UNIQUE` and `CHECK` constraints inside a table work normally.

Deleting a database: delete the file (and its hidden lock sidecar `.<name>.db-lock` next to it) yourself, only while nothing has it open. To reset, close or destroy every workspace first, delete the files, then create them again.

---

## 4. The workspace: attach, read, write

```ts
const ws = new Workspace({
  defaultSourceBranch: "main",          // the branch sandboxes are copied from and merged into
  committer: COMMITTER,
  sandboxBranchName: "ws-1a2b3c4d"      // optional: a FIXED name, needed to resume after a restart (section 14)
});
await ws.attachInstance("products", `${dataDir}/products.db`);
await ws.attachInstance("orders", `${dataDir}/orders.db`);
```

- The sandbox name must start with the prefix `ws-` and be a valid branch name (no spaces, none of `:?[\^~*`, no `..`; use ASCII), else `INVALID_SANDBOX_NAME`. `isValidSandboxName(name)` checks a stored name with the library's rules (DoltLite can still refuse a non-ASCII name or one with `//` at attach). Without `sandboxBranchName` the name is `ws-` and 8 random characters from `a-z0-9` (`GENERATED_SANDBOX_NAME`, default prefix only): fine for short work, not resumable.
- `attachInstance(id, path, { resume?: true })`: without `resume` the sandbox must not exist yet (`SANDBOX_EXISTS`); with `resume: true` it must exist (`SANDBOX_MISSING`). Each file at most once per workspace. A missing file is `FILE_NOT_FOUND` (attach never creates files); a file that is not a DoltLite database (a text file, a stock SQLite file, an empty file) is `NOT_A_DOLTLITE_DATABASE`, and nothing is created next to it.
- `ws.sandboxBranchName` gives the name in use.

**Reading.** `queryInstance(id, sql, params?)` runs exactly **one** read-only statement and returns plain row objects:

```ts
const rows = (await ws.queryInstance("products", "SELECT id, name, price_cents FROM products WHERE active = ? ORDER BY id", [1])) as Row[];
```

**Writing one statement.** `executeInstance(id, sql, params?)` runs one statement atomically and returns `{ changes, lastInsertRowid, rows? }`:

```ts
await ws.executeInstance("products", "UPDATE products SET price_cents = ? WHERE id = ?", [1100, 1]);
```

**Writing several statements atomically.** `executeBatch(id, [{ sql, params? }, ...])` runs several statements, **each with its own parameters**, in **one transaction**: if any fails (a constraint, a guard refusal), all are rolled back. Each entry holds exactly one statement; an empty list does nothing. It returns `{ changes, lastInsertRowid, results }`: one `{ changes, lastInsertRowid, rows? }` per statement, in order, with `rows` for a statement that returns rows (`RETURNING`, `SELECT`). Per statement, `changes` includes the rows changed by triggers and cascades, and `lastInsertRowid` of a statement that inserts nothing is the one from before. Use it for every logical change that needs more than one statement (an order and its lines), so that an error or a crash never leaves half of it:

```ts
await ws.executeBatch("orders", [
  { sql: "INSERT INTO orders(id, customer_id, status, placed_on) VALUES (?, ?, 'open', ?)", params: [6, "cust-0002", "2026-11-30"] },
  { sql: "INSERT INTO order_lines(order_id, line_no, product_id, qty, unit_price_cents) VALUES (?, 1, ?, ?, ?)", params: [6, 7, 1, 1599] }
]);
```

Statements for **different databases** cannot share a transaction: group them by database (keeping their order) and send one `executeBatch` per database. The merge is still all or nothing across databases.

```ts
interface DbStatement { db: string; sql: string; params: unknown[] }
async function runBatches(ws: Workspace, statements: readonly DbStatement[]): Promise<void> {
  const byDb = new Map<string, BatchStatement[]>();
  for (const s of statements) (byDb.get(s.db) ?? byDb.set(s.db, []).get(s.db)!).push({ sql: s.sql, params: s.params });
  for (const [db, batch] of byDb) await ws.executeBatch(db, batch);
}
```

**Values and parameters.** Always pass values as parameters, never build SQL from data. Parameters must be `null`, a number (not `NaN`), a string, a boolean (stored 0/1), a `bigint` within 64 bits, or a `Uint8Array`; `undefined`, `Date` and objects are `INVALID_ARGUMENT` (convert dates yourself, for example to `YYYY-MM-DD` text). The parameter count must match. Identifiers (table and column names) cannot be parameters: take them only from your own allowlist and quote them with `quoteIdentifier(name)` from the mapper.

**The driver is synchronous.** Every call returns a promise, but the database work itself blocks the event loop: nothing else in your process runs until it is done. Small calls take milliseconds; one `executeBatch` of 10,000 single-row inserts took 0.7 to 0.8 s on a developer laptop, in one uninterrupted block, and resolving tens of thousands of conflicts takes seconds. Run heavy work (large imports, large merges) in a worker thread or a separate process that your application starts. The library has no worker mode.

**What the guard refuses** (`NOT_ALLOWED_IN_WORKSPACE` or `TRANSACTION_CONTROL_NOT_ALLOWED`): `BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT` (the sandbox is your transaction; use `executeBatch`), `dolt_*` functions that change branches or history, `ATTACH`/`DETACH`/`VACUUM`, `TEMP` objects, most pragmas. Allowed and useful: ordinary SQL including DDL, `pragma_table_info(?)` (`SELECT name FROM pragma_table_info(?)` lists a table's columns), `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, and the read-only table function `dolt_at_<table>(branch)`, which reads a table as it is on another branch's last commit (section 8).

**Writes change the sandbox's working set, not history.** They become history at `saveWork`. Calls on one workspace may run in parallel (they are queued per database); await them all before closing.

---

## 5. Status, review and history

All read-only.

```ts
const statuses = await ws.status();
// per instance: { instanceId, sandboxBranch, sourceBranch, filePath,
//   uncommitted: { table_name, staged, status }[],   // unsaved edits
//   unmergedCommits: number,                         // saved work main does not have
//   behindSource: number,                            // commits on main the sandbox lacks
//   sourceDirty: boolean, ignoredChanges: boolean, sourceMissing: boolean }
const hasWork = statuses.some((s) => s.uncommitted.length > 0 || s.unmergedCommits > 0);

const d = await ws.describe();   // { sandboxBranch, sandboxPrefix, instances: InstanceStatus[] }

const changes = await ws.diff({ includeRows: true, limit: 50 });
// per instance: { instanceId, tables: [{ name, diffType, stat?: { rows_added, rows_deleted, rows_modified, ... }, rows? }] }
// each row has from_<col> and to_<col> per column plus diff_type ("added" | "modified" | "removed")

const history = await ws.log({ limit: 5 });
// per instance: { instanceId, commits: [{ commit_hash, committer, email, date, message }] }   newest first, sandbox commits only
```

`diff` shows what the sandbox changed since it was copied from main (not what others did on main). After a successful merge the diff is empty again. `behindSource > 0` after your own merge is normal (the merge commit exists on main only).

---

## 6. Save and merge back

**`saveWork(message)`** commits every sandbox; an unchanged one is skipped (`{ status: "skipped", detail: "nothing to commit" }`). Safe to repeat. Write meaningful messages: they are your audit trail. Pattern for crash safety: call `saveWork` right after **every** successful edit (section 14), so at most one in-flight edit is ever unsaved.

**`mergeBack({ validate?, validateTimeoutMs?, resolutions?, force? })`** returns one `InstanceOutcome` per instance on success: `{ instanceId, status: "succeeded" | "skipped" | "failed", detail?, commitHash? }`. `skipped` means "already merged" (calling it twice is harmless). It:

1. refuses with `LibraryError` `UNSAVED_WORK` if a sandbox has uncommitted changes (so: `saveWork` first) or `SOURCE_DIRTY` if someone left uncommitted changes on main;
2. locks every file, prepares every merge, runs your `validate` on the merged data (section 7);
3. commits the files one after the other only if everything is clean;
4. otherwise rolls back every file and throws `WorkspaceOperationError` (section 8). Nothing is committed anywhere.

Every merge adds a commit `Merge <sandbox> into main` to main. **`mergeBack` never deletes the sandboxes**: the workspace stays usable, keep editing and merge again.

```ts
async function merge(ws: Workspace, validate: MergeValidator): Promise<InstanceOutcome[]> {
  await ws.saveWork("merge: save pending edits");          // skips unchanged sandboxes
  return ws.mergeBack({ validate });                        // throws WorkspaceOperationError when refused
}
```

**What counts as a conflict.** DoltLite merges **cell by cell** against the common ancestor:

| Your sandbox | main (a colleague, since you started) | Result |
|---|---|---|
| changed column A of a row | changed column B of the same row | clean: both changes kept |
| changed a cell to X | changed the same cell to X | clean |
| changed a cell to X | changed the same cell to Y | **data conflict** |
| changed or deleted a row | deleted or changed the same row | **data conflict** |
| inserted key K | inserted key K with different values | **data conflict** (both added, no base) |
| inserted a row | inserted a different row; together they break `UNIQUE` | **constraint violation** (no rows reported) |
| any | a rule of yours between rows or files fails | **refused by `validate`** (no conflict for DoltLite) |

**Partial merges.** Everything up to and including `validate` is all or nothing. Only the final commit step can fail half-way (DoltLite has no cross-file transaction): then `WorkspaceOperationError.partial === true`. **Never discard in that state**: keep the sandboxes, call `mergeBack()` again (now or after a restart: it skips the files already merged). Persist a "partial" flag so a restart knows only finishing is allowed (section 14).

**Testing your partial-merge handling (tests only).** `setFaultHook(ws, hook)` calls `hook(point)` at each point of the merge engine; throw where the failure should happen. `beforeCommit:<instanceId>` makes that instance's commit fail while the others go on, which is a real partial merge when another instance committed first; `afterPrepare:<instanceId>` and `afterCommit:<instanceId>` abort the whole call like a crash. Remove it with `setFaultHook(ws, undefined)`; never use it in production code.

```ts
await ws.saveWork("before the test");              // mergeBack refuses unsaved edits
setFaultHook(ws, (point) => { if (point === "beforeCommit:orders") throw new Error("injected"); });
const e = await ws.mergeBack().catch((x) => x);   // WorkspaceOperationError, partial: true
setFaultHook(ws, undefined);
await ws.mergeBack();                              // finishes the rest
```

**Ending a workspace.** `destroy()` deletes the sandbox branches and closes the connections; it refuses with `UNMERGED_WORK` if anything is not merged. `destroy({ discard: true })` deletes them anyway (for an explicit "discard my work"). `close()` closes the connections and **keeps** every sandbox with its saved and unsaved work (for shutdowns and restarts, section 14). The same workspace object remembers what it closed: a later `destroy()` still refuses while a closed sandbox holds work, and `destroy({ discard: true })` deletes it. Never discard after a partial merge.

---

## 7. Rules between databases: validate

SQL cannot enforce a reference between two files, and a colleague can break one without any row conflict (you add an order for customer 5 in `orders.db` while they delete customer 5 in `customers.db`: each file merges cleanly). `mergeBack({ validate })` calls your function after every instance is prepared and before anything is committed, with every file locked, so it sees the data **exactly as it will be after the merge**, the colleague's changes included. Return a list of problem strings (empty = fine) or throw; any problem rolls back every instance.

```ts
type DbId = "products" | "customers" | "orders";

/** Only the rules whose databases are all attached can be checked (view.query works on attached instances only). */
function buildValidator(loaded: readonly DbId[]) {
  const has = (id: DbId) => loaded.includes(id);
  return async (view: MergeValidationView): Promise<string[]> => {
    const problems: string[] = [];
    if (has("orders") && has("customers")) {
      const customers = new Set(((await view.query("customers", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
      const orders = (await view.query("orders", "SELECT id, customer_id FROM orders ORDER BY id")) as { id: number; customer_id: string }[];
      for (const o of orders) if (!customers.has(o.customer_id)) problems.push(`order ${o.id} refers to the missing customer ${o.customer_id}`);
    }
    if (has("orders") && has("products")) {
      const products = new Set(((await view.query("products", "SELECT id FROM products")) as { id: number }[]).map((r) => r.id));
      const lines = (await view.query("orders", "SELECT order_id, line_no, product_id FROM order_lines")) as { order_id: number; line_no: number; product_id: number }[];
      for (const l of lines) if (!products.has(l.product_id)) problems.push(`order ${l.order_id} line ${l.line_no} refers to the missing product ${l.product_id}`);
    }
    return problems;
  };
}
```

- Read **only** through `view.query(instanceId, sql, params?)` (one read-only statement per call). A workspace call from inside `validate` that needs a locked file fails at once with `INVALID_ARGUMENT`.
- Keep it fast: the files stay locked while it runs.
- **A time limit: `validateTimeoutMs`.** Every file stays locked while `validate` runs, so one that never finishes blocks every writer. `mergeBack({ validate, validateTimeoutMs: 10_000 })` aborts the merge when the limit passes: every file is rolled back and unlocked, no file has changed, and the call throws `WorkspaceOperationError` with `timedOut: true` (`refusalOf(error)` is `"timeout"`, not `"rules"` or `"conflicts"`). The same call can be tried again. Whatever the late `validate` returns or throws is ignored, its `view` is closed, and its calls that need one of the locked files fail with `INVALID_ARGUMENT`. The limit is a whole number of milliseconds from 1; without it there is no limit. **What it cannot do:** it does not stop your function, which keeps running until it ends by itself (stop your own fetches and timers), and it cannot interrupt code that blocks the JavaScript thread (an endless loop, one huge query): the timer runs on that same thread, so the merge is aborted only when the thread is free again. For that, run the merge in a separate process that you can end.
- A rule needs every database it reads to be attached. With only `products.db` attached, deleting a product that an order still uses cannot be caught; prefer "deactivate" over "delete" in single-database views, and attach all involved databases when the rule matters.
- The fix after a rules refusal: `syncFromSource()` (clean, it brings the colleague's change in), re-read, fix the data (point the order at another customer, or delete it), save, merge.

---

## 8. Refusals: classify, read, explain

A refused `mergeBack` (or `syncFromSource`) throws `WorkspaceOperationError`:

| Field | Meaning |
|---|---|
| `operation` | `"mergeBack"`, `"syncFromSource"`, ... |
| `outcomes` | one `InstanceOutcome` per instance |
| `reports` | one `ConflictReport` per instance: `{ instanceId, sourceBranch, sandboxBranch, sourceDirty, dataConflicts: { table, count, rows? }[], schemaConflicts: { table, description }[], constraintViolations: { table, count, rows? }[] }` |
| `partial` | `true` when some files committed and others did not (finish with `mergeBack()`, never discard) |
| `problems` | the strings your `validate` returned |
| `timedOut` | `true` when `validate` ran past `validateTimeoutMs`: nothing changed, try again |

**Classify first with `refusalOf(error)`**: `"partial"` (finish with `mergeBack()`, never discard), `"timeout"` (`validate` ran past `validateTimeoutMs`: try again), `"rules"` (your `validate` said no), `"constraints"` (fix your rows first; they also block sync), `"schema"` (undo your schema change), `"conflicts"` (decide per row or per column), `"other"` (not a `WorkspaceOperationError`):

```ts
try {
  await ws.mergeBack({ validate });
} catch (error) {
  switch (refusalOf(error)) {
    case "partial": /* persist the flag; call mergeBack() again */ break;
    case "conflicts": /* readConflicts, show, decide, resolveConflicts (section 9) */ break;
    case "constraints": /* previewMerge({ includeRows: true }): the clashing rows; fix by editing; save; merge */ break;
    case "rules": /* (error as WorkspaceOperationError).problems; syncFromSource(); fix; save; merge */ break;
    case "schema": /* undo your schema change; save; merge */ break;
    default: throw error;
  }
}
```

**Reading conflicting rows: `readConflicts(ws, preview, direction = "merge")`.** The `reports` of a refused `mergeBack` carry **counts only**. Get the rows with `previewMerge({ includeRows: true, rowLimit: 1000 })`, which runs the same checks, changes nothing, and returns `{ clean, instances: ConflictReport[] }` with up to `rowLimit` rows per table. (It takes the same write locks for its length: call it once per refusal, never in a loop or on a timer. It also refuses with `UNSAVED_WORK` / `SOURCE_DIRTY`.) Then let the library turn the raw rows (which use DoltLite's `our_*` / `their_*` orientation, reversed between merge and sync previews) into orientation-free records. It reads each table's primary key itself, and refuses with `INVALID_ARGUMENT` if the preview does not hold every conflicting row (raise `rowLimit`):

```ts
const conflicts: RowConflict[] = await readConflicts(ws, await ws.previewMerge({ includeRows: true, rowLimit: 1000 }));
```

Each `RowConflict`:

| Field | Meaning |
|---|---|
| `conflictId` | `${instanceId}/${table}/${JSON.stringify(key)}`, for example `products/products/{"id":3}`: decisions quote it |
| `instanceId`, `table`, `key` | where the row is; `key` holds the primary-key values |
| `kind` | `both-modified`, `sandbox-deleted-source-modified`, `sandbox-modified-source-deleted`, `both-added` |
| `sandboxChange`, `sourceChange` | `added` / `modified` / `removed` |
| `base`, `sandbox`, `source` | the three versions of the row (*sandbox* = yours, *source* = main as others changed it, *base* = the common ancestor). `sandbox`/`source` is `null` when that side deleted it; `base` is `null` when both added it |
| `columns` | only the columns that differ between any two versions: `{ column, base, sandbox, source, sandboxChanged, sourceChanged, conflicting, defaultChoice }`; `defaultChoice` is the side that changed it alone, or `null` when both changed it differently (a decision is required) |
| `allowedResolutions` | `["sandbox", "source", "columns"]`, or `["sandbox", "source"]` when a side deleted the row |
| `wholeRowLoses` | `{ sandbox: [...], source: [...] }`: the columns that taking that side's whole row would undo (show it as a warning) |

Values are JSON-encoded like every library result (a big integer is a decimal string, a BLOB `{ "$base64": ... }`); integers in the safe range and text need no decoding.

**What to show a person or an LLM.** The records are already JSON: put them in one document per refusal, plus context you can add cheaply: the table's SQL (`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`), a readable row label, recent history (`ws.log({ limit: 5 })` for the sandbox; main's `dolt_log` through a standalone reader, section 16), the decision format of section 9 with an example, and the conventions in plain words.

**Constraint violations** are not data conflicts (no `RowConflict` records). `previewMerge({ includeRows: true })` lists the violating rows of the merged data in `constraintViolations[].rows`: both clashing rows, each with its columns plus `violation_type` (for example `"unique index"`) and `violation_info` (JSON naming the columns, for example `{"Columns": ["sku"], ...}`). To tell yours from theirs, compare with main's current rows, read from inside the sandbox with the read-only table function `dolt_at_<table>(branch)`:

```ts
const cv = (await ws.previewMerge({ includeRows: true })).instances.find((r) => r.constraintViolations.length > 0)!;
const rows = (cv.constraintViolations[0]!.rows ?? []) as Row[];                 // e.g. [{ violation_type: "unique index", id: 9, sku: "X", ... }, { ..., id: 10, sku: "X" }]
const theirs = new Set(((await ws.queryInstance(cv.instanceId, "SELECT id FROM dolt_at_products(?)", [cv.sourceBranch])) as { id: number }[]).map((r) => r.id));
const mine = rows.filter((r) => !theirs.has(Number(r.id)));                       // my rows that clash
```

The fix is an edit, not a decision: rename yours (a new SKU) or delete yours, save, merge again. Constraint violations also block `syncFromSource`.

**Schema conflicts** (both sides changed a table's schema differently) cannot be resolved by decisions: undo your schema change in the sandbox, save, merge, then redo it differently.

---

## 9. Resolving conflicts: two paths

The decision format (JSON, so a UI or an LLM can produce it). The package exports this type as `ConflictDecision`; do not declare it again:

```ts
export type ConflictDecision =
  | { conflictId: string; take: "sandbox" }                                         // my whole row
  | { conflictId: string; take: "source" }                                          // their whole row
  | { conflictId: string; take: "columns"; columns: Record<string, "sandbox" | "source"> };   // per column
```

Refuse decisions made on an outdated picture (you edited or synced after the conflicts were read): read the conflicts again.

### Path A: whole rows only, with the library's resolution plan

When every decision is `"sandbox"` or `"source"`, you can pass a plan to `mergeBack`:

```ts
const resolutions: Record<string, ResolutionPlan> = {};
for (const d of decisions) {
  const c = conflicts.find((x) => x.conflictId === d.conflictId)!;
  const plan = (resolutions[c.instanceId] ??= { tables: {} }) as { tables: Record<string, { rows: { pk: Record<string, unknown>; take: "sandbox" | "source" }[] }> };
  (plan.tables[c.table] ??= { rows: [] }).rows.push({ pk: c.key, take: d.take as "sandbox" | "source" });
}
await ws.mergeBack({ validate, resolutions });
```

The full plan shape per instance is `{ default?: "sandbox" | "source", tables?: { [table]: "sandbox" | "source" | { rows: [{ pk, take }] } } }`: rows not named follow their table's choice, then the instance `default`. `"sandbox"` and `"source"` always mean your sandbox and main, in merges and syncs alike.

**The whole-row pitfall.** A plan takes **whole rows**. Taking `"sandbox"` for a row writes your entire version, so a change main made to **another column of the same row** is silently reverted (example: you changed a price, the colleague changed the price differently **and** renamed the product: "take mine" keeps your price and reverts their name). `wholeRowLoses` lists exactly those columns: show them before applying, and prefer Path B.

### Path B: `resolveConflicts` (the safe default)

`resolveConflicts(ws, conflicts, decisions, { validate?, message? })` does the per-column rebase for you, for any mix of whole-row and per-column decisions:

```ts
const outcomes = await resolveConflicts(ws, conflicts, [
  { conflictId: 'products/products/{"id":3}', take: "columns", columns: { price_cents: "sandbox" } },   // my price, their name (default)
  { conflictId: 'customers/customers/{"id":"cust-0006"}', take: "sandbox" }                           // keep my delete
], { validate });
```

What it does, in order:

1. **Checks the decisions strictly** (they may come from an LLM): exactly one per conflict, no unknown or duplicate `conflictId`, a `take` from that conflict's `allowedResolutions`, only that conflict's differing columns, `"sandbox"`/`"source"` only, a choice for every column whose `defaultChoice` is `null`, no extra properties. Any problem is `LibraryError` `INVALID_ARGUMENT` and **nothing is changed**.
2. In **one transaction per database**, with every file locked: merges main into the sandbox and checks that what conflicts now is **exactly** what you decided on. If main or the sandbox moved on, it throws with `conflictsChanged: true` (`refusalOf`: `"conflicts"`) and **nothing is changed**: read the conflicts again and ask again.
3. In the same transaction, writes each decision and checks every constraint again: `"source"` leaves main's row; `"sandbox"` restores yours (or deletes it); `"columns"` starts from main's row and copies the columns chosen as `"sandbox"` (a column not named follows its `defaultChoice`, so a change main made to another column is kept).
4. Commits with the message `resolve N conflict(s): <conflictId=take; ...>` (or your `message`): the decisions are the audit trail.
5. `mergeBack({ validate })`, and returns its outcomes. If that is refused, the decisions stay saved in the sandbox and main is unchanged.

After it, drop every cached object graph or snapshot (the sync changed the sandbox, section 11). You can tell the paths apart in main's history: Path B adds the `resolve ...` commit before the final merge; Path A does not. For an answer that is neither side (a third value, a re-numbered key, merged duplicates), write it yourself: `syncFromSource({ conflicts, resolutions: { <instance>: { default: "source" } } })` (always pass `conflicts`, so that a conflict nobody saw is refused instead of settled), write the final rows, save, merge.

---

## 10. Sync from main

`syncFromSource({ resolutions?, force? })` pulls main's **committed** changes into every sandbox, all or nothing, and changes only the sandboxes. The sandboxes must be saved first (`UNSAVED_WORK`): call `saveWork` before it. It returns outcomes (`skipped` when already up to date). A dirty main does not stop a sync (only committed work is read).

- A sync that conflicts with your work is **refused** like a merge (`WorkspaceOperationError`, nothing changes) unless you pass `resolutions` (as in section 9) or `force` (your sandbox wins every conflict). A simple application can report a refused sync as "use Merge back to see and resolve the conflicts".
- Constraint violations block a sync too; fix them by editing (section 8).
- After every sync, **re-read** and rebuild any objects: old snapshots describe the state before it.
- A sync can add a commit (the merge of main into your sandbox), so `unmergedCommits` may rise by one.

---

## 11. Domain objects with the mapper

`doltlite-workspace/mapper` turns rows into your own TypeScript objects and back into a minimal change set: inserts, updates of **only the changed columns**, deletes, always keyed by primary key. It knows nothing about workspaces (rows in, statements out).

**The cycle for every edit** (`catalog` is the mapping declared below; `known` lists rows hidden from this view, `[]` when there are none, section 12):

```ts
// 1. read the rows the view needs (from the sandbox) and compose objects
const rows = { products: (await ws.queryInstance("products", "SELECT id, sku, name, category_id, price_cents, stock, active FROM products ORDER BY id")) as Row[],
  categories: (await ws.queryInstance("products", "SELECT id, name FROM categories ORDER BY id")) as Row[] };   // every source the mapping names, even if empty
const { roots, snapshot } = compose<{ product: Product[] }>(catalog, rows);
// 2. change the objects with ordinary code
roots.product.find((p) => p.id === 3)!.priceCents = 999;
roots.product.push(new Product(undefined, "SKU-0011", "Spirit Level", 1, 1199, 20, true));
// 3. diff -> order -> toSql -> one atomic batch per database
const statements = toSql(order(diff(catalog, snapshot, roots, { known }), [catalog]));   // { db, table, sql, params }[]
await runBatches(ws, statements);
await ws.saveWork("edit: ...");
// 4. RE-READ and compose again before the next edit (a snapshot never moves)
```

**Rule:** a snapshot belongs to the objects composed with it. Diffing the same objects again repeats every change (inserts then fail on their primary key), and diffing old objects after a sync reverts the colleague's changes. So: re-read and `compose` after every write and after every sync, and drop cached graphs of other views (they are stale too).

**Declarative entities** (`fields` + `target`): one row per object, written to one table.

```ts
const catalog: Mapping = defineMapping({
  entities: {
    category: {
      source: "categories", key: ["id"],                                         // the row set name passed to compose, and its key
      fields: { id: "id", name: "name" },
      create: (p) => new Category(Number(p.id), String(p.name)),
      target: { db: "products", table: "categories" },                           // db = your attachInstance id
      newKey: (_c, ctx) => ({ id: ctx.nextInt("products", "categories", "id") }),
      assignKey: (c: Category, key) => { c.id = Number(key.id); }
    },
    product: {
      source: "products", key: ["id"],
      fields: { id: "id", sku: "sku", name: "name", categoryId: field("category_id"), priceCents: field("price_cents"), stock: "stock", active: field("active", boolean01) },
      create: (p) => new Product(Number(p.id), String(p.sku), String(p.name), Number(p.categoryId), Number(p.priceCents), Number(p.stock), p.active === true),
      target: { db: "products", table: "products" },
      newKey: (_p, ctx) => ({ id: ctx.nextInt("products", "products", "id") }),   // for objects whose key is missing
      assignKey: (p: Product, key) => { p.id = Number(key.id); }
    }
  }
});
```

- `field(column, converter?)` maps a property to a column; `boolean01` maps `0/1` to `boolean`. Without a converter the column value is used as is.
- A new object has an incomplete key (`id` undefined): `newKey` returns the missing key columns, `assignKey` stores them in the object during `diff`.
- `ctx.nextInt(db, table, column)` returns one more than the largest value **among the rows the mapper knows** (read rows, `known` rows, rows handed out in this diff), not the database's next free id. For text keys use `ctx.existingKeys(db, table)` (all known keys):

```ts
newKey: (_c, ctx) => {
  let max = 0;
  for (const k of ctx.existingKeys("customers", "customers")) { const m = /^cust-(\d+)$/.exec(String(k.id)); if (m) max = Math.max(max, Number(m[1])); }
  return { id: `cust-${String(max + 1).padStart(4, "0")}` };
}
```

- An entity writes **exactly the columns its rows list**. A column never listed is never written (an existing row keeps it, a new row gets the database default).
- Removing an object from `roots` deletes its row; adding one inserts; changing a property updates only that column.

**Objects across databases: references, parents and children** (callback style). An order (in `orders.db`) holds its lines (children) and points to real `Customer` and `Product` objects (references, from the other databases, never written):

```ts
const ordersDesk: Mapping = defineMapping({
  entities: {
    // REFERENCES first: read for lookups, one shared instance per key, never written
    product:  { source: "products",  key: ["id"], reference: true, fromRow: (r) => new Product(Number(r.id), String(r.sku), String(r.name), Number(r.category_id), Number(r.price_cents), Number(r.stock), Number(r.active) === 1) },
    customer: { source: "customers", key: ["id"], reference: true, fromRow: (r) => new Customer(String(r.id), String(r.name)) },
    // a ROOT
    order: {
      source: "orders", key: ["id"],
      fromRow: (r, ctx) => new Order(Number(r.id), String(r.customer_id), ctx.ref<Customer>("customer", { id: r.customer_id }), String(r.status), String(r.placed_on)),
      toRows: (o: Order) => [{ target: { db: "orders", table: "orders" }, key: { id: o.id }, row: { id: o.id, customer_id: o.customerId, status: o.status, placed_on: o.placedOn } }],
      tables: [{ db: "orders", table: "orders" }],
      keyOf: (o: Order) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("orders", "orders", "id") }),
      assignKey: (o: Order, key) => { o.id = Number(key.id); }
    },
    // a CHILD of order, composite key; order_id is filled from the parent (left undefined in key and row)
    line: {
      source: "order_lines", key: ["order_id", "line_no"],
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r, ctx) => new OrderLine(Number(r.line_no), Number(r.product_id), ctx.ref<Product>("product", { id: r.product_id }), Number(r.qty), Number(r.unit_price_cents)),
      attach: (o: Order, l: OrderLine) => { o.lines.push(l); },
      children: (o: Order) => o.lines,
      toRows: (l: OrderLine) => [{ target: { db: "orders", table: "order_lines" }, key: { order_id: undefined, line_no: l.lineNo },
                                   row: { order_id: undefined, line_no: l.lineNo, product_id: l.productId, qty: l.qty, unit_price_cents: l.unitPriceCents } }],
      tables: [{ db: "orders", table: "order_lines" }],
      orphans: "skip"          // a line whose order was not read (hidden by a subset) stays out of the model and is never deleted
    }
  }
});
// compose(ordersDesk, { products, customers, orders, order_lines }): every named source must be present, even if empty
```

- `ctx.ref(entity, key)` returns the one object built for that key (identity map): all lines pointing at product 7 hold the same `Product`. It returns `undefined` when the row does not exist (for example after a colleague deleted the customer): keep the raw id in the object too (`customerId`, `productId`) and **write the id**, not the reference. Changing the reference means changing the id.
- Declare entities in dependency order: references, then parents, then children.
- `toRows` style needs `tables` (the tables it writes, in dependency order) and, when the key cannot be read from the first row, `keyOf`.
- Children: adding to the container inserts, removing deletes, the foreign key comes from the parent. Assign a child's own key part in your code before `diff` (for example `lineNo = max(lineNo) + 1` within its order), so the key is complete.
- `order(changeSet, [mappings])` puts inserts first (parents before children), then updates, then deletes (children first). `toSql` quotes identifiers and binds every value.
- Mapper errors are `MapperError` with a `code` (for example `MISSING_SOURCE`, `MISSING_KEY`, `DUPLICATE_ROW`, `INVALID_MAPPING`).

You can mix the mapper with plain SQL freely: the import (section 13) and Path B (section 9) write keyed SQL directly.

---

## 12. Subsets: reading part, writing safely

A view may read only part of a table (`WHERE active = 1 AND category_id = ?`), with parameters, like any query. The data you see is writable, and with the mapper the rows you did not read are safe: they are not in the model, so they can never be updated or deleted.

- **New ids must not collide with hidden rows.** `nextInt` only knows the rows you read. Read the ids in use (**ids only**, no content) and pass the hidden ones to `diff` as `known`:

```ts
const allIds = (await ws.queryInstance("orders", `SELECT "id" AS k FROM "orders"`)) as { k: unknown }[];
const visible = new Set(rowsBySource.orders.map((r) => String(r.id)));
const known: RowTarget[] = allIds.filter(({ k }) => !visible.has(String(k)))
  .map(({ k }) => ({ target: { db: "orders", table: "orders" }, key: { id: k }, row: { id: k } }));
diff(ordersDesk, snapshot, roots, { known });   // known rows are seen by nextInt / existingKeys / find, never updated or deleted
```

  Example: visible open orders 1 and 3, hidden orders 2, 4 and 5: a new order gets id 6, not 4.
- **A write can move a row out of the subset** (deactivating a product in an "active" view). After the re-read it is gone from the view; tell the user.
- With your own SQL, keep the same discipline: write by primary key, only the changed columns, never delete by a broad condition.

---

## 13. Imports: a short workspace of their own

Loading a data file (a JSON dump) into the databases is a separate unit of work, not part of a user's long session:

1. **Validate the whole file in memory first**, by allowlist: known databases, tables and columns only, types, ranges, enums, patterns, unique keys and unique values within the file, and references (against the file and against what is on main, read with a standalone reader, section 16). **Never execute SQL taken from the file.**
2. Plan against main: `append` = insert only (a key that exists on main is an error); `replace` = the file is the whole truth for the tables it contains (inserts, updates of differing columns, deletes of rows it does not mention; tables not in the file are untouched).
3. Write it in its own workspace and merge it with the same rules:

```ts
async function runImport(files: Record<DbId, string>, statements: DbStatement[], label: string): Promise<void> {
  const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  let partial = false;
  try {
    for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);   // attach all, so validate can check every rule
    await runBatches(ws, statements);          // deletes (children first), then updates, then inserts (parents first); one batch per database
    await ws.saveWork(`import ${label}`);
    await ws.mergeBack({ validate: buildValidator(Object.keys(files) as DbId[]) });
    await ws.destroy();
  } catch (error) {
    if (error instanceof WorkspaceOperationError && error.partial) {
      partial = true;
      try { await ws.mergeBack({ validate: buildValidator(Object.keys(files) as DbId[]) }); await ws.destroy(); partial = false; return; }   // finish it
      catch { await ws.close(); throw error; }                    // keep the sandboxes; never discard after a partial merge
    }
    throw error;                                                  // refused: nothing changed
  } finally {
    if (!partial) await ws.destroy({ discard: true }).catch(() => undefined);   // nothing merged (or already destroyed)
  }
}
```

Refuse an import while a user session has unsaved or unmerged work (ask them to merge or discard first). An import of an identical file in replace mode has nothing to write: skip the workspace entirely.

**Export** is the reverse: read every table of `main` with standalone readers (section 16), ordered by primary key, into the same JSON format. Export, then import (replace) into empty databases, gives back the same data.

---

## 14. Sessions that survive restarts and crashes

Sandboxes live **in the database files**, together with their saved commits **and their unsaved edits**. The library stores nothing about your workspace, so your application keeps a small record that says which sandbox belongs to the session.

**The record** (for example `data/session.json`): `{ sandboxBranchName, databases, pendingPartial, createdAt, updatedAt }`.

1. **Choose a fixed sandbox name** (`ws-` plus 8 random characters from `a-z0-9`) when a session starts, and **write the record before the first `attachInstance`** (write a temp file, then rename it over the record, so it is never half written). A crash at any later point is then resumable.
2. **Checkpoint after every edit**: run the edit's statements (one `executeBatch` per database), then `saveWork("edit: <what>")`. With `executeBatch` an edit is either fully in the sandbox or not at all, and with the checkpoint it is committed at once.
3. **Update the record** whenever `pendingPartial` changes (set it on a `partial` merge, clear it on success).
4. **Planned stop** (shutdown, deploy, restart in the same process): `saveWork` (if anything is unsaved), then **`await ws.close()`**. It closes the connections (so the files can be moved or deleted, also on Windows) and keeps every sandbox. **Never `destroy` here.** `close` is also correct after a partial merge.
5. **Start**: read the record. If it exists, resume:

```ts
const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: record.sandboxBranchName });
try {
  for (const id of record.databases) {
    try {
      await ws.attachInstance(id, fileOf(id), { resume: true });     // the sandbox a crashed or stopped run left
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== "SANDBOX_MISSING") throw error;
      await ws.attachInstance(id, fileOf(id));                        // gone in this file: attach fresh
    }
  }
} catch (error) {
  await ws.close().catch(() => undefined);   // keeps whatever was attached
  // keep the record and the sandboxes; expose the failure (code only) and let the user retry or discard explicitly
  throw error;
}
```

6. After a resume the sandboxes hold the saved commits and any unsaved edits of the stopped run (`status()` lists those in `uncommitted`; show them as "unsaved edits from before the restart"; `saveWork` or a merge commits them). A resumed record with `pendingPartial: true` allows only `mergeBack()` (finishing) until it succeeds.
7. Remove the record when the session is explicitly ended (`destroy` with or without `discard`).

Guarantees this gives: merged data is on main; unmerged work is in the sandboxes; a graceful stop and a hard kill lose nothing that was acknowledged; a failed resume never deletes anything. A power loss is different: on macOS it can undo the most recent acknowledged commits, and if afterwards every write to a file says busy, `compactDatabase(path)` repairs it (`GUIDE.md` section 12, "Durability"). Treat an unreadable or invalid record as a problem to report: rename it (do not delete it), and list its sandbox as a leftover (section 15).

---

## 15. Housekeeping and leftover sandboxes

Killed processes and forgotten workspaces leave `ws-...` branches in the files. At startup, before attaching, for each file:

```ts
const leftovers = (await listSandboxes(file)).map((s) => s.name).filter((name) => name !== record?.sandboxBranchName);
const report = await deleteSandboxes(file, leftovers);       // WITHOUT force: a sandbox with work is skipped, never deleted
// report: [{ name, status: "deleted" | "skipped" | "failed", detail? }]
```

- `listSandboxes(file, { sourceBranch?, prefix? })` returns `{ name, hash, latestCommitDate, latestCommitter, dirty, unmergedCommits }` per sandbox. A sandbox "has work" when `dirty || unmergedCommits > 0`. (The library cannot tell whether another process still uses one; decide with your own record.)
- `deleteSandboxes(file, names, { force? })` only accepts names that start with the prefix. Without `force` it skips any sandbox with work. Use `force: true` only for an explicit user action ("delete this leftover", "discard that session").
- Both refuse a file that is not a DoltLite database with `NOT_A_DOLTLITE_DATABASE`; catch it per file so one damaged file does not stop the others, and report that database as unusable (error code only).
- **Leftovers with work** (no record claims them) should be shown, not deleted: offer "adopt" (write a new record with that sandbox name and the files where it exists, then resume as in section 14) and "delete" (with `force`, after confirmation).
- `findSandbox(name, { id: path, ... })` answers, per file and in the order given, whether one sandbox exists there and with what work: `{ id, sandbox?: SandboxInfo, error?: { code, message } }`. A damaged or missing file is reported in its own `error` and does not stop the others. Use it to adopt a leftover (the files where it exists) or to check a record before resuming:

  ```ts
  const where = await findSandbox(record.sandboxBranchName, { products: fileOf("products"), customers: fileOf("customers"), orders: fileOf("orders") });
  const adoptable = where.filter((w) => w.sandbox !== undefined).map((w) => w.id);
  ```
- A sandbox that never saved anything reports the date of the main commit it was copied from as `latestCommitDate`.

### Database files and long-lived branches

Plain functions on a file path: no workspace, no raw SQL. An **ordinary branch** is any branch that is not a sandbox.

```ts
import { listDatabases, listBranches, createBranch, renameBranch, deleteBranch, compareRevisions } from "doltlite-workspace";

const { databases, problems } = await listDatabases("./data");      // [{ name, path }]; problems: [{ name, path, code, message }]
const file = databases[0]!.path;
const branches = await listBranches(file);                          // [{ name, head, latestCommitDate, dirty, isDefault }], no sandboxes

await createBranch(file, "develop", { from: "main" });              // from: an ordinary branch or a full 40-character commit hash
await createBranch(file, "feature/prices", { from: "develop" });    // use it as sourceBranch / defaultSourceBranch of a workspace
await renameBranch(file, "feature/prices", "feature/price-list");

const c = await compareRevisions(file, "develop", "feature/price-list", { includeRows: true, limit: 50 });
// { before: { revision, commit }, after: { revision, commit }, identical,
//   tables: [{ name, previousName?, change, rowsAdded, rowsRemoved, rowsModified, schemaChanged, primaryKeyChanged?, rows?, rowsUnavailable? }],
//   schema: [{ kind, name, change, before, after }] }

await deleteBranch(file, "feature/price-list");                     // UNMERGED_WORK if commits or edits would be lost; { force: true } to lose them
```

- **`listDatabases(folder)`** looks only in that folder, not in subfolders. Text files, stock SQLite files, empty files and lock files are left out. A damaged database or an unreadable file is in `problems` and hides nothing. It changes nothing.
- **`listBranches(file, { prefix? })`** works while workspaces have the file attached. A sandbox made by this version is recognized whatever its prefix; one made by an older version only by `prefix` (default `ws-`).
- **`createBranch`** starts at the *committed* tip: uncommitted edits of `from` are not copied. Names are ASCII; upper and lower case count as the same name.
- **`renameBranch`** keeps commits, data and uncommitted edits. A connection of yours that is parked on the old name can still read, but its writes fail: close it first.
- **`deleteBranch`** refuses with `UNMERGED_WORK` when the branch has uncommitted edits or commits that no other ordinary branch has. `force: true` deletes it anyway.
- **What is protected, also with `force`:** `main` and the default branch (`BRANCH_PROTECTED`), sandboxes (`SANDBOX_NOT_ALLOWED`), and a branch that live sandboxes were made from (`BRANCH_IN_USE`; a closed workspace's sandbox is live until it is deleted). A sandbox made by an older version does not record its source, so it blocks renaming and deleting every branch until you delete it or attach it once with `resume: true`.
- **How the source is recorded:** `attachInstance` writes one DoltLite tag per sandbox, `doltlite-workspace/source/<sandbox>`, and ending the sandbox removes it. Ignore these tags in `dolt_tags`, and do not delete them by hand.
- **`compareRevisions(file, before, after, { tables?, includeRows?, limit?, offset? })`** compares two branches or commits of one file directly. `added` means "only in `after`"; swapping the two swaps additions and removals. Only committed data is compared. A sandbox may be a side. Without `includeRows` you get counts only; with it, at most `limit` rows per table (default 100, page with `offset`), each with `from_<col>` (before) and `to_<col>` (after) for the columns of both sides, `null` where a side does not have the column. It differs from `ws.diff`, which shows only what a sandbox changed since it was copied. The rows of a table named `stat` or `summary` cannot be listed (`rowsUnavailable: true`); its counts are right. After a change of a table's primary key (`primaryKeyChanged: true`) rows whose key changed count as removed and added again (in a table named `stat` or `summary`, all rows do). A renamed table is reported as `renamed` only when its columns stayed the same and no other removed table has the same columns; otherwise the old name is `removed` and the new one `added`.

---

## 16. Standalone connections: reading main, simulating a colleague

`new DoltLiteInstance(path, doltliteAdapter, { branch?, committer? })` is a direct connection to one branch of one file, **without** sandbox and **without** guard. Use it for tooling: reading the real `main` independently of any sandbox (a "what is on main" screen, exports, verifying a merge), and simulating a colleague in demos and tests. Never use it for application edits (that is what a workspace is for) and never hand it to untrusted code. Always `close()` it in `finally` (on Windows an open file cannot be deleted).

```ts
async function withMain<T>(file: string, work: (db: DoltLiteInstance) => Promise<T>): Promise<T> {
  const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
  try { return await work(db); } finally { await db.close(); }
}

const products = await withMain(file, (db) => db.query("SELECT * FROM products ORDER BY id"));
const head = await withMain(file, async (db) => ((await db.query("SELECT dolt_hashof('HEAD') AS h")) as { h: string }[])[0]!.h);
const recent = await withMain(file, (db) => db.query("SELECT commit_hash, committer, date, message FROM dolt_log LIMIT 5"));
```

**Simulating a colleague** who commits directly on main while a sandbox is open (to create conflicts on purpose):

```ts
async function peerCommits(file: string, statements: { sql: string; params?: unknown[] }[], message: string): Promise<string> {
  const peer = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer: { name: "Peer", email: "peer@example.invalid" } });
  try {
    for (const s of statements) await peer.execute(s.sql, s.params ?? []);
    await peer.add();                    // stage everything
    return await peer.commit(message);   // the new head of main
  } finally {
    await peer.close();
  }
}
```

A standalone connection may be open on a file while a workspace has it attached; close it right after. `instance.executeBatch([...])` is available on it too. A head hash read before and after a refused merge proves that nothing moved.

---

## 17. Errors

Library refusals are `LibraryError` with a `code`. Multi-instance calls (`mergeBack`, `syncFromSource`, `previewMerge`, `saveWork`, `destroy`, `close`) throw `WorkspaceOperationError` (section 8). Single-instance calls rethrow the **native DoltLite error** unchanged (for example `UNIQUE constraint failed: products.sku`), with `instanceId` and `retryable` added: map those you expect to friendly messages and never show raw driver messages to end users. `LibraryError` messages never contain an absolute path (a file is named by its base name, for example `"products.db"`), so they are safe to show; the full path, when there is one, is in `error.path`, which `toJSON()` leaves out. A standalone `DoltLiteInstance` without an `id` option uses the file's base name as its id.

| `code` | Meaning and what to do |
|---|---|
| `FILE_EXISTS` | `createDatabase` refuses to overwrite: "already there". |
| `FILE_NOT_FOUND` | The file does not exist (attach never creates). |
| `NOT_A_DOLTLITE_DATABASE` | Not a DoltLite database (text, stock SQLite, empty). Raised by every call that opens a file (attach, housekeeping, standalone connections with or without a branch). Nothing is created or changed. Report that database as unusable. |
| `SANDBOX_EXISTS` / `SANDBOX_MISSING` | Attach without / with `resume` on a sandbox that does / does not exist (section 14). |
| `INVALID_SANDBOX_NAME` | The sandbox name does not start with `ws-`, or is not a valid branch name (section 4). |
| `UNSAVED_WORK` | `saveWork` before `mergeBack`, `previewMerge` or `syncFromSource`. |
| `SOURCE_DIRTY` | Someone left uncommitted changes on main; they must commit or discard them. Report it, never work around it. |
| `UNMERGED_WORK` | `destroy`/`detachInstance` would lose work: merge, or pass `discard: true` deliberately. |
| `TRANSACTION_CONTROL_NOT_ALLOWED` | No `BEGIN`/`COMMIT`: use `executeBatch`. |
| `NOT_ALLOWED_IN_WORKSPACE` | The guard refused a statement. |
| `FOLDER_NOT_FOUND` / `FILE_UNREADABLE` | `listDatabases`: the folder does not exist / the folder (or, in `problems`, one file) cannot be read. |
| `PROCESS_CRASHED` | `JobProcess` of `doltlite-workspace/isolated`: the child process ended during the job (the driver can crash natively, rarely, and no `try`/`catch` sees it). An application that must stay up runs its database work this way: `README.md`, "When the driver crashes". |
| `BRANCH_EXISTS` / `BRANCH_MISSING` | The new name is taken (upper and lower case count as the same) / the branch to rename or delete does not exist. |
| `INVALID_BRANCH_NAME` | A new branch name is not valid (ASCII only, no spaces, at most 200 characters, ...) or starts with the sandbox prefix. |
| `BRANCH_PROTECTED` | `main` and the database's default branch cannot be renamed or deleted. |
| `BRANCH_IN_USE` | Live sandboxes were made from the branch, or a sandbox does not record its source. The message names them: end them first. |
| `REVISION_MISSING` | `createBranch` or `compareRevisions` was given something that is neither a branch nor a full commit hash of the file. |
| `SANDBOX_NOT_ALLOWED` | A branch call was given a sandbox. End sandboxes with `destroy`, `detachInstance` or `deleteSandboxes`. |
| `INVALID_ARGUMENT` | A bad argument (bad parameter value or count, several statements in `queryInstance`, unknown table in a plan, a workspace call from inside `validate`, ...). |
| `UNSUPPORTED_DRIVER` | Install `@dolthub/doltlite@0.51.15`. |

After a `partial` merge, a repeated call that fails again has `partial: false` (the finished files are skipped), although the work is still unfinished: remember the first one, and do not discard. `README.md`, "Handling failures in your application", has code that handles every error.

`retryable === true` means the database was busy; the library already retried for `busyTimeoutMs` (default 5000). Retry the **whole** call, never a single statement. A conflict or a `validate` refusal is not retryable as is: fix or decide first.

---

## 18. Rules to follow and pitfalls

- **Parameters for every value; identifiers only from your allowlist, quoted** (`quoteIdentifier`).
- **`saveWork` before `mergeBack`, `previewMerge` and `syncFromSource`.** Checkpoint after every edit.
- **`executeBatch` for every multi-statement change**, one batch per database, in order.
- **Re-read and re-compose after every write and every sync.** Never diff stale objects.
- **Never discard after a partial merge**; call `mergeBack()` again. Persist the flag.
- **`close()` for shutdowns and restarts, `destroy()` only to end a session on purpose.**
- **Record the fixed sandbox name before the first attach**; resume with `resume: true`.
- **Use `readConflicts`** for conflict rows (never read `our_*` / `their_*` by hand: their meaning flips between merge and sync previews) and **`refusalOf`** to classify a refusal.
- **Prefer `resolveConflicts` (Path B)**; a whole-row plan reverts the other side's changes to other columns of that row.
- **Constraint violations and schema conflicts are fixed by editing**, not by decisions; they also block sync.
- **Rules between databases go in `validate`** and need every database they read attached.
- **Subsets: pass hidden ids as `known`** so new ids never collide.
- **`previewMerge` takes write locks** for a moment: once per refusal, never polled. If someone else holds a file for longer than `busyTimeoutMs`, it throws with `outcomes[].error.retryable === true`: catch it and repeat the call.
- **Close every standalone `DoltLiteInstance`** in `finally`.
- **Never delete a sandbox with work automatically**: housekeeping without `force`, leftovers shown to the user.
- **Treat uploaded files and LLM answers as untrusted input**: validate strictly before anything touches a database.
- **Never put real personal data in logs, commit messages or errors**; use synthetic data in tests and demos.
