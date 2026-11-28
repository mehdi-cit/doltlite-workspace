# doltlite-workspace: the complete guide

This is one self-contained document for people (and AI assistants) who build server-side TypeScript applications with `doltlite-workspace`. You do not need any other file to use the library well. It covers installing it, every call and error, the flows real applications need (several databases, subsets and views, imports, review before merge, conflicts, crash recovery, agents, housekeeping), and how to connect the library to **your own** domain model, with or without the optional mapper.

The code in this guide is run by the repository's test suite (`test/examples/guide.test.ts`). Where something depends on the underlying SQLite or DoltLite behavior, the text says so.

## Contents

1. [The idea in one minute](#1-the-idea-in-one-minute)
2. [Install and configure](#2-install-and-configure)
3. [Your first program](#3-your-first-program)
4. [Reference: every call](#4-reference-every-call)
5. [Reading and writing in a sandbox](#5-reading-and-writing-in-a-sandbox)
6. [Save, sync, preview, merge back](#6-save-sync-preview-merge-back)
7. [Matching the workspace to your application's life cycle](#7-matching-the-workspace-to-your-applications-life-cycle)
8. [Connecting your own domain model](#8-connecting-your-own-domain-model) (plain SQL, your own repository, the mapper, mixing and bending it)
9. [Subsets and views: reading part, writing safely](#9-subsets-and-views-reading-part-writing-safely)
10. [Several databases and rules between them](#10-several-databases-and-rules-between-them)
11. [Verifying and testing](#11-verifying-and-testing)
12. [Operating it](#12-operating-it)
13. [Hints, agents and the guard](#13-hints-agents-and-the-guard)
14. [Error reference](#14-error-reference)
15. [Pitfalls and recipes](#15-pitfalls-and-recipes)
16. [A complete application skeleton](#16-a-complete-application-skeleton)

---

## 1. The idea in one minute

[DoltLite](https://github.com/dolthub/doltlite) is SQLite with Dolt-style version control: a database is **one file** holding tables, full history and branches, and branches, commits and merges are SQL functions. `doltlite-workspace` is a thin ESM TypeScript layer on top of the `@dolthub/doltlite` driver:

- A **workspace** is one unit of work across several database files.
- Each file is attached as an **instance** with an id you choose (`"crm"`, `"orders"`).
- Attaching gives every file the same private **sandbox branch**, copied from a **source branch** (usually `main`).
- You read and write **only the sandbox**. Nothing reaches the real data until you call `mergeBack`.
- `mergeBack` merges every sandbox into its source branch **all or nothing**: if any database would conflict (or your own `validate` rule says no), none changes.
- An **execution guard** keeps SQL you run inside the sandbox from escaping it (no switching branches, no commits, no attaching other files).

```
 createDatabase (once)      attachInstance (each file)         edit              saveWork        previewMerge     mergeBack        destroy
 ┌────────────────┐         ┌──────────────────────────┐    ┌───────────┐     ┌──────────┐    ┌───────────┐    ┌───────────┐   ┌─────────┐
 │ file + schema  │  ───►   │ sandbox branch per file  │ ─► │ SQL in    │ ─►  │ commit   │ ─► │ optional: │ ─► │ all files │ ─► │ delete  │
 │ first commit   │         │ copied from main         │    │ sandbox   │     │ sandboxes│    │ review    │    │ or none   │   │ sandbox │
 └────────────────┘         └──────────────────────────┘    └───────────┘     └──────────┘    └───────────┘    └───────────┘   └─────────┘
```

The library never calls an LLM or any network service. It is plain code you call.

**What it is not:** an ORM, a query builder, a server, or a sync service. It does not model your data. How rows become your objects is your decision (section 8): hand-written SQL, your own repository classes, or the optional mapper at `doltlite-workspace/mapper`, which you can use whole, in pieces, or not at all.

---

## 2. Install and configure

```sh
npm install doltlite-workspace @dolthub/doltlite
```

- `@dolthub/doltlite` is a **peer dependency** (range `>=0.51.15 <1.0.0`). The first time a workspace connection is opened, the library runs a self-test on the installed driver. A driver it cannot guard is refused with `UNSUPPORTED_DRIVER` and a message that says what to do.
- **Node `>=22.12.0`.** Node only: Bun is not supported (the driver can crash Bun at random). Stock `better-sqlite3` and `bun:sqlite` have no version control and do not work.
- The package is **ESM-only** with no top-level `await`:
  - ESM: `import { Workspace } from "doltlite-workspace"`.
  - CommonJS on Node 22.12+: `require("doltlite-workspace")` works (Node 22 prints a harmless `ExperimentalWarning`); `await import(...)` never warns.
- Three entry points:
  - `doltlite-workspace`: the workspace, `createDatabase` and the housekeeping functions;
  - `doltlite-workspace/mapper`: the optional mapper (section 8), including `MapperError`;
  - `doltlite-workspace/hints`: optional, advisory conflict hints (section 13).

TypeScript settings that resolve the package and its subpaths:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true
  }
}
```

(`"moduleResolution": "bundler"` also works. The old `node10` mode is supported only through a `typesVersions` fallback.)

Running TypeScript: compile with `tsc`, or use a runner such as `tsx`. Node 24 also runs `.ts` files directly (`node app.ts`) when your code uses only *erasable* TypeScript (no `enum`, no constructor parameter properties, no `namespace`); on Node 22.12 add `--experimental-strip-types`.

Where databases live is up to you. The library never chooses, moves or deletes a file, and never creates a folder.

---

## 3. Your first program

A complete program: create two databases if missing, change both in sandboxes, merge back.

```ts
import { LibraryError, Workspace, WorkspaceOperationError, createDatabase } from "doltlite-workspace";

const committer = { name: "My App", email: "app@example.invalid" };

/** "Create if missing": safe to run on every start. */
async function ensure(file: string, schema: string): Promise<void> {
  try {
    await createDatabase(file, { schema, commitMessage: "schema v1", committer });
  } catch (error) {
    if (!(error instanceof LibraryError) || error.code !== "FILE_EXISTS") throw error; // FILE_EXISTS: already there, untouched
  }
}

await ensure("./data/catalog.db", "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);");
await ensure("./data/billing.db", "CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL);");

const ws = new Workspace({ defaultSourceBranch: "main", committer });
try {
  await ws.attachInstance("catalog", "./data/catalog.db");
  await ws.attachInstance("billing", "./data/billing.db");

  // values are always parameters
  await ws.executeInstance("catalog", "INSERT INTO products(name, price_cents) VALUES (?, ?)", ["Anvil", 1000]);
  await ws.executeInstance("billing", "INSERT INTO invoices(customer_id, total_cents) VALUES (?, ?)", ["cust-0001", 1000]);

  const rows = (await ws.queryInstance("catalog", "SELECT id, name FROM products ORDER BY id")) as { id: number; name: string }[];

  await ws.saveWork("first product and invoice");   // commit every sandbox
  await ws.mergeBack();                              // all databases, or none (throws WorkspaceOperationError if blocked)
  await ws.destroy();                                // delete the sandbox branches, close connections
} catch (error) {
  // A mergeBack that committed some files and failed on others must be FINISHED, not thrown away (section 6).
  if (error instanceof WorkspaceOperationError && error.partial) throw error; // keep the sandboxes; run mergeBack again
  await ws.destroy({ discard: true }).catch(() => undefined);                  // otherwise nothing was merged: drop the sandboxes
  throw error;
}
```

Remember four things: **parameters for values, `saveWork` before `mergeBack`, always end the workspace, and never discard after a partial merge.**

---

## 4. Reference: every call

### `new Workspace(options?)`

| Option | Meaning |
|---|---|
| `defaultSourceBranch` | The branch sandboxes are copied from and merge back into, unless an instance says otherwise. |
| `sandboxBranchName` | Use this exact sandbox name (must start with the prefix, else `INVALID_SANDBOX_NAME`). Default: a generated `ws-xxxxxxxx`. Needed to resume after a crash. |
| `sandboxPrefix` | Prefix of sandbox names (default `ws-`). Housekeeping and hints recognize workspace branches by it. |
| `busyTimeoutMs` | How long the library retries a busy database before giving up (default 5000). |
| `committer` | `{ name, email? }` recorded on every commit and merge commit. Set it: otherwise history says `doltlite`. |

### Workspace methods (all asynchronous unless marked)

| Call | Does | Returns |
|---|---|---|
| `attachInstance(id, path, { sourceBranch?, config?, resume? })` | Resolve the source branch, create the sandbox (or `resume` an existing one). Never creates a file. | `Promise<void>` |
| `detachInstance(id, { discard? })` / `destroy({ discard? })` | Delete sandbox branch(es), close connections. Refuses with `UNMERGED_WORK` if work would be lost, unless `discard: true`. | `Promise<void>` |
| `queryInstance(id, sql, params?)` | One read-only statement. | `Promise<unknown[]>` |
| `executeInstance(id, sql, params?)` | A write. One call is one atomic unit. | `Promise<{ changes, lastInsertRowid, rows? }>` |
| `describe()` | Sandbox name, prefix and the status of every instance. | `Promise<WorkspaceDescription>` |
| `listInstances()` | `{ id, filePath, sandboxBranch, sourceBranch }` per instance. | `Promise<InstanceInfo[]>` |
| `status()` | Per instance: `uncommitted` tables, `unmergedCommits`, `behindSource`, `sourceDirty`, `ignoredChanges`. | `Promise<InstanceStatus[]>` |
| `diff({ instanceId?, tables?, includeRows?, includeUncommitted?, limit?, offset?, format? })` | What each sandbox changed relative to its source (`format: "patch"` gives SQL patches). Not the mapper's `diff` (section 8). | `Promise<InstanceDiff[]>` |
| `log({ instanceId?, limit? })` | The sandbox's own commits. | `Promise<InstanceLog[]>` |
| `saveWork(message)` | Commit every sandbox (skips an unchanged one; safe to repeat). | `Promise<InstanceOutcome[]>` |
| `previewSync({ includeRows?, rowLimit? })` / `syncFromSource({ force?, resolutions? })` | Pull the source's committed changes into the sandboxes, all or nothing. | `Promise<MergePreview>` / `Promise<InstanceOutcome[]>` |
| `previewMerge({ includeRows?, rowLimit? })` / `mergeBack({ force?, resolutions?, validate? })` | Merge every sandbox into its source, all or nothing. | `Promise<MergePreview>` / `Promise<InstanceOutcome[]>` |
| `agentView()` *(sync)* | A narrowed object to hand to an agent or untrusted code (section 13). | `AgentWorkspace` |
| `getInstance(id)` *(sync)* | The `DoltLiteInstance` of one attached file. Its `query`/`execute` behave exactly like `queryInstance`/`executeInstance` (guarded); version-control methods on it are refused and `close()` throws `INVALID_ARGUMENT` (end it with `detachInstance`). You rarely need it. | `DoltLiteInstance` |

`MergePreview` is `{ clean: boolean, instances: ConflictReport[] }`. A `ConflictReport` has `instanceId`, `sourceBranch`, `sandboxBranch`, `sourceDirty`, `dataConflicts: { table, count, rows? }[]`, `schemaConflicts: { table, description }[]` and `constraintViolations: { table, count }[]`. An `InstanceOutcome` is `{ instanceId, status: "succeeded" | "failed" | "skipped", detail?, commitHash?, error?: { message, retryable } }`. Everything the library builds itself is plain JSON.

### Other exports of `doltlite-workspace`

- `createDatabase(path, { schema?, commitMessage?, committer? })`: creates a new database file and returns its **canonical path** (section 12).
- `listSandboxes(path, { sourceBranch?, prefix? })`, `deleteSandboxes(path, names, { sourceBranch?, prefix?, force? })`, `compactDatabase(path)`: housekeeping (section 12).
- `new DoltLiteInstance(path, adapter, { branch? })` with `doltliteAdapter`: a **standalone, unguarded** connection to one file, for your own tooling (reading a real branch, verifying). It has `query`, `execute` and `close`, plus version-control helpers.
- `LibraryError` (has `code`), `WorkspaceOperationError` (has `operation`, `outcomes`, `reports`, `partial`, `problems`), `toJsonValue(value)`, `WORKSPACE_ALLOWED_DOLT_FUNCTIONS`, `WORKSPACE_AGENT_GUIDE`.
- Types: `WorkspaceOptions`, `MergeBackOptions`, `MergeValidationView`, `MergeValidator`, `ResolutionPlan`, `MergePreview`, `ConflictReport`, `InstanceOutcome`, `AgentWorkspace`, and the others named in the tables above.

### Choosing the source branch

In strict order: `attachInstance(…, { sourceBranch })`, then `attachInstance(…, { config: { defaultSourceBranch } })`, then `new Workspace({ defaultSourceBranch })`. If none gives a name: `NO_SOURCE_BRANCH`. A branch that does not exist: `SOURCE_BRANCH_MISSING`. A sandbox starts at the source's **committed** tip; uncommitted edits on the source are not included.

---

## 5. Reading and writing in a sandbox

- **`queryInstance`** accepts exactly one statement and runs it read-only. Rows come back as plain objects.
- **`executeInstance`** with one statement and `params` runs it atomically. With several statements in one string (no parameters allowed) they run in one transaction; if one fails the whole string is rolled back.
- **There is no `BEGIN`/`COMMIT` across calls** (`TRANSACTION_CONTROL_NOT_ALLOWED`). The whole sandbox is your transaction: it is merged all or nothing, and a failed sequence is simply discarded.
- **Writes change the working set, not history.** They become history at `saveWork`.
- **Always pass values as `params`**, never build SQL from data. DDL is ordinary SQL too (`CREATE TABLE`, `CREATE VIEW`, `ALTER`): in a sandbox it is saved and merged like data.
- **Parallel calls are safe.** `Promise.all` over calls on one workspace works: calls on one database are queued, and writers to one file are serialized. Await every call before `destroy`.
- **After `mergeBack` the workspace stays usable.** The sandbox still exists; keep working and call `saveWork` and `mergeBack` again. `status()` then shows `behindSource > 0` (the merge commit is on the source only), which is harmless; `syncFromSource()` brings it in if you want a clean picture.
- **Values:** results use `number`, `string`, `null`, `Uint8Array` (BLOBs) and `bigint` only for integers outside the safe range. `lastInsertRowid` is a number, or a decimal string if out of range. Everything the library builds (outcomes, reports, status, diffs) is JSON-safe; `toJsonValue(rows)` applies the same encoding (bigint to decimal string, BLOB to `{ "$base64": "…" }`).
- **What the guard refuses** (`NOT_ALLOWED_IN_WORKSPACE`):
  - `dolt_*` functions other than the read-only allowlist `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`;
  - writes to `dolt_nonlocal_tables` and to the per-table `dolt_workspace_<table>`, `dolt_conflicts_<table>` and `dolt_constraint_violations_<table>` tables;
  - `ATTACH`, `DETACH` and `VACUUM`;
  - assigning the pragmas `query_only`, `busy_timeout`, `trusted_schema`, `writable_schema` (reading any pragma is fine).
  Reading system tables and table-valued functions (`dolt_log`, `dolt_status`, `dolt_diff`, `dolt_branches`) is allowed. `CREATE TRIGGER … BEGIN … END` is fine. `dolt_docs`, `dolt_ignore` and `dolt_tests` are writable like ordinary tables: note that a pattern added to `dolt_ignore` stops matching tables from being saved; `status()` then shows `ignoredChanges: true` and `destroy` refuses with `UNMERGED_WORK`, so such content is never lost silently.
- **Not supported:** in-memory databases (`UNSUPPORTED_DATABASE`), plain SQLite files (`NOT_A_DOLTLITE_DATABASE`), `file:` URIs, remotes and credentials (use a standalone `DoltLiteInstance`), databases using `dolt_nonlocal_tables`.

---

## 6. Save, sync, preview, merge back

The normal sequence:

1. **`saveWork(message)`**: commits every sandbox. Tables matched by the database's `dolt_ignore` are never committed.
2. *(optional)* **`previewSync()` then `syncFromSource()`**: bring other people's committed work into your sandbox first. The sandbox must be saved (`UNSAVED_WORK`).
3. *(optional)* **`previewMerge({ includeRows?, rowLimit? })`**: what `mergeBack` would do, changing nothing. Use it in review flows; automated flows can call `mergeBack` directly and catch its error, since it runs the same checks.
4. **`mergeBack({ force?, resolutions?, validate? })`**: locks every file, checks every instance, prepares each merge in an open transaction, runs your `validate` hook on the merged data, and only if every instance is clean commits them one after the other. Any conflict, schema conflict, constraint violation or validation problem rolls back all of them and throws `WorkspaceOperationError`; nothing is committed anywhere. **`mergeBack` never deletes the sandboxes.**
5. **`destroy()`** when done.

Every successful `saveWork` adds a commit to the sandbox and every `mergeBack` adds a merge commit (message `Merge <sandbox> into <source>`) to the source branch, permanently. Write meaningful `saveWork` messages: they are your audit trail (read them with `log()` before merging, or `dolt_log` later).

**Refusals throw; they are not a preview result.** `previewMerge` and `mergeBack` throw `LibraryError` with `UNSAVED_WORK` (a sandbox has uncommitted changes: call `saveWork`) or `SOURCE_DIRTY` (someone left uncommitted changes on a source branch; the merge would silently include their unfinished work, so they must commit or discard it first). Both name the instances. Previews take the same write locks as the real call for their length, so do not call them in a loop.

**Seeing conflicting rows.** `previewMerge({ includeRows: true, rowLimit: 20 })` adds up to `rowLimit` rows per conflicting table to `dataConflicts[].rows`. Each row has, per column `c`, `base_c` (the common ancestor), `our_c`, `their_c`, plus `our_diff_type` and `their_diff_type` (`added`, `modified`, `removed`). **In a merge-back preview, `our_*` is the source branch and `their_*` is your sandbox; in a sync preview it is the reverse.** You never need to translate this yourself when resolving: resolutions always say `"sandbox"` or `"source"`.

**Resolving conflicts.** Pass a plan:

```ts
await ws.mergeBack({
  resolutions: {
    catalog: {
      default: "source",                                          // any other conflicting table
      tables: {
        categories: "sandbox",                                    // a whole table
        products: { rows: [{ pk: { id: 7 }, take: "sandbox" }] }  // single rows by primary-key columns (from the preview rows)
      }
    }
  }
});
```

Rows not named follow their table's choice, then the instance `default`, then `force`. Row-level resolution writes the real table, so its triggers fire. `force: true` makes the sandbox win on conflicting tables and rows **only** (non-conflicting changes on the source are kept); it cannot fix schema conflicts, a changed primary key or constraint violations.

**Your own rules, checked at the last moment: `validate`.** `mergeBack({ validate })` calls your function after every instance is prepared and before anything is committed, while every file is still locked. It reads each database **as it will be after the merge** through `view.query(instanceId, sql, params?)` (one read-only, guarded statement per call). Return a list of problems (or throw) and every instance is rolled back:

```ts
await ws.mergeBack({
  validate: async (view) => {
    const customers = new Set(((await view.query("crm", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
    const orders = (await view.query("orders", "SELECT id, customer_id FROM orders")) as { id: number; customer_id: string }[];
    return orders.filter((o) => !customers.has(o.customer_id)).map((o) => `order ${o.id} refers to the missing customer ${o.customer_id}`);
  }
});
// refused: WorkspaceOperationError with problems = ["order 7 refers to the missing customer cust-0042", ...], nothing committed
```

This is the place for rules between databases that SQL cannot enforce (section 10). Keep it fast: the files stay locked while it runs.

**Atomicity and `partial`.** Everything up to and including `validate` is all or nothing. Only the final commit step can be partial (DoltLite has no cross-file transaction): if one file fails after others committed, `mergeBack` throws `WorkspaceOperationError` with **`partial: true`** and one outcome per instance. Then **keep the workspace and its sandboxes** and call `mergeBack()` again: it skips the files already merged and finishes the rest. Discarding at that point would delete the unmerged files' work and leave the databases half-merged. `saveWork`, `syncFromSource` and `destroy` are likewise not atomic across files and safe to run again; `partial` tells you when they stopped half-way.

**Handling errors.**

```ts
import { LibraryError, WorkspaceOperationError } from "doltlite-workspace";

try {
  await ws.mergeBack({ validate });
} catch (error) {
  if (error instanceof WorkspaceOperationError) {
    if (error.partial) { /* some files merged: call mergeBack() again (now, or after a restart with resume, 7.4) */ }
    else if (error.problems.length > 0) { /* your validate rules said no: error.problems */ }
    else { /* blocked by conflicts: error.reports (one ConflictReport per instance); resolve, sync first, or ask a person */ }
  } else if (error instanceof LibraryError) {
    // error.code: UNSAVED_WORK, SOURCE_DIRTY, ... (section 14)
  } else {
    // a native DoltLite error, rethrown unchanged with `instanceId` and `retryable` added, or an error thrown by validate
  }
}
```

**`retryable`** means the database was busy; the library already rolled back and already retried for `busyTimeoutMs`. Start the **whole call** again, never a single statement:

```ts
async function retrying<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await call(); }
    catch (error) {
      const retryable = (error as { retryable?: boolean }).retryable === true ||
        (error instanceof WorkspaceOperationError && error.outcomes.some((o) => o.error?.retryable));
      if (!retryable || i >= attempts) throw error;
    }
  }
}
```

---

## 7. Matching the workspace to your application's life cycle

The workspace is a building block. Pick the pattern that fits how your application works, or combine them.

### 7.1 One unit of work per request or job

The simplest and most common pattern. A helper owns the whole life cycle:

```ts
import { Workspace, WorkspaceOperationError, type MergeValidator } from "doltlite-workspace";

export interface Databases { [id: string]: string } // id -> file path

export async function inWorkspace<T>(files: Databases, message: string, work: (ws: Workspace) => Promise<T>, validate?: MergeValidator): Promise<T> {
  const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "My App", email: "app@example.invalid" } });
  try {
    for (const [id, file] of Object.entries(files)) await ws.attachInstance(id, file);
    const result = await work(ws);                         // your logic: reads, writes, whatever it needs
    await ws.saveWork(message);
    await ws.mergeBack(validate === undefined ? {} : { validate });   // throws if blocked or refused; nothing merged then
    await ws.destroy();
    return result;
  } catch (error) {
    if (error instanceof WorkspaceOperationError && error.partial) throw error; // keep the sandboxes: finish with mergeBack
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}
```

Use it like `await inWorkspace(files, "import prices", async (ws) => { await ws.executeInstance(...); })`. Create a workspace per task; do not keep one for the process lifetime. If a partial merge is rethrown, your caller (or a restart, 7.4) finishes it; generated sandbox names are not recoverable, so jobs that must survive that use 7.4.

### 7.2 Review before merge (human or automated approval)

Do the work, save it, **show what changed**, and only then merge or throw away:

```ts
await ws.saveWork("proposed changes");
const changes = await ws.diff({ includeRows: true, limit: 50 });   // per instance: tables and rows that changed
const preview = await ws.previewMerge({ includeRows: true });      // would it merge cleanly right now? which rows conflict?
// ...present `changes` and `preview` to a person or a rule engine...
if (approved && preview.clean) { await ws.mergeBack(); await ws.destroy(); }
else await ws.destroy({ discard: true });                          // reject: the real data never changed
```

`diff`, `status`, `log` and `describe` are read-only; build review screens, audit trails and dry-run modes on them. The source can still move between the preview and `mergeBack`; `mergeBack` re-checks everything and refuses if needed.

### 7.3 A long-lived or multi-step session

Keep one workspace across steps (a wizard, an editing session, a multi-stage import). Call `saveWork` at checkpoints (safe to repeat, it commits only what changed) so a crash loses little. Edits made between checkpoints are uncommitted in the sandbox; they survive a process crash too. Merge as often as you like (the workspace stays usable after `mergeBack`, section 5).

### 7.4 Crash-safe jobs: persist, then resume

Sandboxes live **in the database files**, so they survive a crash. The library stores nothing about your workspace. Keep a small job record in durable storage (a row in your own job table, a file) and make the job's work **safe to repeat**:

```ts
type JobState = "started" | "merged" | "done";
interface Job { id: string; sandboxBranchName: string; files: Record<string, string>; sourceBranch: string; state: JobState }

async function runJob(job: Job, work: (ws: Workspace) => Promise<void>, save: (job: Job) => Promise<void>): Promise<void> {
  if (job.state === "done") return;
  const ws = new Workspace({ defaultSourceBranch: job.sourceBranch, sandboxBranchName: job.sandboxBranchName, committer });
  for (const [id, file] of Object.entries(job.files)) {
    try {
      await ws.attachInstance(id, file);                       // a fresh sandbox...
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== "SANDBOX_EXISTS") throw error;
      await ws.attachInstance(id, file, { resume: true });     // ...or the one a crashed run left behind
    }
  }
  if (job.state === "started") {
    await work(ws);                                            // must be safe to run twice (it may have run before the crash)
    await ws.saveWork(`job ${job.id}`);
    await ws.mergeBack();                                      // skips files already merged by a previous run
    await save({ ...job, state: "merged" });
  }
  await ws.destroy();                                          // also safe to repeat
  await save({ ...job, state: "done" });
}
```

- Store the job (with its **fixed sandbox name** and source branch) **before** the first attach; a different name or source branch on resume could merge into the wrong branch.
- Make `work` idempotent: write absolute values (`UPDATE … SET qty = 5`), use `INSERT … ON CONFLICT DO UPDATE` or check-then-insert, or start from a clean sandbox (if the job is still `started`, `destroy({ discard: true })` the resumed sandbox first and re-attach fresh, so the work never runs twice on top of itself).
- `mergeBack` and `syncFromSource` are idempotent: already-merged files are reported as `skipped`.
- A missing sandbox for a job in state `merged` means it was already destroyed: just mark the job `done`.

### 7.5 Keeping up with others: sync first

If other processes or people merge into the same source while you work, call `previewSync()` then `syncFromSource()` (after `saveWork`) to bring their committed work into your sandbox, so conflicts surface early and on your terms.

### 7.6 Several writers

Each workspace uses its own connections. Inside one process a mutex per file serializes writers; across processes a waiting writer fails with a retryable error after `busyTimeoutMs`. A long `mergeBack` (including its `validate` hook) blocks other writers on those files for its whole run, so keep units of work short. Two workspaces with different sandbox names on the same files are independent; their `mergeBack`s serialize and the second one merges on top of the first one's result (and may conflict).

### 7.7 Handing a workspace to an AI agent or untrusted code

Give the agent **`ws.agentView()`**, not the `Workspace`. The view can query and write in the sandboxes, look at the situation, save, preview and sync, but it has no `mergeBack`, `destroy`, `attachInstance` or `getInstance`, and it never reveals file paths. Your code keeps the `Workspace`, reviews (7.2) and decides. Details in section 13.

### 7.8 Housekeeping: leftover sandboxes and file size

Killed processes and forgotten workspaces leave `ws-…` branches behind, and a file never shrinks by itself. Run this at startup (before attaching) or in a maintenance window:

```ts
import { compactDatabase, deleteSandboxes, listSandboxes } from "doltlite-workspace";

const live = new Set(await myJobStore.activeSandboxNames());          // your own records: sandboxes of jobs still running
for (const file of Object.values(files)) {
  const leftovers = (await listSandboxes(file)).filter((s) => !live.has(s.name));
  // each: { name, hash, latestCommitDate, latestCommitter, dirty, unmergedCommits }
  const report = await deleteSandboxes(file, leftovers.map((s) => s.name));   // skips any with unmerged or uncommitted work
  // report: [{ name, status: "deleted" | "skipped" | "failed", detail? }]; pass { force: true } to delete work you know is abandoned
  await compactDatabase(file);                                          // dolt_gc: reclaims the space; needs the file to itself
}
```

- `listSandboxes` cannot tell whether another process still uses a sandbox. Decide with your own records; deleting a live sandbox makes that workspace's next write fail. Note that `latestCommitDate` of a sandbox that never saved anything is the date of the source commit it was copied from, not the sandbox's age.
- `deleteSandboxes` only accepts names that start with the prefix, so your own branches are never touched.
- `compactDatabase` **fails while any other connection has the file open** (in this or another process): run it when nothing else is attached. It changes nothing when it fails.

---

## 8. Connecting your own domain model

You choose how rows become the objects your application works with. There are four levels; each is complete on its own, and you can mix them in one application.

| Level | You write | Good when |
|---|---|---|
| **A. Plain SQL** | SQL and row types | Simple data, scripts, services close to the schema. |
| **B. Your own repository / unit of work** | Mapping and change tracking in your style | You have strong conventions, an existing domain layer, or unusual lifecycles. |
| **C. The mapper, whole** | Mapping definitions only | Rich object models, several sources, subsets, imports, change review. |
| **D. The mapper, in pieces** | A mix: your tracking with its ordering/SQL, its reading with your writing... | You want its building blocks but your own lifecycle. |

Everything below the workspace (sandbox, save, preview, merge) is identical at every level. Only "how do my objects become statements" changes.

### 8.A Plain SQL

Read rows, type them, write with parameters (using the schema of section 3):

```ts
interface ProductRow { id: number; name: string; price_cents: number }
const products = (await ws.queryInstance("catalog", "SELECT id, name, price_cents FROM products WHERE active = 1")) as ProductRow[];
await ws.executeInstance("catalog", "UPDATE products SET price_cents = ? WHERE id = ?", [1100, 1]);
```

Each `executeInstance` call is atomic; a sequence of calls is not, which is fine because the whole sandbox is merged all or nothing.

### 8.B Your own repository or unit of work

A full custom layer, about forty lines, tracking changes your way and producing parameterized SQL. Nothing in the library requires the mapper:

```ts
import type { Workspace } from "doltlite-workspace";

type Op =
  | { kind: "insert"; db: string; table: string; row: Record<string, unknown> }
  | { kind: "update"; db: string; table: string; where: Record<string, unknown>; set: Record<string, unknown> }
  | { kind: "delete"; db: string; table: string; where: Record<string, unknown> };

const q = (name: string): string => `"${name.replace(/"/g, '""')}"`;   // quote identifiers; values are always parameters

export class UnitOfWork {
  private ops: Op[] = [];
  insert(db: string, table: string, row: Record<string, unknown>): void { this.ops.push({ kind: "insert", db, table, row }); }
  update(db: string, table: string, where: Record<string, unknown>, set: Record<string, unknown>): void { this.ops.push({ kind: "update", db, table, where, set }); }
  delete(db: string, table: string, where: Record<string, unknown>): void { this.ops.push({ kind: "delete", db, table, where }); }

  async flush(ws: Workspace): Promise<void> {
    for (const op of this.ops) {
      if (op.kind === "insert") {
        const cols = Object.keys(op.row);
        await ws.executeInstance(op.db, `INSERT INTO ${q(op.table)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => op.row[c]));
      } else if (op.kind === "update") {
        const set = Object.keys(op.set), where = Object.keys(op.where);
        await ws.executeInstance(op.db, `UPDATE ${q(op.table)} SET ${set.map((c) => `${q(c)} = ?`).join(", ")} WHERE ${where.map((c) => `${q(c)} = ?`).join(" AND ")}`, [...set.map((c) => op.set[c]), ...where.map((c) => op.where[c])]);
      } else {
        const where = Object.keys(op.where);
        await ws.executeInstance(op.db, `DELETE FROM ${q(op.table)} WHERE ${where.map((c) => `${q(c)} = ?`).join(" AND ")}`, where.map((c) => op.where[c]));
      }
    }
    this.ops = [];
  }
}
```

Your domain classes then call `uow.update(...)` from their own methods, or a repository diffs objects against copies you keep. Table and column names come from your code, never from user input (identifiers cannot be parameters; values always are). Always give updates and deletes a `where`: an `UPDATE` without one changes every row, including rows your application never read.

### 8.C The mapper, whole

`doltlite-workspace/mapper` is a generic two-way mapper between rows and arbitrary TypeScript objects. It knows nothing about DoltLite or workspaces (plain TypeScript, no dependency: rows in, data out), so it is useful on its own and you can replace any part.

```ts
import { compose, defineMapping, diff, merge, order, toSql, MapperError, ChangeSetConflictError } from "doltlite-workspace/mapper";
```

Two different things are called `diff`: **the mapper's `diff(mapping, snapshot, roots)`** compares your objects with what was read and returns a change set (nothing touches a database), while **`ws.diff()`** reports what a sandbox changed relative to its source. Import them under other names if that helps (`import { diff as diffObjects } from "doltlite-workspace/mapper"`).

**The five steps**

1. `defineMapping({ entities })` describes how a row becomes an object and an object becomes rows.
2. `compose(mapping, rowsBySource)` builds your objects and returns `{ roots, snapshot }`: the objects, plus the rows they stood for at that moment.
3. Your code edits the objects freely: methods, `Map`, `Set`, new objects, removed objects.
4. `diff(mapping, snapshot, roots)` asks the mapping for the rows the objects stand for **now**, compares them with the snapshot and returns a **`ChangeSet`** (plain data): inserts, updates carrying only the changed columns, deletes.
5. You apply the change set: `toSql(order(changeSet, [mapping]))` gives parameterized statements to run with `executeInstance` (or apply the steps yourself, see 8.D).

Change detection compares **rows**, never object internals: getters, methods, computed fields and private state cannot leak into a database unless your mapping writes them, and a column the mapping never writes is never touched.

#### A first mapping

```ts
import { boolean01, converter, defineMapping, field } from "doltlite-workspace/mapper";

class Money { private constructor(readonly cents: number) {} static cents(c: number) { return new Money(c); } }
class Product { constructor(public id: number | undefined, public name: string, public price: Money, public active: boolean) {} }

const money = converter<Money, number>((v) => Money.cents(Number(v)), (m) => m.cents);

const catalog = defineMapping({
  entities: {
    product: {
      source: "products",                 // the name of a set of rows you pass to compose
      key: ["id"],
      fields: { id: "id", name: "name", price: field("price_cents", money), active: field("active", boolean01) },
      create: (p) => new Product(p.id as number, p.name as string, p.price as Money, p.active as boolean),
      target: { db: "catalog", table: "products" },
      newKey: (_p, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),   // for new objects without a key
      assignKey: (p: Product, key) => { p.id = Number(key.id); }
    }
  }
});

const rows = (await ws.queryInstance("catalog", "SELECT id, name, price_cents, active FROM products")) as Record<string, unknown>[];
const { roots, snapshot } = compose<{ product: Product[] }>(catalog, { products: rows });

roots.product[0]!.price = Money.cents(1100);                                  // edit like any object
roots.product.push(new Product(undefined, "Rope", Money.cents(250), true));   // add

const change = diff(catalog, snapshot, roots);                                // { version: 1, tables: [...] }
for (const s of toSql(order(change, [catalog]))) await ws.executeInstance(s.db, s.sql, s.params);
```

`db` in `target` is **your own name** for a database (use the same ids you gave `attachInstance`, so `s.db` can go straight to `executeInstance`). `roots` holds the objects of every **root** entity (one with no parent, not a link, not a reference), by entity name. (Constructor parameter properties as in `Money` need compiled TypeScript; with Node's type stripping write plain fields.)

#### Mapping reference (`EntityDef`)

| Option | Meaning |
|---|---|
| `source`, `key` | The name of the row set that builds these objects, and its key columns. |
| `fromRow(row, ctx)` | **Callback style, read:** build any object from one row. `ctx.lookup(source, key)` reads a second row set by key; `ctx.ref(entity, key)` returns an already-built object of another entity (one shared instance per key). |
| `fields` + `create(props, ctx)` | **Declarative style, read:** property name to column, or `field(column, converter)`; `create` builds the object (default: the converted properties as a plain object). |
| `toRows(obj, ctx)` | **Callback style, write:** the rows an object stands for: `[{ target: { db, table }, key, row }]`. One object may write several tables. Only the columns you list are ever written. |
| `target`, `targetKey` | **Declarative style, write:** the table the `fields` go to (and its key columns if different from `key`). |
| `tables` | Tables the entity writes, in dependency order (needed for ordering when you use `toRows`; implied by `target`). |
| `keyOf(obj)` | The object's key. Default: taken from the first row `toRows` returns. |
| `newKey(obj, ctx)` / `assignKey(obj, key)` | Called when an object's key is incomplete (a new object): return the missing key columns, then store them in the object. `ctx.nextInt(db, table, column)` returns one more than the largest value **among the rows the mapper knows about** (read, given as `existing` or `known`, or already handed out), not the next free id in the database. |
| `validate(obj, ctx)` | Throw to refuse an object. Runs during `diff`. |
| `parent` + `attach` + `children` | A child entity: rows hang under a parent entity. `parent: { entity, foreignKey: { childCol: "parentKeyCol" } }`; `attach(parent, child)` puts a child into **any container**; `children(parent)` lists them. New children get their foreign key from the parent; removing a child from its parent deletes its rows. |
| `link` | A many-to-many table: `{ left, right, attach(left, right), pairs(left) }`. Adding to or removing from a `Set` (or any relation) creates or deletes the link row. |
| `reference: true` | Read for lookups, one shared instance per key, **never written**. |
| `orphans: "error" \| "skip"` | A row whose parent was not read (hidden by a subset): `error` (default) or `skip`. `skip` keeps it out of the model and out of the snapshot, so it is never deleted. |

Entities must be declared in dependency order: a parent before its children, both ends of a link before the link. Row sets used only through `ctx.lookup` are declared in `defineMapping({ sources: { name: { key: [...] } } })`.

Converters: `converter(read, write)`, `field(column, converter?)`, `nullable(c)`, `boolean01`, `isoDate`, `jsonText`, `enumOf([...])`, `exactInteger` (bigint-safe), `bytes`. A converter satisfies `read(write(x)) == x` and throws a `MapperError` (`INVALID_VALUE`) on a value it cannot represent.

#### Callback style: any TypeScript construct

```ts
customer: {
  source: "activeCustomers", key: ["id"],
  fromRow: (row, ctx) => new Customer(String(row.id), String(row.display_name), row.tier as Tier,
                                      String(ctx.lookup("customerRegions", { customer_id: row.id })?.region)),
  toRows: (c: Customer) => [
    { target: { db: "crm", table: "customers" }, key: { id: c.id }, row: { id: c.id, display_name: c.name, tier: c.tier } },
    { target: { db: "crm", table: "addresses" }, key: { customer_id: c.id, kind: "default" }, row: { customer_id: c.id, kind: "default", region: c.region } }
  ],
  tables: [{ db: "crm", table: "customers" }, { db: "crm", table: "addresses" }],
  keyOf: (c: Customer) => ({ id: c.id }),
  validate: (c: Customer) => { if (c.name.trim() === "") throw new Error("a customer needs a name"); }
}
```

Here a `Customer` class with methods and a `Map` of orders is built from two row sets and written to two tables. Nothing about `Customer` knows about the mapper.

#### Objects that never came from a database (imports)

`diff(mapping, undefined, roots, { existing })`: with no snapshot, every object without a known row is an insert. Pass the rows that already exist as `existing` and an object whose row is known becomes an update of the differing columns; inside `toRows`, `ctx.find(db, table, match)` resolves a natural key (a sku, an email) to its row. `scope: "complete"` also deletes existing rows the objects do not mention (use it only when the objects are the whole set).

```ts
const existing = rows.map((r) => ({ target: { db: "catalog", table: "products" }, key: { id: r.id }, row: r }));
const change = diff(importMapping, undefined, { priceItem: parsedItems }, { existing });
```

**Treat imports as untrusted:** parse and check the shape with an allowlist (and `validate`) before objects exist.

#### Keys that the mapper cannot see: `known`

If some rows are invisible to a graph (hidden by a subset), a new id could collide with one. `diff(…, { known: rows })` makes those rows visible to `find`, `nextInt` and `existingKeys` **without** ever updating or deleting them. Pass ids only, not hidden content. If you cannot, a collision is still caught by the primary key and the whole write is refused.

#### Change sets

```ts
{ version: 1, tables: [{ db, table, keyColumns, inserts: Row[], updates: [{ key, set }], deletes: Key[] }] }
```

Plain, JSON-friendly data you can log, test, review, store and replay: `serializeChangeSet` / `deserializeChangeSet` (bigint, bytes and dates survive `JSON.stringify`), `isEmpty`, `countChanges`, `tableOf`, `emptyChangeSet`, `rowsInserted`.

- **`merge([a, b, c])`** combines change sets (from several graphs, imports, jobs). Identical edits coalesce. Contradictions throw `ChangeSetConflictError` (two values for one column, an insert of a row another set inserts differently, an update or insert of a row another set deletes). Nothing is resolved silently.
- **`order(changeSet, [mappings], extraDependencies?)`** returns `Step[]`: all inserts (parents first), then updates, then deletes (children first). Dependencies come from the mappings (child after parent, link after both ends, tables of one entity in the order given); add your own as the third argument, for example `{ table: { db: "orders", table: "orders" }, after: { db: "crm", table: "customers" } }` for a reference between databases. A cycle throws `DEPENDENCY_CYCLE`.
- **`toSql(steps)`** is the one part that knows SQL and is optional: quoted identifiers, every value a bound parameter, an INSERT listing only the columns the row has (the rest keep their defaults), an UPDATE setting only the changed columns, always keyed by the row's primary key.
- **`rowsInserted(changeSet)`** lists the rows a change set creates, to pass to another `diff` as `existing` or `known`, so ids are not handed out twice across sources.

**Errors:** `MapperError` (from `doltlite-workspace/mapper`) with a `code`: `INVALID_MAPPING`, `MISSING_SOURCE`, `MISSING_KEY`, `ORPHAN_ROW`, `DUPLICATE_ROW`, `DANGLING_REFERENCE`, `VALIDATION_FAILED`, `INVALID_VALUE`, `DEPENDENCY_CYCLE`; `ChangeSetConflictError` for merge contradictions. Errors thrown by your own callbacks pass through unchanged. Objects reachable from two parents, or two objects with the same key, must produce identical rows, otherwise `DUPLICATE_ROW`.

### 8.D Bending the mapper to your life cycle

The pieces are independent functions over plain data, so you can take only what helps.

**Use only the reading half** (`compose`) and keep your own writing (8.A or 8.B): you get objects with identity, containers and links, and write however you like.

**Use only the writing half**: build objects any way you want (an existing domain layer, a cache, a message), then `diff(mapping, undefined, roots, { existing })`.

**Produce a change set from your own events, no snapshot and no `toRows`.** A `ChangeSet` is just data, so any tracker can feed `merge`/`order`/`toSql`. This fits event-sourced or command-style applications:

```ts
import { merge, order, toSql, type ChangeSet } from "doltlite-workspace/mapper";

function fromOrderPlaced(event: { orderId: number; customerId: string; lines: { sku: string; qty: number }[] }): ChangeSet {
  return {
    version: 1,
    tables: [
      { db: "orders", table: "orders", keyColumns: ["id"], inserts: [{ id: event.orderId, customer_id: event.customerId, status: "new" }], updates: [], deletes: [] },
      { db: "orders", table: "order_lines", keyColumns: ["order_id", "line_no"],
        inserts: event.lines.map((l, i) => ({ order_id: event.orderId, line_no: i + 1, sku: l.sku, qty: l.qty })), updates: [], deletes: [] }
    ]
  };
}

const change = merge(events.map(fromOrderPlaced));                         // contradictions throw
const steps = order(change, [], [{ table: { db: "orders", table: "order_lines" }, after: { db: "orders", table: "orders" } }]);
for (const s of toSql(steps)) await ws.executeInstance(s.db, s.sql, s.params);
```

**Apply steps your own way.** `order()` returns `Step[]` (`{ op: "insert" | "update" | "delete", db, table, row | key, set }`). Instead of `toSql` you can feed them to a batching layer, a different SQL dialect, a query builder or an audit log. Keep the order.

**Customize ordering across databases** with `order`'s third argument; the mapping only knows about its own entities.

**Customize validation in phases.** Per-object rules go in the mapping's `validate`; rules across objects or databases run on the change set plus the rows you read before any SQL runs, and again at merge time with `mergeBack({ validate })` (section 10).

**Customize keys.** Generate ids in `newKey` (counters, UUIDs you create yourself, a prefix scheme like `cust-0009`), take them from the object with `keyOf`, or let the database assign them (leave the key out of the row; read it back from `lastInsertRowid`; the mapper then cannot link children to it, so prefer app-assigned keys when children are created in the same change).

**Persist change sets** (`serializeChangeSet`) as an outbox, an audit record or a review artifact; replay them later with `deserializeChangeSet` → `order` → `toSql` → `executeInstance` inside a fresh workspace.

**Run several mappings and graphs together.** Compose independent graphs from the same databases (each with its own mapping), `diff` each, `merge` the results, and let `merge` reveal contradictions between them. A graph can hold shared rows as `reference: true` so it never writes them.

**Replace the mapper later.** Since it is optional and the boundary is plain data (rows in, change sets out), you can swap it for your own layer without touching workspace code.

---

## 9. Subsets and views: reading part, writing safely

Your application may see only **part** of a database: certain rows, certain columns, a join, a SQL `VIEW`. This is normal and fully supported, **and the data you see is writable.** You can update, insert, delete and even change a column the query filters on (the row then leaves the subset on the next read).

**Who guarantees what.** The library does **not** know which part your application reads: SQL you run in the sandbox can reach any row (an `UPDATE` without a `WHERE` changes hidden rows too). What protects data you never read is how your writes are built:

- with **the mapper**, it is guaranteed: updates carry only changed columns and are keyed by primary key, columns you do not list are never written, and rows the query did not return are not in the model, so they cannot be altered or deleted;
- with **your own SQL or repository**, it is your rule to keep: always write by primary key, write only the columns you changed, never delete by a broad condition;
- **either way, prove it** with an independent check after the merge (section 11), and with a `validate` hook for rules that must hold (section 6).

- Reading: any `SELECT` works through `queryInstance`, including joins and your own views (`CREATE VIEW` is ordinary DDL). As in SQLite, a view is not directly writable unless you define `INSTEAD OF` triggers; write to the **base tables** instead.
- Writing: every row you write must map back to a **table row**. A join works if each piece maps back to its table (a region from `addresses`, a name from `customers`). An aggregate or computed value has no row to write to: keep it out of `toRows`, or write its source columns.
- With the mapper: new rows take their database defaults for unlisted columns, and `orphans: "skip"` keeps rows whose parent is hidden out of the model.

**Designing for it**

- **Hidden rows can collide with new ones.** A new customer id could equal an id a hidden row holds. Pass the ids in use as `known` (ids only), or let the primary key refuse the write.
- **Deleting can leave hidden dependents.** Deleting a visible row leaves hidden rows that referenced it (a history table, an extra address). Choose: close/deactivate instead of delete, extend the mapping to cover the dependents, or forbid the delete in `validate`.
- **A write can move a row out of the subset.** After setting `active = 0` the row is no longer returned by a query that filters on `active = 1`. Do not expect to read it back through the same query.

---

## 10. Several databases and rules between them

A workspace attaches as many files as you like; `mergeBack` is all or nothing across them. SQL cannot enforce a foreign key **between** files, and a peer can break one without any row conflict: while you add an order for customer 42 in `orders.db`, someone deletes customer 42 in `crm.db`; each file merges cleanly, and the reference is broken. Handle it in four steps:

1. **Write in a safe order.** Insert parents before children and delete children first, across databases too. With the mapper, `order(change, mappings, extraDependencies)` does it (declare cross-database edges once). By hand, order your statements.
2. **Validate early, on the data as it will be** (the rows you read plus your change set, simulated in memory), so a bad plan never reaches the database:

```ts
// every order must belong to an existing customer, after the change
const customerIds = new Set([...existingCustomerIds, ...insertedCustomerIds].filter((id) => !deletedCustomerIds.has(id)));
const problems = ordersAfterChange.filter((o) => !customerIds.has(o.customer_id));
if (problems.length > 0) throw new Error("the plan breaks references: " + problems.map((o) => o.id).join(", "));
```

3. **Validate again at merge time with `mergeBack({ validate })`** (section 6). It sees every database as it will be after the merge, peers' changes included, with every file locked, so nothing can slip in between the check and the commit. This is the step that catches the peer case above.
4. *(optional)* `syncFromSource()` before step 2 brings peers' changes into your sandbox so the early check sees them too, and an independent check after the merge (section 11) proves the result.

---

## 11. Verifying and testing

**Verify with an independent reader.** After `mergeBack`, read the real `main` branch with plain SQL and compare it to what you expected, not to what your own layer thinks it wrote:

```ts
import { DoltLiteInstance, doltliteAdapter } from "doltlite-workspace";

const real = new DoltLiteInstance("./data/crm.db", doltliteAdapter, { branch: "main" });   // standalone: no sandbox, no guard
try {
  const rows = await real.query("SELECT id, tier FROM customers ORDER BY id");
  // ...compare with expectations...
} finally {
  await real.close();
}
```

Useful independent checks: the set of **changed tables** per database (`ws.diff()` before the merge lists them), exact rows of changed tables, `SELECT dolt_hashof_table('interactions')` before and after for tables you promise not to touch, and references across databases.

**Test with real files.** Use a temporary folder per test, `createDatabase` for fresh databases, and the same code path as production. Inject failures to prove all-or-nothing: make one statement fail (for example an insert violating `NOT NULL`) and assert that every source branch head (`SELECT dolt_hashof('HEAD')` on `main`, read with a standalone instance) is unchanged and only `main` exists afterwards. Simulate a peer by changing the source directly (a standalone connection that updates and commits on `main`) between `saveWork` and `mergeBack`, then assert the merge is refused (a conflict, or your `validate` problems) and that no database moved.

**Always close what you open** (`destroy`, `DoltLiteInstance.close`, `hints.stop()`), especially on Windows where open files cannot be deleted.

---

## 12. Operating it

**Database files**
- One database is **one `.db` file** holding tables, history and every branch, **including sandboxes**. While open, DoltLite keeps a hidden sidecar `.<name>.db-lock` next to it; leave it alone and out of version control. There is no separate `-wal` or journal file to copy.
- **Create** with `createDatabase(path, { schema?, commitMessage?, committer? })`, which returns the canonical path. It always makes the first commit (a sandbox starts at the committed tip; a never-committed file looks dirty from other branches and `mergeBack` would refuse with `SOURCE_DIRTY`), never overwrites (`FILE_EXISTS`: catch it to mean "already there"), builds under a temporary name and puts the file in place only when complete (a failing schema leaves nothing behind), and runs your schema as trusted SQL without the guard (never pass untrusted text). The folder must exist (`INVALID_ARGUMENT` otherwise).
- A file created by hand (driver or CLI) needs one commit before use: `SELECT dolt_commit('-A', '--allow-empty', '-m', 'first commit')`.
- **Existing SQLite files** are refused (`NOT_A_DOLTLITE_DATABASE`). Create a DoltLite database and copy the tables with the `doltlite` CLI (`ATTACH` the old file, then `INSERT INTO … SELECT`); the CLI ships inside the driver package (`binPath()` from `@dolthub/doltlite`).
- **Backups:** copy the single file while no process has it open, or use the CLI's `.backup`. A copy contains whatever sandboxes exist at that moment.
- **Space:** deleting a sandbox does not shrink the file. `compactDatabase(path)` runs `dolt_gc` and needs the file to itself (it fails, changing nothing, while any other connection is open). Run it after `deleteSandboxes`, at startup or in a maintenance window (7.8).
- **Leftover sandboxes:** `listSandboxes` / `deleteSandboxes` (7.8).
- **Deleting a database:** delete the file yourself when nothing has it open. `destroy`, `detachInstance` and `deleteSandboxes` delete only sandbox branches, never files or source branches.

**Schema changes** (migrations) are ordinary changes: run your DDL through a workspace (`executeInstance`), save and merge it like data. A merge that changes a primary key or conflicts on schema is refused (`schemaConflicts`).

**Concurrency and identity:** see 7.6. Set `committer` so history says who changed what. Do not rely on SQLite commit hooks to observe branch changes (ref moves fire none).

**Ignored tables:** tables matched by `dolt_ignore` are never saved or merged; `status()` reports their content as `ignoredChanges: true`, and `destroy` treats it as unmerged work unless you pass `discard: true`.

**Driver versions:** the library verifies the installed driver at run time (a dozen probe statements under `EXPLAIN`, never executed). If a newer driver changes behavior the guard depends on, `attachInstance` fails with `UNSUPPORTED_DRIVER` and tells you which version was verified (`0.51.15`).

**Platform note (Windows):** DoltLite cannot see that another connection has a branch checked out, so deleting a branch may succeed although another connection is parked on it. The library's own unmerged-work guard is unaffected.

---

## 13. Hints, agents and the guard

### Agents and untrusted code: `agentView()`

```ts
const agentApi = ws.agentView();     // hand THIS to the agent, keep `ws`
// agentApi: queryInstance, executeInstance, describe, listInstances, status, diff, log,
//           saveWork, previewMerge, previewSync, syncFromSource, sandboxBranch
```

- The view has **no** `mergeBack`, `destroy`, `detachInstance`, `attachInstance` or `getInstance`, and `describe`, `listInstances` and `status` leave out file paths. It is a frozen object holding no reference the agent could use to reach the `Workspace`.
- `syncFromSource` is included because it changes only the sandboxes.
- The **guard** (section 5) keeps the agent's SQL inside its sandbox; the view keeps it away from the calls that change real branches or end the workspace. Neither replaces file permissions: an agent that can open the files directly is outside the library's control.
- Give the agent `WORKSPACE_AGENT_GUIDE` (a static guide to the library, written for agents; it explains the view) and let it start from `describe()`. Set a distinct `committer` per agent so its commits are attributable.
- Your code stays in control: after the agent saves, review (7.2), then `mergeBack` or `destroy({ discard: true })`.

### Hints (optional)

```ts
import { enableHints } from "doltlite-workspace/hints";

const hints = enableHints(ws, { includeUncommitted: false });
hints.on("conflict-risk", (list) => { /* other workspaces (or the source) changed tables or rows you also changed */ });
const now = await hints.conflictHints();   // [{ instanceId, kind: "sandbox-overlap" | "source-moved", level: "table" | "row", table, pk?, otherBranch? }]
hints.watch({ intervalMs: 2000 });         // opt in to polling for other processes (same-process changes are instant)
hints.stop();                              // stop polling before destroy (the timer never keeps the process alive)
```

Hints are **advisory only** and never block anything: table-level hints can be false alarms (same table, different rows). `previewMerge` and `mergeBack` remain the authority.

---

## 14. Error reference

Single-instance calls rethrow the **native DoltLite error unchanged**, with `instanceId` and `retryable` added. DoltLite's messages are never rewritten. Library refusals are `LibraryError` with a `code`. Multi-instance calls throw **`WorkspaceOperationError`**:

| Field | Meaning |
|---|---|
| `operation` | `"attachInstance"`, `"saveWork"`, `"syncFromSource"`, `"previewSync"`, `"mergeBack"`, `"previewMerge"` or `"destroy"`. |
| `outcomes` | One `InstanceOutcome` per instance (`succeeded`, `failed`, `skipped`, with `detail` and `error`). |
| `reports` | For merges and syncs: one `ConflictReport` per instance. |
| `partial` | `true` when some instances completed and others failed: the files are in different states. Do not discard; run the same call again. |
| `problems` | For a `mergeBack` refused by its `validate` hook: the problems it returned. Empty otherwise. |

| `code` | Meaning and what to do |
|---|---|
| `NO_SOURCE_BRANCH` | No source branch resolved. Set `defaultSourceBranch` or `sourceBranch`. |
| `SOURCE_BRANCH_MISSING` | The source branch does not exist in that file. |
| `SANDBOX_EXISTS` | The sandbox already exists. Use `resume: true` (crash recovery, 7.4) or another name. |
| `SANDBOX_MISSING` | `resume` was requested but the sandbox does not exist. Attach without `resume`. |
| `INVALID_SANDBOX_NAME` | A custom name does not start with the prefix. |
| `UNSAVED_WORK` | A sandbox has uncommitted changes. Call `saveWork`. |
| `SOURCE_DIRTY` | A source branch has someone's uncommitted changes. They must commit or discard them. |
| `UNMERGED_WORK` | `destroy`/`detachInstance` would delete unmerged work. Merge it, or pass `discard: true`. |
| `TRANSACTION_CONTROL_NOT_ALLOWED` | `BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT` are not allowed across calls. Use one multi-statement string. |
| `NOT_ALLOWED_IN_WORKSPACE` | The guard refused a function, table, `ATTACH`/`DETACH`/`VACUUM` or pragma assignment (named in the message). |
| `FILE_NOT_FOUND` | The file does not exist (attach never creates; use `createDatabase`). |
| `FILE_EXISTS` | `createDatabase` refuses to overwrite. Treat as "already there". |
| `NOT_A_DOLTLITE_DATABASE` / `UNSUPPORTED_DATABASE` | A plain SQLite file, an in-memory or temp database, or one using `dolt_nonlocal_tables`. |
| `UNSUPPORTED_DRIVER` | The installed driver cannot be guarded. Install the verified version or update the library. |
| `INVALID_ARGUMENT` | A wrong argument (empty message, several statements for `queryInstance`, a bad resolution, a duplicate id, a `file:` URI, a missing folder, a branch name without the sandbox prefix for `deleteSandboxes`…). |

`retryable === true` (busy database): start the whole call again (section 6). A merge conflict or a `validate` refusal is not an error to retry as is: `reports` and `problems` tell you what to fix.

---

## 15. Pitfalls and recipes

| Symptom or question | Answer |
|---|---|
| `mergeBack` says `UNSAVED_WORK` | You forgot `saveWork`. |
| `mergeBack` says `SOURCE_DIRTY` right after creating a database by hand | A never-committed file looks dirty from other branches. Use `createDatabase`, or commit once. |
| My change isn't visible in the real database | Nothing is real until `mergeBack`. Check `ws.status()` and `ws.diff()`. |
| `mergeBack` failed with `partial: true` | Some files merged. Keep the workspace and call `mergeBack()` again; never `destroy({ discard: true })` here. |
| I destroyed the workspace and lost my work | `destroy` refuses with `UNMERGED_WORK` unless you pass `discard: true`; only discard when nothing was merged and you mean it. |
| `SANDBOX_EXISTS` on start | A previous run crashed and left its sandbox. Resume it (7.4), or attach with `resume: true` and `destroy({ discard: true })` to throw it away, or let housekeeping (7.8) remove it. |
| The file keeps growing | Delete leftover sandboxes and run `compactDatabase` when nothing else has the file open (7.8). |
| Can I use a transaction across several `executeInstance` calls? | No (`TRANSACTION_CONTROL_NOT_ALLOWED`). The whole sandbox is the transaction: it is merged all or nothing. |
| Can I run `dolt_commit` / `dolt_checkout` in SQL? | Not in a workspace. Use `saveWork`, `syncFromSource`, `mergeBack`. A standalone `DoltLiteInstance` allows them, unguarded. |
| Can I write through a view? | Write to the base tables (or define `INSTEAD OF` triggers, as in SQLite). Reading views is fine. |
| How do I insert rows whose ids the database assigns? | `executeInstance` returns `lastInsertRowid`. With the mapper prefer app-assigned keys (`newKey`) when children are created in the same change. |
| Two sources of change touched the same row | `merge` throws `ChangeSetConflictError` before anything is written; decide a policy (ordering, one wins, ask a person) in your code. |
| A peer changed the same row on `main` | `mergeBack` is blocked (`reports`). Resolve with `resolutions`, `syncFromSource` first, or discard. |
| A peer broke a reference between databases without conflicting | Catch it with `mergeBack({ validate })` (section 10). |
| Which side is `our_*` in conflict rows? | In a merge-back preview `our_*` is the source and `their_*` your sandbox (reversed in a sync preview). Resolutions always use `"sandbox"`/`"source"`. |
| Can I keep using a workspace after `mergeBack`? | Yes. Keep working, save and merge again (section 5). |
| Can I call methods in parallel? | Yes, they are queued per database. Await them all before `destroy`. |
| I need real personal data in tests | Don't. Use synthetic data (`cust-0001`). Keep real personal data out of logs, commit messages and error texts. |
| Is the mapper required? | No. Sections 8.A and 8.B work without it, and 8.D shows how to take only parts. |

---

## 16. A complete application skeleton

A compact template combining the pieces: create if missing, housekeeping, one workspace per task, your own domain step, review hook, rules across databases at merge time, safe error handling, independent verification. Replace the middle with plain SQL (8.A), your repository (8.B) or the mapper (8.C/8.D).

```ts
import {
  LibraryError, Workspace, WorkspaceOperationError, createDatabase, deleteSandboxes, listSandboxes,
  DoltLiteInstance, doltliteAdapter, type MergeValidationView
} from "doltlite-workspace";

const COMMITTER = { name: "My App", email: "app@example.invalid" };
const FILES = { crm: "./data/crm.db", orders: "./data/orders.db" } as const;
const SCHEMAS: Record<keyof typeof FILES, string> = {
  crm: "CREATE TABLE customers(id TEXT PRIMARY KEY, name TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'free');",
  orders: "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL);"
};

async function startup(): Promise<void> {
  for (const id of Object.keys(FILES) as (keyof typeof FILES)[]) {
    try { await createDatabase(FILES[id], { schema: SCHEMAS[id], committer: COMMITTER }); }
    catch (e) { if (!(e instanceof LibraryError) || e.code !== "FILE_EXISTS") throw e; }
    // no task runs yet: sandboxes left by a crashed process are leftovers (deletes only those without unmerged work)
    await deleteSandboxes(FILES[id], (await listSandboxes(FILES[id])).map((s) => s.name));
  }
}

/** Rules between the two databases, checked by mergeBack on the merged data with both files locked. */
async function references(view: MergeValidationView): Promise<string[]> {
  const customers = new Set(((await view.query("crm", "SELECT id FROM customers")) as { id: string }[]).map((r) => r.id));
  const orders = (await view.query("orders", "SELECT id, customer_id FROM orders")) as { id: number; customer_id: string }[];
  return orders.filter((o) => !customers.has(o.customer_id)).map((o) => `order ${o.id} refers to the missing customer ${o.customer_id}`);
}

/** One unit of work: edit in the sandbox, review, merge or discard. */
async function runTask(task: (ws: Workspace) => Promise<void>, approve: (summary: unknown) => Promise<boolean> | boolean = () => true): Promise<"merged" | "rejected"> {
  const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  try {
    for (const [id, file] of Object.entries(FILES)) await ws.attachInstance(id, file);
    await task(ws);                                              // your domain logic: SQL, repository or mapper
    await ws.saveWork("task");
    if (!(await approve({ diff: await ws.diff(), log: await ws.log() }))) { await ws.destroy({ discard: true }); return "rejected"; }
    await ws.mergeBack({ validate: references });                // all or nothing; refused on conflicts or broken references
    await ws.destroy();
    return "merged";
  } catch (error) {
    if (error instanceof WorkspaceOperationError && error.partial) throw error;   // half-merged: keep the sandboxes, finish it
    await ws.destroy({ discard: true }).catch(() => undefined);                   // nothing merged: the real data was never touched
    throw error;
  }
}

async function verify(): Promise<void> {
  const real = new DoltLiteInstance(FILES.crm, doltliteAdapter, { branch: "main" });
  try { console.log(await real.query("SELECT id, tier FROM customers ORDER BY id")); }
  finally { await real.close(); }
}

await startup();
await runTask(async (ws) => {
  await ws.executeInstance("crm", "INSERT INTO customers(id, name) VALUES (?, ?)", ["cust-0001", "Customer One"]);
  await ws.executeInstance("orders", "INSERT INTO orders(customer_id, status) VALUES (?, 'new')", ["cust-0001"]);
});
await verify();
```

Where to see more: the repository's `examples/realistic/` is a larger application using these patterns (three databases, a subset, two object graphs, an import, a safe write-back with a `validate` hook and an integrity proof).
