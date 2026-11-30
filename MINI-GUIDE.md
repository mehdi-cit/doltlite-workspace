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

**Runtime:** Node `>=22.12.0` (Node only). ESM package, no top-level await.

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
  Workspace, createDatabase, listSandboxes, deleteSandboxes, DoltLiteInstance, doltliteAdapter,
  LibraryError, WorkspaceOperationError,
  type MergePreview, type MergeValidationView, type MergeValidator, type ResolutionPlan, type InstanceOutcome, type BatchStatement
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

- The sandbox name must start with the prefix `ws-` (`INVALID_SANDBOX_NAME` otherwise). Without `sandboxBranchName` a random one is generated (fine for short work, not resumable).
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

**Writing several statements atomically.** `executeBatch(id, [{ sql, params? }, ...])` runs several statements, **each with its own parameters**, in **one transaction**: if any fails (a constraint, a guard refusal), all are rolled back. Each entry holds exactly one statement; an empty list does nothing. Use it for every logical change that needs more than one statement (an order and its lines), so that an error or a crash never leaves half of it:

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

**`mergeBack({ validate?, resolutions?, force? })`** returns one `InstanceOutcome` per instance on success: `{ instanceId, status: "succeeded" | "skipped" | "failed", detail?, commitHash? }`. `skipped` means "already merged" (calling it twice is harmless). It:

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

**Ending a workspace.** `destroy()` deletes the sandbox branches and closes the connections; it refuses with `UNMERGED_WORK` if anything is not merged. `destroy({ discard: true })` deletes them anyway (for an explicit "discard my work"). `close()` closes the connections and **keeps** every sandbox with its saved and unsaved work (for shutdowns and restarts, section 14). Never discard after a partial merge.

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
- A rule needs every database it reads to be attached. With only `products.db` attached, deleting a product that an order still uses cannot be caught; prefer "deactivate" over "delete" in single-database views, and attach all involved databases when the rule matters.
- The fix after a rules refusal: `syncFromSource()` (clean, it brings the colleague's change in), re-read, fix the data (point the order at another customer, or delete it), save, merge.

---

## 8. Refusals: classify, read, explain

A refused `mergeBack` (or `syncFromSource`) throws `WorkspaceOperationError`:

| Field | Meaning |
|---|---|
| `operation` | `"mergeBack"`, `"syncFromSource"`, ... |
| `outcomes` | one `InstanceOutcome` per instance |
| `reports` | one `ConflictReport` per instance: `{ instanceId, sourceBranch, sandboxBranch, sourceDirty, dataConflicts: { table, count, rows? }[], schemaConflicts: { table, description }[], constraintViolations: { table, count }[] }` |
| `partial` | `true` when some files committed and others did not (finish with `mergeBack()`, never discard) |
| `problems` | the strings your `validate` returned |

Classify first (copy this helper):

```ts
type Refusal = "partial" | "conflicts" | "constraints" | "schema" | "rules" | "other";
function refusalOf(error: unknown): Refusal {
  if (!(error instanceof WorkspaceOperationError)) return "other";
  if (error.partial) return "partial";                                                   // finish with mergeBack(), never discard
  if (error.problems.length > 0) return "rules";                                         // your validate said no
  if (error.reports.some((r) => r.constraintViolations.length > 0)) return "constraints"; // fix your rows first (they also block sync)
  if (error.reports.some((r) => r.schemaConflicts.length > 0)) return "schema";          // undo your schema change
  if (error.reports.some((r) => r.dataConflicts.length > 0)) return "conflicts";         // decide per row or per column
  return "other";
}
```

**Reading conflicting rows.** The `reports` of a refused `mergeBack` carry **counts only**. Get the rows with `previewMerge({ includeRows: true, rowLimit: 1000 })`, which runs the same checks, changes nothing, and returns `{ clean, instances: ConflictReport[] }` with up to `rowLimit` rows per conflicting table in `dataConflicts[].rows`. (It takes the same write locks for its length: call it once per refusal, never in a loop or on a timer. It also refuses with `UNSAVED_WORK` / `SOURCE_DIRTY`.)

Each raw row has, per column `c`, `base_c` (common ancestor), `our_c`, `their_c`, plus `our_diff_type` and `their_diff_type` (`added` | `modified` | `removed`), and bookkeeping columns you ignore. **In a merge preview `our_*` is main and `their_*` is your sandbox** (reversed in a sync preview). A side that removed the row has `null` in all its columns; when both added it, every `base_c` is `null`. Never handle this orientation by hand: copy this helper, which turns rows into orientation-free records:

```ts
type RowChange = "added" | "modified" | "removed";
interface ColumnConflict { column: string; base: unknown; sandbox: unknown; source: unknown; conflicting: boolean }
interface RowConflict {
  instanceId: string; table: string;
  key: Record<string, unknown>;              // primary-key values
  base: Record<string, unknown> | null;      // null: the row did not exist (both added)
  sandbox: Record<string, unknown> | null;   // yours; null: you deleted it
  source: Record<string, unknown> | null;    // main's; null: deleted there
  sandboxChange: RowChange; sourceChange: RowChange;
  columns: ColumnConflict[];                 // only columns that differ between any two versions
}
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function readConflicts(preview: MergePreview, direction: "merge" | "sync", keyColumns: (instanceId: string, table: string) => readonly string[]): RowConflict[] {
  const sandboxSide = direction === "merge" ? "their" : "our";
  const sourceSide = direction === "merge" ? "our" : "their";
  const out: RowConflict[] = [];
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (t.rows ?? []) as Record<string, unknown>[];
      if (rows.length < t.count) throw new Error(`${report.instanceId}.${t.table}: ${t.count} conflicting rows but only ${rows.length} read; raise rowLimit`);
      for (const r of rows) {
        const cols = Object.keys(r).filter((k) => k.startsWith("base_")).map((k) => k.slice("base_".length));
        const version = (side: string, gone: boolean) => (gone ? null : Object.fromEntries(cols.map((c) => [c, r[`${side}_${c}`]])));
        const sandboxChange = r[`${sandboxSide}_diff_type`] as RowChange;
        const sourceChange = r[`${sourceSide}_diff_type`] as RowChange;
        const base = version("base", sandboxChange === "added" && sourceChange === "added");
        const sandbox = version(sandboxSide, sandboxChange === "removed");
        const source = version(sourceSide, sourceChange === "removed");
        const some = (sandbox ?? source ?? base) as Record<string, unknown>;
        const key = Object.fromEntries(keyColumns(report.instanceId, t.table).map((c) => [c, some[c]]));
        const columns = cols
          .map((c) => ({ column: c, base: base?.[c] ?? null, sandbox: sandbox?.[c] ?? null, source: source?.[c] ?? null }))
          .filter((x) => !(sameValue(x.base, x.sandbox) && sameValue(x.base, x.source)))
          .map((x) => ({ ...x, conflicting: sandbox !== null && source !== null && !sameValue(x.sandbox, x.base) && !sameValue(x.source, x.base) && !sameValue(x.sandbox, x.source) }));
        out.push({ instanceId: report.instanceId, table: t.table, key, base, sandbox, source, sandboxChange, sourceChange, columns });
      }
    }
  }
  return out;
}
```

`keyColumns` returns each table's primary key: keep a static map from your schema (for example `{ "orders.order_lines": ["order_id", "line_no"] }`), or read it with `SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk` before calling `readConflicts` (which is synchronous).

**What to show a person or an LLM.** Build one JSON document per refusal from the records. Everything the library returns is already JSON-safe. Useful fields per conflict, all derivable from a `RowConflict`:

- a stable `conflictId` (`${instanceId}/${table}/${JSON.stringify(key)}`) that decisions must quote;
- `kind` from the two change types: `both-modified`, `sandbox-deleted-source-modified`, `sandbox-modified-source-deleted`, `both-added`;
- per column: `sandboxChanged = !sameValue(sandbox, base)`, `sourceChanged = !sameValue(source, base)`, `conflicting`, and a `defaultChoice`: `"sandbox"` when only you changed it, `"source"` when only main changed it, `null` when both did (a decision is required);
- `allowedResolutions`: `["sandbox", "source"]` when either side deleted the row (a deleted row has no columns to mix), else `["sandbox", "source", "columns"]`;
- whole-row warnings: for "take my row", every column only main changed (it would be reverted); for "take their row", every column only you changed (it would be dropped);
- context: the table's SQL (`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`), a readable row label, recent history (`ws.log({ limit: 5 })` for the sandbox; main's `dolt_log` through a standalone reader, section 16);
- a strict decision format (below) with an example, and plain-text conventions: *sandbox* = mine, *source* = main as changed by others, *base* = the common ancestor.

**Constraint violations** carry no rows. Find the clash yourself by reading main's current rows from inside the sandbox with `dolt_at_<table>(branch)` and comparing with yours:

```ts
const theirs = (await ws.queryInstance("products", "SELECT id, sku, name FROM dolt_at_products(?)", [report.sourceBranch])) as Row[];
const mine = (await ws.queryInstance("products", "SELECT id, sku, name FROM products")) as Row[];
const clashes = mine.flatMap((m) => theirs.filter((t) => t.sku === m.sku && t.id !== m.id).map((t) => ({ sku: m.sku, mine: m, theirs: t })));
```

The fix is an edit, not a decision: rename yours (a new SKU) or delete yours, save, merge again. Constraint violations also block `syncFromSource`.

**Schema conflicts** (both sides changed a table's schema differently) cannot be resolved by decisions: undo your schema change in the sandbox, save, merge, then redo it differently.

---

## 9. Resolving conflicts: two paths

A decision format that a UI or an LLM can produce, validated strictly (treat it as untrusted input: exactly one decision per conflict, known ids only, allowed `take` values only, every column with `defaultChoice: null` present, only columns of that conflict, no extra properties):

```ts
type Decision =
  | { conflictId: string; take: "sandbox" }                                         // my whole row
  | { conflictId: string; take: "source" }                                          // their whole row
  | { conflictId: string; take: "columns"; columns: Record<string, "sandbox" | "source"> };   // per column
interface ResolveRequest { bundleId: string; decisions: Decision[] }
```

Refuse a request whose decisions were made on an outdated picture (you edited or synced after the conflicts were read): merge again to get fresh conflicts.

### Path A: whole rows only, with the library's resolution plan

When every decision is `"sandbox"` or `"source"`, pass a plan to `mergeBack`:

```ts
const resolutions: Record<string, ResolutionPlan> = {};
for (const d of decisions) {
  const c = conflictsById.get(d.conflictId)!;                      // a RowConflict
  const plan = (resolutions[c.instanceId] ??= { tables: {} }) as { tables: Record<string, { rows: { pk: Record<string, unknown>; take: "sandbox" | "source" }[] }> };
  (plan.tables[c.table] ??= { rows: [] }).rows.push({ pk: c.key, take: d.take as "sandbox" | "source" });
}
await ws.mergeBack({ validate, resolutions });
```

The full plan shape per instance is `{ default?: "sandbox" | "source", tables?: { [table]: "sandbox" | "source" | { rows: [{ pk, take }] } } }`: rows not named follow their table's choice, then the instance `default`. `"sandbox"` and `"source"` always mean your sandbox and main, in merges and syncs alike.

**The whole-row pitfall.** A plan takes **whole rows**. Taking `"sandbox"` for a row writes your entire version, so a change main made to **another column of the same row** is silently reverted (example: you changed a price, the colleague changed the price differently **and** renamed the product: "take mine" keeps your price and reverts their name). Show the whole-row warnings before applying, and prefer Path B.

### Path B: per column, by rebasing (the safe default)

When any decision is per column:

1. `syncFromSource({ resolutions: { <every instance with conflicts>: { default: "source" } } })`. The sandbox now holds main's current data, all your non-conflicting work, and **main's version** of each conflicting row.
2. Drop every cached object graph or snapshot: they describe the state before the sync (section 11).
3. For each decision compute the **final row** and write it by primary key:
   - `take: "source"`: nothing to do (the sandbox already holds main's row);
   - `take: "sandbox"`: your row, or "deleted" if `sandbox === null`;
   - `take: "columns"`: start from main's row and copy over every column whose choice (or `defaultChoice`) is `"sandbox"`.
   Then: deleted → `DELETE ... WHERE <pk>`; row absent in the sandbox (main deleted it) → `INSERT` the final row; otherwise `UPDATE` only the columns that differ from the current sandbox row. Identifiers from your allowlist (and `pragma_table_info`) via `quoteIdentifier`; values as parameters; one `executeBatch` per database.
4. `saveWork("resolve N conflict(s): <conflictId=take; ...>")`: the decisions are the audit trail.
5. `mergeBack({ validate })`: clean, unless main moved again in between; then you get a **new** refusal: show it, do not loop on the user's behalf.

```ts
async function decisionStatements(ws: Workspace, c: RowConflict, d: Decision, pk: readonly string[]): Promise<DbStatement[]> {
  if (d.take === "source") return [];
  const db = c.instanceId, table = quoteIdentifier(c.table);
  const allowed = new Set(((await ws.queryInstance(db, "SELECT name FROM pragma_table_info(?)", [c.table])) as { name: string }[]).map((r) => r.name));
  let desired: Row | null;
  if (d.take === "sandbox") desired = c.sandbox;
  else {
    desired = { ...(c.source as Row) };
    for (const col of c.columns) {
      const choice = d.columns[col.column] ?? defaultChoiceOf(col);          // "sandbox" | "source"
      if (choice === "sandbox") desired[col.column] = (c.sandbox as Row)[col.column];
    }
  }
  const where = pk.map((k) => `${quoteIdentifier(k)} = ?`).join(" AND ");
  const pkValues = pk.map((k) => c.key[k]);
  if (desired === null) return [{ db, sql: `DELETE FROM ${table} WHERE ${where}`, params: pkValues }];
  for (const col of Object.keys(desired)) if (!allowed.has(col)) throw new Error(`unexpected column ${c.table}.${col}`);
  const current = ((await ws.queryInstance(db, `SELECT * FROM ${table} WHERE ${where}`, pkValues)) as Row[])[0];
  if (current === undefined) {
    const cols = Object.keys(desired);
    return [{ db, sql: `INSERT INTO ${table} (${cols.map(quoteIdentifier).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, params: cols.map((k) => desired![k]) }];
  }
  const changed = Object.keys(desired).filter((k) => !sameValue(current[k], desired![k]));
  return changed.length === 0 ? [] : [{ db, sql: `UPDATE ${table} SET ${changed.map((k) => `${quoteIdentifier(k)} = ?`).join(", ")} WHERE ${where}`, params: [...changed.map((k) => desired![k]), ...pkValues] }];
}
// const defaultChoiceOf = (col: ColumnConflict) => (!sameValue(col.sandbox, col.base) && sameValue(col.source, col.base) ? "sandbox" : "source");
```

Values in a `RowConflict` are JSON-encoded like every library result (a big integer is a decimal string, a BLOB `{ "$base64": ... }`); decode them before writing if your schema has such columns. Integers in the safe range and text need no decoding.

You can tell the paths apart in main's history: Path B adds `Merge main into ws-...` and your `resolve ...` commit before the final merge; Path A does not.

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

**The cycle for every edit:**

```ts
// 1. read the rows the view needs (from the sandbox) and compose objects
const rows = { products: (await ws.queryInstance("products", "SELECT id, sku, name, category_id, price_cents, stock, active FROM products ORDER BY id")) as Row[] };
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

1. **Choose a fixed sandbox name** (`ws-` plus random hex) when a session starts, and **write the record before the first `attachInstance`** (write a temp file, then rename it over the record, so it is never half written). A crash at any later point is then resumable.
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

Guarantees this gives: merged data is on main; unmerged work is in the sandboxes; a graceful stop and a hard kill lose nothing that was acknowledged; a failed resume never deletes anything. Treat an unreadable or invalid record as a problem to report: rename it (do not delete it), and list its sandbox as a leftover (section 15).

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
- A sandbox that never saved anything reports the date of the main commit it was copied from as `latestCommitDate`.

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
| `NOT_A_DOLTLITE_DATABASE` | Not a DoltLite database (text, stock SQLite, empty). Nothing is created or changed. Report that database as unusable. |
| `SANDBOX_EXISTS` / `SANDBOX_MISSING` | Attach without / with `resume` on a sandbox that does / does not exist (section 14). |
| `INVALID_SANDBOX_NAME` | The sandbox name does not start with `ws-`. |
| `UNSAVED_WORK` | `saveWork` before `mergeBack`, `previewMerge` or `syncFromSource`. |
| `SOURCE_DIRTY` | Someone left uncommitted changes on main; they must commit or discard them. Report it, never work around it. |
| `UNMERGED_WORK` | `destroy`/`detachInstance` would lose work: merge, or pass `discard: true` deliberately. |
| `TRANSACTION_CONTROL_NOT_ALLOWED` | No `BEGIN`/`COMMIT`: use `executeBatch`. |
| `NOT_ALLOWED_IN_WORKSPACE` | The guard refused a statement. |
| `INVALID_ARGUMENT` | A bad argument (bad parameter value or count, several statements in `queryInstance`, unknown table in a plan, a workspace call from inside `validate`, ...). |
| `UNSUPPORTED_DRIVER` | Install `@dolthub/doltlite@0.51.15`. |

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
- **Use `readConflicts`** for conflict rows (in a merge preview `our_*` is main, `their_*` your sandbox).
- **Prefer per-column resolution (Path B)**; a whole-row plan reverts the other side's changes to other columns of that row.
- **Constraint violations and schema conflicts are fixed by editing**, not by decisions; they also block sync.
- **Rules between databases go in `validate`** and need every database they read attached.
- **Subsets: pass hidden ids as `known`** so new ids never collide.
- **`previewMerge` takes write locks**: once per refusal, never polled.
- **Close every standalone `DoltLiteInstance`** in `finally`.
- **Never delete a sandbox with work automatically**: housekeeping without `force`, leftovers shown to the user.
- **Treat uploaded files and LLM answers as untrusted input**: validate strictly before anything touches a database.
- **Never put real personal data in logs, commit messages or errors**; use synthetic data in tests and demos.
