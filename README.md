# doltlite-workspace

Work on several local [DoltLite](https://github.com/dolthub/doltlite) database files at once, each in a private **sandbox branch**, and merge every sandbox back together: a conflict in any file means none changes.

DoltLite is SQLite with Dolt-style version control (branches, commits, merges) exposed as SQL functions. This library is a thin, ESM-only TypeScript layer on top of the `@dolthub/doltlite` driver. You import it into your own Node.js server-side application. It is a pure code API: it never calls an LLM or any other third-party service. Code you write, or an agent you control, edits the sandboxes and calls group operations across all attached databases: `saveWork`, `syncFromSource`, `mergeBack`, previews, status, diff and log.

- A **workspace** has one sandbox branch name, used on every attached file.
- An **instance** is one attached database file under an id you choose.
- The **source branch** is the branch a sandbox was copied from (usually `main`) and merges back into.
- An **execution guard** keeps code that runs caller-supplied SQL inside its sandbox, so an agent that only holds the `Workspace` cannot reach version control directly.

> **Building an application?** [`GUIDE.md`](GUIDE.md) is one self-contained guide (install, every call, life-cycle patterns, connecting your own domain model with or without the mapper, subsets, several databases, verification, operations). It ships in the package, and so does [`MINI-GUIDE.md`](MINI-GUIDE.md), the short version for a typical server application.

## How it fits in your application

Take a small sales application with three databases: `crm.db` (customers, seen only through two queries, active customers and their regions, yet fully writable through them), `catalog.db` (products) and `orders.db` (orders and their lines). One request, job or agent task is **one workspace**: it attaches the three files, works only in private sandbox branches, and publishes everything at once.

```
  your Node.js server-side app
 ┌──────────────────────────────────────────────────────────────────────────┐
 │  a request, a job or an agent task                                       │
 │        │                                                                 │
 │        ▼                                                                 │
 │  your domain code ─── plain SQL, your own repository, or the mapper      │
 │        │ queryInstance / executeInstance (sandboxes only, guarded)       │
 │        ▼                                                                 │
 │  Workspace: one unit of work ─── saveWork · previewMerge · mergeBack     │
 └────────┬──────────────────────┬──────────────────────┬───────────────────┘
          │ sandbox ws-7f3a      │ sandbox ws-7f3a      │ sandbox ws-7f3a
          ▼                      ▼                      ▼
     crm.db                 catalog.db             orders.db       one DoltLite file each
     main ◄── merge         main ◄── merge         main ◄── merge  checked together: one refusal stops all three
```

Nothing your code does reaches `main` until `mergeBack`. `mergeBack` checks every file under its locks first: a conflict, a broken constraint or a failed `validate` rule in any file means no file changes. It is not a cross-file transaction, though (DoltLite has none). The checks pass, then the files are committed one after the other. If the process dies or a file fails during that last step, some files are merged and others are not: the error has `partial: true`, and calling `mergeBack()` again finishes the rest (see [Atomicity limits](#atomicity-limits)).

**The flow of one unit of work** (the same steps whatever the size of your app):

```
 1  startup   createDatabase(...) for each file (FILE_EXISTS = already there); housekeeping
 2  attach    new Workspace({ committer })  →  attachInstance("crm" | "catalog" | "orders", path)
 3  read      queryInstance: Q1 active customers + Q2 their regions (a subset of crm), products, orders
 4  model     your objects: Customer, Order, Product (by hand, or compose() from the mapper)
 5  change    upgrade a tier, add an order with two lines, change a price, import a JSON price list
 6  write     executeInstance with parameters (or the mapper: diff → merge → order → toSql)
 7  save      saveWork("…")                    commits every sandbox; main untouched
 8  review    status() · diff() · log() · previewMerge()      nothing changes yet
 9  publish   mergeBack({ validate })          all files checked first; a refusal changes none; a re-run finishes a partial merge
10  end       destroy()                        sandboxes deleted (destroy({ discard: true }) to throw away)
```

**When someone else changed the same data meanwhile:**

```
 saveWork ──► mergeBack ──► clean? ── yes ──► main updated in every file
                               │
                               └── no: a conflict, a broken unique key or your validate rule says no
                                       nothing changed anywhere (WorkspaceOperationError says why)
                                       ├── resolutions plan: "sandbox" or "source" per table or row
                                       ├── syncFromSource, fix it in your own objects, save, merge again
                                       └── destroy({ discard: true }): the real data never saw your work
```

The library is plain code you call: no server, no ORM, no network service, no LLM. How rows become objects is your choice: hand-written SQL, your own repository classes, or the optional mapper (`doltlite-workspace/mapper`). An AI agent or other untrusted code gets `ws.agentView()`, which can work and save in the sandboxes but cannot merge.

## Caveats

Read these before you adopt the library.

- **Your application has to handle the errors.** The library reports every failure, but only your application can tell the user and offer to try again. [Handling failures in your application](#handling-failures-in-your-application) has tested code to copy.
- **The driver can end your process, rarely, without an exception.** No `try`/`catch` sees it. Any application that must stay up has to run the database work in a child process and be ready to repeat it: [When the driver crashes](#when-the-driver-crashes) shows how, with `doltlite-workspace/isolated`, and [Applications that must stay up](#applications-that-must-stay-up) is the complete pattern to copy.
- **A power loss is not a process kill.** A killed process loses nothing that was acknowledged. After a power loss, macOS can lose the most recent commits, and several files are not atomic together. What is guaranteed, and what was not tested: [GUIDE, Durability](GUIDE.md#durability).
- **A resolution plan replaces whole rows.** A `resolutions` choice decides a conflicting row as a whole. Suppose you changed a product's `price`, a colleague changed its `name` and its `price`, and you take `"sandbox"`. Your price wins, and **the colleague's new name is reverted without warning**, because DoltLite resolves a conflict row by row, not cell by cell. Changes to *different* columns that do not conflict merge cleanly without any plan. To keep both people's edits on a conflicting row, do not take `"sandbox"`. Instead, take `"source"` in `syncFromSource`, re-read the rows, apply your own change again in your objects, save and merge (GUIDE 7.9).
- **Everything rests on DoltLite.** Branches, merges, conflict detection and the file format all come from [DoltLite](https://github.com/dolthub/doltlite) (`@dolthub/doltlite`, a young project before 1.0). The library accepts exactly the version it was verified with (`0.51.15`), refuses a driver whose behaviour breaks the execution guard (see [Driver versions](#driver-versions)), and its test suite records the merge behaviour it relies on. Still, if DoltLite changes its API or merge semantics, or stops being maintained, this library is affected the same way, and it has no other backend. A newer DoltLite version needs a new release of this library.

## What's new

### 25 December 2026

New:

- **[Handling failures in your application](#handling-failures-in-your-application):** which errors to expect, tested code to catch them, and the results that report a problem without throwing.
- **[Applications that must stay up](#applications-that-must-stay-up):** a complete, tested pattern that survives crashes and restarts, does every request once, and always gives the user an answer with safe choices.
- **Results per statement:** `executeBatch` also returns `results`, one entry per statement, with the rows of `RETURNING` and `SELECT` (GUIDE 5).
- **Checking a sandbox name:** `isValidSandboxName` and `GENERATED_SANDBOX_NAME` (GUIDE 4).
- **`MINI-GUIDE.md` is part of the package.**

Fixed:

- `executeInstance` returned a slightly wrong `lastInsertRowid` for ids beyond 2^53.
- The install command names the exact driver version. Without it, npm chose a newer one, which does not match the library's peer dependency.

Now documented:

- **What survives a crash and a power loss**, also on macOS ([GUIDE, Durability](GUIDE.md#durability)).
- **How long a preview blocks other writers**, and how to catch a busy one (GUIDE 6).
- **Measured times, sizes and limits:** [docs/LIMITS.md](docs/LIMITS.md); measure your own machine with `npm run bench` in the repository. Delete leftover sandboxes early: 1,000 of them made a tiny file grow to 180 MB.
- **How to move to a newer driver:** [docs/DRIVER-UPGRADE.md](docs/DRIVER-UPGRADE.md).

Removed: the last Bun scripts and tests. Bun was already unsupported.

Nothing in this list needs a change in an existing application.

### Earlier in December 2026

New:

- **Surviving a driver crash:** `JobProcess` in `doltlite-workspace/isolated` runs database work in a child process, reports a crash as `PROCESS_CRASHED` and can repeat the job. See [When the driver crashes](#when-the-driver-crashes).
- **Database files and ordinary branches:** `listDatabases`, `listBranches`, `createBranch`, `renameBranch`, `deleteBranch` (see [API at a glance](#api-at-a-glance), GUIDE 7.10).
- **Comparing two branches or commits:** `compareRevisions` (GUIDE 7.10).
- **A time limit for your own rules:** `mergeBack({ validate, validateTimeoutMs })`.

Changed behaviour, to check when you update an existing application:

- **`@dolthub/doltlite` must be exactly `0.51.15`** (before: any version from 0.51.15 up to 1.0). See [Driver versions](#driver-versions).
- **Unknown option names are refused** with `INVALID_ARGUMENT`. Before, a misspelled option such as `validat` was ignored, and the check it stood for was skipped.
- **`resolveConflicts` refuses outdated decisions.** If the conflicts changed since `readConflicts`, it throws `WorkspaceOperationError` with `conflictsChanged: true` and changes nothing: read the conflicts again and decide again (GUIDE 7.9). A resolution is applied completely or not at all, and never commits a constraint violation.
- **Tables named `stat` or `summary` have no row details.** `diff` and `compareRevisions` say `rowsUnavailable: true` for them, because reading those rows crashes the driver. The counts are right. Prefer another table name.
- **The guard refuses more:** triggers that call DoltLite functions, and SQL that is known to crash the driver.
- **Attaching a sandbox adds a tag** named `doltlite-workspace/source/<sandbox>` to the file, visible in `dolt_tags`, which records the sandbox's source branch. It is removed with the sandbox. A sandbox made by an older version has no such tag, and blocks renaming and deleting branches in its file until you resume it once or delete it.

The tests behind these changes, and what they do not prove: `test-drive/REPORT.md` in the repository.

## Install

```sh
npm install doltlite-workspace @dolthub/doltlite@0.51.15
```

`@dolthub/doltlite` is a peer dependency (exactly `0.51.15`, the version the library was verified with, see [Driver versions](#driver-versions)). Requirements: Node `>=22.12.0` (the test suite and the smoke test pass on 22.12.0 and on 24). Bun is not supported, because the driver can crash it (see the note below). Stock `better-sqlite3` and `bun:sqlite` have no `dolt_*` functions and are not supported. A DoltLite database is one file: create it with `createDatabase` (see [Managing database files](#managing-database-files)) or with the driver or the `doltlite` CLI.

> **Bun is not supported.** `@dolthub/doltlite` 0.51.15 can crash Bun at random (a segmentation fault inside `doltlite.node`). It is reproducible with the driver alone; the same tests did not crash Node. Details: [docs/BUN_CRASH.md](docs/BUN_CRASH.md).
>
> **Node can crash too, but rarely** (seen on Windows, about once in several thousand request cycles). Applications must expect it: see [When the driver crashes](#when-the-driver-crashes).

## Quick start

```ts
import { Workspace, WorkspaceOperationError } from "doltlite-workspace";

const ws = new Workspace({ committer: { name: "Order Importer", email: "importer@example.invalid" } });

// Attach two existing DoltLite files. Each gets the same private sandbox branch, copied from "main".
await ws.attachInstance("catalog", "./data/catalog.db", { sourceBranch: "main" });
await ws.attachInstance("billing", "./data/billing.db", { sourceBranch: "main" });

// Edit. One executeInstance call is one atomic unit. Use ? placeholders and pass values as params.
await ws.executeInstance("catalog", "UPDATE products SET price_cents = price_cents + 100 WHERE id = ?", [7]);
await ws.executeInstance("billing", "INSERT INTO invoices (customer_id, total_cents, status) VALUES (?, ?, 'draft')", ["cust-0001", 4200]);

console.log(await ws.status());                 // what changed, per instance
await ws.saveWork("price change and invoice");  // commit every sandbox

try {
  const preview = await ws.previewMerge();      // nothing is changed
  if (!preview.clean) throw new Error("conflicts: see preview.instances");
  await ws.mergeBack();                         // a refusal in any instance changes none
  await ws.destroy();                           // delete the sandbox branches
} catch (error) {
  // after a partial merge (some files merged, one failed) keep the sandboxes and call mergeBack() again
  if (error instanceof WorkspaceOperationError && error.partial) throw error;
  await ws.destroy({ discard: true });          // otherwise nothing reached main: drop the sandboxes
  throw error;
}
```

Everything the library builds itself (outcomes, reports, status, diffs, logs) is plain JSON. Rows returned by `queryInstance` and `executeInstance` keep native JavaScript values (see [Values](#values-and-json)).

## API at a glance

| Method | What it does |
|---|---|
| `createDatabase(path, { schema?, commitMessage?, committer? })` | Create a new DoltLite database file with your schema committed. Never overwrites. A plain function, not a Workspace method. |
| `attachInstance(id, path, options?)` | Attach a file: resolve the source branch, create (or `resume`) the sandbox. Each file once per workspace (`INVALID_ARGUMENT` otherwise); an empty file is `NOT_A_DOLTLITE_DATABASE`. |
| `detachInstance(id, { discard? })`, `destroy({ discard? })` | Delete sandbox branches and close connections. Refuse with `UNMERGED_WORK` unless `discard: true`. |
| `executeBatch(id, [{ sql, params? }, …])` | Several parameterized statements as one atomic unit (one transaction); any failure rolls back all of them. Returns `{ changes, lastInsertRowid, results }`, with the rows of `RETURNING` per statement. |
| `close()`, `detachInstance(id, { keep: true })` | Close connections and **keep** the sandbox branches and their uncommitted changes (a planned stop; resume later with the same `sandboxBranchName` and `resume: true`). Nothing is checked or deleted. A later `destroy()` on the same workspace still handles the closed sandboxes. |
| `getInstance(id)` | The `DoltLiteInstance` of one attached file. |
| `queryInstance(id, sql, params?)` | Read-only, exactly one statement. |
| `executeInstance(id, sql, params?)` | Write; one call is one atomic unit. Returns `{ changes, lastInsertRowid, rows? }`. Parameters: see [Values and JSON](#values-and-json). |
| `describe()`, `listInstances()`, `status()` | Live facts (each instance has `instanceId`, the same value as `id`): branches, uncommitted changes, unmerged commits, behind-source count, dirty source, and `sourceMissing` when someone deleted the source branch. |
| `diff(options?)`, `log(options?)` | What each sandbox changed relative to its source (rows or patch statements: at most `limit` per table, default 100; page with `offset`); the sandbox's own commits (`commits` is `LogCommit[]`: `commit_hash`, `committer`, `email`, `date`, `message`). |
| `saveWork(message)` | Commit every sandbox (best effort, safe to repeat). |
| `previewSync()` / `syncFromSource(options?)` | Pull the source's committed changes into the sandboxes; a conflict in any instance changes none. |
| `previewMerge()` / `mergeBack(options?)` | Merge every sandbox into its source branch (the preview changes nothing, but locks the files for a moment, GUIDE 6); a refusal in any instance changes none, and a re-run finishes a `partial` one. `mergeBack({ validate, validateTimeoutMs? })` runs your own rules on the merged data (with an optional time limit), with every file locked, before anything is committed. |
| `agentView()` | A narrowed object to hand to an agent: work, save, preview and sync in the sandboxes; no `mergeBack`, `destroy`, attach, or file paths, and no `force` or `resolutions` on its `syncFromSource` (the agent cannot decide conflicts). |
| `listSandboxes(path)`, `deleteSandboxes(path, names)`, `compactDatabase(path)` | Housekeeping: find and delete leftover sandboxes (only names that start with the prefix, so pass a prefix none of your own branches uses; work is kept unless `force`), and reclaim space (`dolt_gc`, needs the file to itself). Plain functions. |
| `findSandbox(name, { id: path })` | Where one sandbox exists across several files, and with what work; a damaged file is reported per file. |
| `listDatabases(folder)` | The DoltLite database files of a folder (no subfolders), with damaged or unreadable files listed apart in `problems`. |
| `listBranches(path)`, `createBranch(path, name, { from })`, `renameBranch(path, name, newName)`, `deleteBranch(path, name, { force? })` | Ordinary branches (`main`, `develop`, ...), never sandboxes. `main` is protected, a branch with live sandboxes cannot be renamed or deleted, and deleting a branch whose work exists nowhere else needs `force`. |
| `compareRevisions(path, before, after, { tables?, includeRows?, limit?, offset? })` | What differs between two branches or commits of one file: rows added, removed and modified per table, and the schema differences. |
| `readConflicts(ws, preview)`, `refusalOf(error)` | Orientation-free conflict records (three versions, per-column defaults, what a whole-row choice would undo) and the kind of a refused merge. |
| `resolveConflicts(ws, conflicts, decisions)` | Per-column (or whole-row) resolution by rebasing, then merge; JSON decisions checked strictly, so they may come from a UI or an LLM. |
| `isValidSandboxName(name, prefix?)`, `GENERATED_SANDBOX_NAME` | Whether a workspace accepts a sandbox name (DoltLite can still refuse a non-ASCII one or one with `//` at attach), and the pattern of names generated with the default prefix. |
| `setFaultHook(ws, hook)` | Tests only: make a merge fail at a precise point (a real partial merge, a crash after prepare or commit). |
| `new DoltLiteInstance(path, adapter, options?)` | Standalone, unguarded use of one file for the host's own tooling. |

Calls that act on every instance (`saveWork`, `mergeBack`, `syncFromSource`) return one outcome per instance, so an empty workspace (after `destroy`) returns `[]`: check `outcomes.length` if that matters to you.

`WORKSPACE_AGENT_GUIDE` (a string) and `describe()` are what you hand to an agent. `toJsonValue(value)` applies the library's JSON encoding to rows. `WORKSPACE_ALLOWED_DOLT_FUNCTIONS` is the guard's allowlist.

## Managing database files

**Where they live.** Wherever you decide: you pass the path of each file, and the library never chooses, moves or deletes a file. The folder must already exist. (The library's own tests and examples use throwaway files in your OS temp folder and delete them.)

**What a database is.** One `.db` file holds everything: the tables, the whole history and every branch, **including the sandbox branches**. DoltLite keeps a small hidden sidecar next to it, `.<name>.db-lock` (its write lock); it stays after the process ends, also after a crash, and does not block reopening. Leave it alone and keep it out of version control; there is no write-ahead log. So one database means one file to copy, back up or delete.

**Creating a database.** `createDatabase` is the one place the library creates a file:

```ts
import { createDatabase, Workspace } from "doltlite-workspace";

const file = await createDatabase("./data/notes.db", {
  schema: "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL);", // optional, several statements allowed
  commitMessage: "notes schema v1",                                           // optional
  committer: { name: "My App", email: "app@example.invalid" }                 // optional
});

const ws = new Workspace({ defaultSourceBranch: "main" });
await ws.attachInstance("notes", file); // createDatabase returns the canonical path
```

- **It commits.** A sandbox starts at the source branch's *committed* tip, so tables that are not committed are not in it. `createDatabase` always makes the first commit, with or without a schema. If you create a file by hand (with the driver or the CLI), run `SELECT dolt_commit('-A', '--allow-empty', '-m', 'first commit')` once, otherwise the file looks dirty to a workspace and `mergeBack` refuses with `SOURCE_DIRTY`.
- **It never overwrites.** An existing file (of any kind) is `FILE_EXISTS` and stays untouched, so calling it on every start of your app is safe: catch `FILE_EXISTS` to mean "already there" (see `examples/ts/05-create-database.ts`).
- **It leaves nothing half-built.** The database is built under a temporary name and put in place only when complete. A schema that fails gives you DoltLite's own error, and no file, temporary file or lock file remains. Two creators racing for one path: exactly one wins, the other gets `FILE_EXISTS`.
- **The schema is your own trusted SQL**, run without the workspace guard, which protects code that works *inside* a workspace. Do not pass untrusted text as the schema.
- A missing folder is `INVALID_ARGUMENT`, `file:` URIs are refused, `:memory:` is `UNSUPPORTED_DATABASE`.

**Existing SQLite files.** A plain SQLite file has no version control and is refused (`NOT_A_DOLTLITE_DATABASE`). To bring its data over, create a DoltLite database and copy the tables with the `doltlite` CLI (`ATTACH` the old file, then `INSERT INTO ... SELECT`; see the DoltLite page "Using existing SQLite databases"). The CLI ships inside the driver package; `binPath()` from `@dolthub/doltlite` returns its location.

**Copies and backups.** Use the CLI's `.backup` command, which works within one format, or copy the single file while no process has it open. A copy contains any sandboxes that exist at that moment. Deleting a sandbox does not shrink the file: space comes back with `compactDatabase(path)` (`dolt_gc`), which needs the file to itself, so run it at startup or in a maintenance window.

**Deleting.** Delete the file yourself when no process has it open. `destroy` and `detachInstance` only delete sandbox *branches*, never files and never source branches.

## Branches and naming

- **Source branch** is resolved in strict order: `attachInstance(…, { sourceBranch })`, then `{ config: { defaultSourceBranch } }`, then `new Workspace({ defaultSourceBranch })`. If none gives a name, `NO_SOURCE_BRANCH`. A branch that does not exist is `SOURCE_BRANCH_MISSING`.
- **Sandbox naming.** Every sandbox name starts with a prefix (`ws-` by default, `sandboxPrefix`). Generated names are the prefix and 8 characters from `a-z0-9`, like `ws-k3f9a2xq`. A custom `sandboxBranchName` is used verbatim but must start with the prefix and be a valid branch name, otherwise `INVALID_SANDBOX_NAME`; `isValidSandboxName` checks a name with the same rules (GUIDE 4). The prefix is the only signal, stored nowhere, by which other tools (the hints module, cleanup scripts) recognize a workspace's branch, and it lets them compare with `substr` instead of guessing. All instances of a workspace share one sandbox name. A sandbox starts at the source's **committed** tip; uncommitted edits on the source are not included.
- **File paths** are plain file system paths. `file:` URIs are refused (`INVALID_ARGUMENT`), `:memory:` and temp databases are `UNSUPPORTED_DATABASE`, a missing file is `FILE_NOT_FOUND` (attach never creates one; use `createDatabase`), and a stock SQLite file is `NOT_A_DOLTLITE_DATABASE`. Paths and branch names may contain `@`; the library keeps them as separate fields.

## Transactions: what one call means

- **One `executeInstance` call is one atomic unit.** A single statement runs with its `params`. Several statements in one string run without parameters inside one transaction; if any statement fails, the whole string is rolled back.
- **There is no `BEGIN` / `COMMIT` across calls.** Other operations can run between two calls, so transaction statements are refused with `TRANSACTION_CONTROL_NOT_ALLOWED`. (`CREATE TRIGGER … BEGIN … END` is fine: the guard looks at what a statement does, not at its words.)
- **Parameters only for a single statement.** A multi-statement string takes none.
- **Version-control functions end the transaction.** In DoltLite, `dolt_commit` and any completed merge commit the enclosing SQL transaction and begin a new one, and branch, tag and reset operations are not undone by `ROLLBACK`. That is why a workspace refuses them in SQL and offers `saveWork`, `syncFromSource` and `mergeBack` instead. A standalone `DoltLiteInstance` has no such restriction.
- **No atomicity across instances.** DoltLite cannot write two files in one transaction.
- **Writes change the working set, not history.** They become history when `saveWork` commits them.
- `queryInstance` accepts exactly one statement and runs with `PRAGMA query_only` on for the call (off again afterwards, also after an error).

## The merge workflow

1. `saveWork(message)` commits every sandbox (`-A`, skipping an empty one). Tables matched by the database's ignore table are never committed.
2. Optionally `previewSync()` then `syncFromSource()` to bring other people's committed work into the sandbox first. The sandbox must be saved (`UNSAVED_WORK`). A dirty source branch is fine for a sync, because only its committed tip is read.
3. `previewMerge()` then `mergeBack()`. `mergeBack` locks every file (in sorted path order), checks every instance, prepares each merge in an open `BEGIN IMMEDIATE` transaction (in the same path order, whatever the attach order), and only if every instance is clean commits them one after the other. A conflict, a schema conflict or a constraint violation on any instance rolls back all of them and throws `WorkspaceOperationError` with one `ConflictReport` per instance. Nothing is committed anywhere. Sandbox branches are never deleted by `mergeBack`.
4. `destroy()` when done.

**Refusals.** `mergeBack` (and `previewMerge`) refuse with `UNSAVED_WORK` when a sandbox has uncommitted changes, and with `SOURCE_DIRTY` when a source branch has uncommitted changes made by someone else, naming the instances. The reason: a branch's uncommitted work is shared by every connection on it, so the merge commit would silently include somebody's unfinished edits. They must commit or discard them first. The check runs under the file locks and is repeated inside each transaction.

**Conflict resolution.** Pass a `resolutions` plan. `"sandbox"` is your work and `"source"` is the real branch (the library maps these to DoltLite's ours/theirs, which differ between merge and sync):

```ts
await ws.mergeBack({
  resolutions: {
    catalog: {
      default: "source",                                        // for any other conflicting table
      tables: {
        categories: "sandbox",                                  // a whole table
        products: { rows: [{ pk: { id: 7 }, take: "sandbox" }] } // single rows by primary key columns
      }
    }
  }
});
```

Rows not named follow their table's choice, then the instance `default`, then `force`. A row choice whose primary key matches no conflict row is `INVALID_ARGUMENT`, and so is a table name that does not exist (a typo would otherwise let the `default` decide). Tables without a primary key can only be resolved as a whole. Row-level resolution writes the real table, on the target branch (`main` for `mergeBack`), so **the table's triggers fire**. Triggers that were there before the merge are fine; a trigger the merge brings in (one the sandbox added) could change rows no report showed, so such a resolution is refused with `NOT_ALLOWED_IN_WORKSPACE` unless you review it and pass `allowNewTriggers: true` for that instance (or resolve the table as a whole).

**`force` and `discard`.**
- `force: true` makes the sandbox win on conflicting tables and rows **only**. Non-conflicting changes made on the source since the sandbox was created are kept. It cannot fix schema conflicts, a changed primary key, or constraint violations (the library never forces a commit past violations). Explicit resolutions win over `force`. `syncFromSource({ force: true })` also keeps the sandbox's work.
- `discard: true` on `detachInstance` / `destroy` skips the unmerged-work guard and deletes the sandbox with `-D`, which also deletes a branch another session has checked out.

## Crash recovery

Sandbox branches survive a crash, and `mergeBack` and `syncFromSource` are idempotent (an instance that already contains the other branch is skipped). Recover like this:

1. Create a new workspace with the **same sandbox name** and attach each instance with `resume: true` and the **same source-branch values** as before. Uncommitted work on the sandbox is still there.
2. Call `mergeBack()` (or `syncFromSource()`) again. It skips what is done and finishes the rest.
3. An instance that throws `SANDBOX_MISSING` (the sandbox does not exist there: a crash part-way through attach or destroy, or a wrong name) is attached again **without** `resume` if a fresh sandbox is right. Nothing was created by the failed attempt.

If someone deleted the source branch meanwhile, `status()` reports `sourceMissing: true`; nothing can be merged, `destroy()` refuses with `UNMERGED_WORK` (merged work cannot be verified), and `destroy({ discard: true })` deletes the sandbox.

The library stores nothing about your workspace. **Persist your own workspace configuration** (instance ids, file paths, source branches, the sandbox name) if you want crash recovery. Passing different source branches on resume can merge a sandbox into the wrong branch.

## When the driver crashes

**Your application must expect this and handle it.** The DoltLite driver has a memory error that, about once in several thousand request cycles, ends the whole Node process (seen on Windows; Linux and macOS are not ruled out). There is no exception: no `try`/`catch`, no `finally` and no `process.on("uncaughtException")` runs, so the library cannot catch it from inside the process either. The files stay intact, as after any killed process. Cause and evidence: [`test-drive/DRIVER-CRASH.md`](test-drive/DRIVER-CRASH.md).

The way to survive it is to keep the database work in a **child process**. `doltlite-workspace/isolated` does that for you: a crash ends the child, and your application gets an error with the code `PROCESS_CRASHED`, or the job is repeated in a new process.

```ts
// app.ts
import { JobProcess, ProcessCrashedError } from "doltlite-workspace/isolated";

const db = new JobProcess(new URL("./db-jobs.js", import.meta.url), {
  onCrash: (end) => console.error("The database process ended", end)      // { exitCode, signal, nativeCrash }
});

try {
  await db.run("addStock", { file: "shop.db", sku: "saw", qty: 5 }, { jobId: "delivery-17", retries: 2 });
} catch (error) {
  if (!(error instanceof ProcessCrashedError)) throw error;                // the job's own errors arrive as in one process
  console.error(`${error.jobId} is not confirmed after ${error.attempts} attempts`); // report it, or run it again later with the same jobId
}
await db.close();                                                          // at shutdown: waits for running jobs
```

**Repeating is reasonable, but only for a job that is safe to repeat.** The crash depends on where things happen to lie in memory, so a second attempt in a new process almost always works. But the process may have ended *just after* the merge, before the answer was sent, and then a plain repeat would do the work twice. That is why `retries` is 0 unless you set it, and why `ProcessCrashedError` has `retryable: false`: whether the work landed is unknown. The remedy is to store the job's id **in the same database, in the same merge** as its work:

```ts
// db-jobs.ts: every exported function is a job. It gets (input, { jobId, attempt }) and returns plain data.
import { Workspace, deleteSandboxes } from "doltlite-workspace";
import type { JobContext } from "doltlite-workspace/isolated";

// once, in your schema: CREATE TABLE applied_jobs(job_id TEXT PRIMARY KEY);
export async function addStock({ file, sku, qty }: { file: string; sku: string; qty: number }, { jobId }: JobContext) {
  const sandbox = `ws-${jobId}`;
  await deleteSandboxes(file, [sandbox], { force: true });                  // what a crashed attempt left behind: never merged, done again below
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName: sandbox });
  try {
    await ws.attachInstance("shop", file);
    const done = await ws.queryInstance("shop", "SELECT 1 FROM applied_jobs WHERE job_id = ?", [jobId]);
    if (done.length > 0) return;                                            // the earlier attempt had merged
    await ws.executeBatch("shop", [
      { sql: "UPDATE stock SET qty = qty + ? WHERE sku = ?", params: [qty, sku] },
      { sql: "INSERT INTO applied_jobs(job_id) VALUES (?)", params: [jobId] }
    ]);
    await ws.saveWork(`job ${jobId}`);
    await ws.mergeBack();
  } finally {
    await ws.destroy({ discard: true });
  }
}
```

This job lands exactly once wherever the process ends; a test kills it at 40 different moments. Things to know:

- **`jobId`** must be the same for every attempt, also after a restart of your application: use the id of the request or the message, and make it valid in a branch name. Two jobs with the same id must not run at the same time.
- **A job over several files** can be cut off between two commits of `mergeBack`. Do not discard then: keep a job record and finish with `resume: true` ([Crash recovery](#crash-recovery), `GUIDE.md` 7.4).
- **Jobs that run together share the process.** A crash ends all of them; each is repeated or fails by its own `retries`. A `JobProcess` per file or per tenant limits that.
- **Input and result are copied** between the processes: plain data, dates, maps, bytes and big integers, but no functions, class instances or open workspaces.
- An error the job throws is not a crash: it arrives with its class (`LibraryError`, `WorkspaceOperationError`, so `refusalOf` works) and is never repeated.
- The process starts at the first job, stays for the next ones, and does not keep your application running while it is idle. It also takes the driver's blocking work off your application's event loop.
- A worker thread is not enough: a native crash ends every thread of the process.

The complete pattern for an application, with stored requests and answers for the user: [Applications that must stay up](#applications-that-must-stay-up).

Without `JobProcess`, the same rules hold with any supervisor (a container platform, `pm2`, a queue worker): restart the process, and make the interrupted work safe to repeat.

## Atomicity limits

`saveWork`, the commit phase of `mergeBack`, `syncFromSource` and `destroy` are not atomic across files: DoltLite has no cross-file transaction. If one instance fails, the others have already finished, and the call throws `WorkspaceOperationError` with one outcome per instance (`succeeded`, `failed`, `skipped`; a failed outcome keeps the raw DoltLite error as `cause`). All of them are safe to run again. The prepare phase of `mergeBack` is all or nothing; only the final commit step can be partial, and a re-run finishes it. Such an error has `partial: true`: **do not discard the sandboxes then** (that would delete the unmerged files' work); call the same method again.

## Errors

Single-instance calls rethrow the **native DoltLite error unchanged** with two properties added: `instanceId` and `retryable`. Multi-instance calls throw one `WorkspaceOperationError` (`operation`, `outcomes`, `reports` for merges, `partial`, and `problems`). `partial` is true when some instances finished and others failed: keep the sandboxes and call the same operation again. How to catch all of this in one place: [Handling failures in your application](#handling-failures-in-your-application). `problems` holds the strings returned by a `mergeBack({ validate })` hook (empty otherwise). Messages from DoltLite are never rewritten.

**What `retryable` means.** The database was busy (`SQLITE_BUSY`, `SQLITE_BUSY_SNAPSHOT`, or the "branch HEAD changed" message). The library has already rolled the transaction back, and it has already retried at safe points for `busyTimeoutMs` (default 5000 ms, with a short native wait so the event loop is never blocked for long). So a retryable error means: **start the whole call again**, never a single statement.

Library errors have a `code`:

| Code | Meaning |
|---|---|
| `NO_SOURCE_BRANCH` / `SOURCE_BRANCH_MISSING` | No source branch resolved / it does not exist. |
| `SANDBOX_EXISTS` / `SANDBOX_MISSING` | The sandbox already exists (use `resume`) / `resume` was requested but it does not exist. |
| `INVALID_SANDBOX_NAME` | A custom name does not start with the prefix, or is not a valid branch name. |
| `UNSAVED_WORK` / `SOURCE_DIRTY` | Uncommitted sandbox changes / uncommitted changes on a source branch. |
| `UNMERGED_WORK` | `detachInstance` / `destroy` would delete work that is not merged (commits, uncommitted changes, or content in ignored tables). |
| `TRANSACTION_CONTROL_NOT_ALLOWED` / `NOT_ALLOWED_IN_WORKSPACE` | The guard refused transaction control / any other refused function, table or action (named in the message). |
| `FILE_NOT_FOUND`, `NOT_A_DOLTLITE_DATABASE`, `UNSUPPORTED_DATABASE` | Bad file (see Branches and naming). A missing file is never created by `attachInstance`; use `createDatabase`. |
| `FILE_IN_USE` | `compactDatabase` needs the file to itself, and this process has it open. Close or destroy the workspaces on it, then call it again. |
| `FILE_EXISTS` | `createDatabase` refuses to overwrite a file that already exists. |
| `UNSUPPORTED_DRIVER` | The installed driver cannot support the guard. |
| `FOLDER_NOT_FOUND` / `FILE_UNREADABLE` | `listDatabases`: the folder does not exist / the folder (or, in `problems`, one file) cannot be read. |
| `BRANCH_EXISTS` / `BRANCH_MISSING` | The new name is taken (upper and lower case count as the same) / the branch to rename or delete does not exist. |
| `INVALID_BRANCH_NAME` | A new branch name is not valid (ASCII only, no spaces, at most 200 characters, ...) or starts with the sandbox prefix. |
| `BRANCH_PROTECTED` | `main` and the database's default branch cannot be renamed or deleted. |
| `BRANCH_IN_USE` | Live sandboxes were made from the branch, or a sandbox does not record its source. The message names them: end them first. |
| `REVISION_MISSING` | `createBranch` or `compareRevisions` was given something that is neither a branch nor a full commit hash of the file. |
| `SANDBOX_NOT_ALLOWED` | A branch call was given a sandbox. End sandboxes with `destroy`, `detachInstance` or `deleteSandboxes`. |
| `PROCESS_CRASHED` | From `doltlite-workspace/isolated`: the child process ended during the job. Whether its work was merged is not known ([When the driver crashes](#when-the-driver-crashes)). |
| `INVALID_ARGUMENT` | A wrong argument (empty message, several statements for `queryInstance`, a bad resolution, a duplicate id, a `file:` URI, …). |

## Handling failures in your application

The library never hides a failure: a call that could not do its work throws, and each file is changed completely or not at all. Over several files, a merge can stop between two of them: the error then says `partial`, or the process ended in that moment. **What your application owes its users is to catch every one of these errors, tell them, and keep their work until it is merged.** Three rules make sure that nothing goes unnoticed:

1. **`await` every call, and handle its error.** A call without `await` fails where nobody looks (turn on the lint rule `no-floating-promises`).
2. **After a failure, keep the sandbox.** The user's edits are in it, so they can correct them or try again. `destroy({ discard: true })` belongs only where the user says "throw it away", never in a `finally` around work a person did.
3. **At every start, look for interrupted work** (below). After a crash or a power loss nobody is there to catch an error.

The following file does the catching. Copy it from [`examples/always-on/failures.ts`](examples/always-on/failures.ts); the test suite runs it against real failures.

```ts
// failures.ts: copy this file into your application. It turns every failure into something the application can act on.
import { LibraryError, WorkspaceOperationError, refusalOf } from "doltlite-workspace";

export interface Failure {
  /**
   * What has to happen now:
   * - "repeat":  nothing was changed; the same call can work in a moment
   * - "finish":  some files are done and others are not: make the same call again, and never discard the sandbox
   * - "check":   the database process ended; whether the work was merged is not known
   * - "decide":  a person has to choose (conflicting edits, or work that would be deleted)
   * - "correct": the data breaks a rule: change it, then save and merge again
   * - "report":  a mistake in the application or a damaged installation: a developer has to look at it
   */
  next: "repeat" | "finish" | "check" | "decide" | "correct" | "report";
  /** For the user. */
  message: string;
  /** For your log, or to point at a table or a field. Not meant for the user as it is. */
  details: string[];
  error: unknown;
}

export type Result<T> = { ok: true; value: T } | { ok: false; failure: Failure };

/** Somebody else holds the file. The library has already waited for `busyTimeoutMs`. */
function isBusy(error: unknown): boolean {
  if (error instanceof WorkspaceOperationError) return error.outcomes.some((o) => o.error?.retryable === true);
  return (error as { retryable?: unknown } | null | undefined)?.retryable === true;
}

export function explain(error: unknown): Failure {
  const failure = (next: Failure["next"], message: string, details: string[] = [String(error)]): Failure => ({ next, message, details, error });

  if (error instanceof WorkspaceOperationError) {
    const failed = error.outcomes.filter((o) => o.status === "failed").map((o) => `${o.instanceId}: ${o.error?.message ?? o.detail ?? "failed"}`);
    const tables = error.reports.flatMap((r) => [...r.dataConflicts, ...r.constraintViolations, ...r.schemaConflicts].map((t) => `${r.instanceId}: ${t.table}`));
    if (error.partial) return failure("finish", "Only a part was saved. Please try again to finish it.", failed);
    if (isBusy(error)) return failure("repeat", "The data is in use right now. Please try again in a moment.", failed);
    switch (refusalOf(error)) {
      case "conflicts": return failure("decide", "Somebody else changed the same data. Please choose which changes to keep.", tables);
      case "rules": return failure("correct", "The data breaks a rule. Please correct it.", error.problems);
      case "constraints": return failure("correct", "The data does not fit together with somebody else's changes. Please correct it.", tables);
      case "schema": return failure("report", "The structure of the data was changed on both sides.", tables);
      case "timeout": return failure("report", "Checking the data took too long. Nothing was changed.");
      default: return failure("report", "The change could not be saved.", failed.length > 0 ? failed : [error.message]);
    }
  }
  if (error instanceof LibraryError) {
    if (error.code === "PROCESS_CRASHED") return failure("check", "It is not certain that your change was saved. Please check before you repeat it.");
    if (error.code === "SOURCE_DIRTY") return failure("repeat", "Somebody else has unfinished changes in the data. Please try again when they are done.");
    if (error.code === "UNMERGED_WORK") return failure("decide", "This would delete work that is not merged yet.");
    return failure("report", "The change could not be saved.", [`${error.code}: ${error.message}`]);
  }
  if (isBusy(error)) return failure("repeat", "The data is in use right now. Please try again in a moment.");
  const errcode = (error as { errcode?: unknown } | null | undefined)?.errcode;
  if (typeof errcode === "number" && (errcode & 0xff) === 19) return failure("correct", "The data breaks a rule. Please correct it."); // SQLITE_CONSTRAINT
  return failure("report", "The change could not be saved."); // unknown: never swallow it
}

/**
 * Make ONE workspace call. A busy file and a half-finished call are repeated; every other failure, and the last of these, goes to
 * `onFailure`. TypeScript does not let you read the value before you have looked at `ok`.
 */
export async function attempt<T>(call: () => Promise<T>, onFailure: (failure: Failure) => void, attempts = 3): Promise<Result<T>> {
  let unfinished = false;
  for (let i = 1; ; i++) {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      let failure = explain(error);
      // the repeated call skips the files that are done, so its own error no longer says that the work is half finished
      unfinished ||= failure.next === "finish";
      if ((unfinished || isBusy(error)) && i < attempts) continue;
      if (unfinished) failure = { ...failure, next: "finish", message: "Only a part was saved. Please try again to finish it." };
      onFailure(failure);
      return { ok: false, failure };
    }
  }
}
```

Use it for every call that can fail:

```ts
const merged = await attempt(() => ws.mergeBack({ validate }), (failure) => {
  log.error({ next: failure.next });                             // for you; `details` can contain personal data: remove it first
  showToUser(failure.message);                                   // for the user
});
if (!merged.ok) return;       // the sandbox still holds the work: the user can correct, decide or try again
await ws.destroy();           // only now
```

What to offer the user for each `next`:

| `next` | Typical cause | What your application does |
|---|---|---|
| `repeat` | another process holds the file, or somebody left uncommitted changes on the source branch | A "Try again" button that makes the same call. Nothing was changed. If one file stays busy although nobody uses it, see [GUIDE, Durability](GUIDE.md#durability). |
| `finish` | some files were merged and others were not | Make the same call again, also after a restart (with `resume: true`). **Never discard.** A repeated call that fails again no longer has `partial: true`, because the finished files are skipped: remember it, as `attempt` does. |
| `check` | the driver crashed, or the process was killed | Look whether the work arrived (the `applied_jobs` row in [When the driver crashes](#when-the-driver-crashes)), then tell the user or repeat. |
| `decide` | conflicting edits; or `destroy` would delete unmerged work | Show both versions (`readConflicts`) and apply the choice (`resolveConflicts`, GUIDE 7.9); or ask before discarding. |
| `correct` | your `validate` rules, or a UNIQUE, NOT NULL, CHECK or foreign key constraint | Show `details` next to the fields. The user edits; then `saveWork` and `mergeBack` again. |
| `report` | a mistake in the code, a missing or damaged file, the wrong driver version, or anything unknown | Log it and alert a developer. Tell the user that the change was not saved. |

**The driver crash is the one failure this cannot catch**, because the process is gone. If your application has to stay up, run the database work through `JobProcess` ([When the driver crashes](#when-the-driver-crashes)). `attempt(() => db.run(...), onFailure)` works the same way: the crash arrives as `check`, and the job's own errors keep their class. The complete pattern: [Applications that must stay up](#applications-that-must-stay-up).

**Find interrupted work at every start**, before any workspace is open (pass `{ sourceBranch }` if yours is not `main`; a damaged or missing file throws, so handle that per file):

```ts
import { listSandboxes } from "doltlite-workspace";

for (const file of databaseFiles) {
  for (const sandbox of await listSandboxes(file)) {
    if (sandbox.unmergedCommits > 0 || sandbox.dirty) offerToContinue(file, sandbox.name);   // resume it, or ask before deleting it
  }
}
```

**Results to look at, because these do not throw:**

| Call | Look at | Otherwise you miss |
|---|---|---|
| `executeInstance`, `executeBatch` | `changes` (per statement in `results`) | An `UPDATE` or `DELETE` that matched no row, for example because the row was deleted. |
| `previewMerge`, `previewSync` | `clean` | Conflicts and constraint violations: a preview reports them, it does not throw. |
| `deleteSandboxes` | `status` of each entry | A sandbox that was `skipped` because it holds unmerged work, or `failed`. |
| `listDatabases` | `problems` | A damaged or unreadable file: it is missing from `databases`. |
| `findSandbox` | `error` of each entry | A file that could not be read. |
| `status` | `sourceMissing` | A source branch that somebody deleted. |
| `diff`, `compareRevisions` | `rowsUnavailable`, and the counts against the rows you got | Changes that are counted but not listed. |
| `mergeBack({ force })` and `resolutions` | your choice, before the call | The losing side of a whole row is dropped without a message ([Caveats](#caveats)). `resolveConflicts` works per column. |

## Applications that must stay up

This is the complete pattern for a server, a desktop application or a worker that runs for months. It joins the two sections above: the database work runs in a `JobProcess`, every failure is caught, and **the user always gets an answer: saved, still working, or not saved with the choices that are safe at that moment.** The test suite runs the first three files with processes that are killed before the work, after the merge and again and again; `app.ts` is type checked.

What makes it safe:

| Danger | What prevents it |
|---|---|
| The driver crashes | Only the child process ends. The job is repeated in a new one. |
| Your application crashes, is updated, or the power fails | The request was written to the journal before the work started. `recover()` finishes it at the next start. |
| The work is done twice (a repeat after a crash, a double click) | The job's id is stored in the same merge as its work, and one id runs once at a time. |
| A colleague's change is overwritten silently | The job compares what the user saw with what is there now, and lets the user choose. |
| "Dropped", although it was saved | `giveUp` looks into the database first, and says so when the change had already been saved. |
| A user waits for ever | After `answerWithinMs` the answer is "working"; the same request sent again gives the result. |
| Nobody notices a failure | Every one reaches the user as an answer and your monitoring as a `log` event. |

The four files are in [`examples/always-on`](examples/always-on). Copy them; `changePrice` is the part to replace by your own jobs.

**1. `failures.ts`** is the file shown in [Handling failures in your application](#handling-failures-in-your-application).

**2. `db-jobs.ts`: the database work, in the child process**

```ts
// db-jobs.ts: the database work. It runs in the child process of JobProcess, so a crash of the driver ends only that process.
// Every exported function is a job. A job may be started again at any time: it finds out by itself whether it is already done.
import { Workspace, deleteSandboxes, listSandboxes, refusalOf } from "doltlite-workspace";
import type { JobContext } from "doltlite-workspace/isolated";

// The database needs this table, once:  CREATE TABLE applied_jobs(job_id TEXT PRIMARY KEY);
// The path comes from your configuration, never from a request.
const databaseFile = (): string => {
  const file = process.env.SHOP_DB;
  if (file === undefined) throw new Error("SHOP_DB is not set.");
  return file;
};

/** `seen` is the price the user had on the screen: the job uses it to notice that somebody else changed it meanwhile. */
export interface PriceChange { sku: string; price: number; seen: number }

export type JobAnswer =
  | { state: "saved" }
  | { state: "changed"; current: number }       // somebody else was faster: the user has to choose
  | { state: "refused"; problems: string[] };   // the user has to correct the input

/** Do `work` in a fresh sandbox made for this job. The input is stored by the caller, so the sandbox can always be thrown away. */
async function inSandbox<T>(jobId: string, work: (ws: Workspace) => Promise<T>): Promise<T> {
  const sandboxBranchName = `ws-${jobId}`;
  await deleteSandboxes(databaseFile(), [sandboxBranchName], { force: true }); // left by an attempt that was cut off
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName });
  try {
    await ws.attachInstance("shop", databaseFile());
    return await work(ws);
  } finally {
    await ws.destroy({ discard: true });
  }
}

const isApplied = async (ws: Workspace, jobId: string): Promise<boolean> =>
  (await ws.queryInstance("shop", "SELECT 1 FROM applied_jobs WHERE job_id = ?", [jobId])).length > 0;

export async function changePrice({ sku, price, seen }: PriceChange, { jobId }: JobContext): Promise<JobAnswer> {
  for (let round = 1; ; round++) {
    try {
      return await inSandbox(jobId, async (ws): Promise<JobAnswer> => {
        if (await isApplied(ws, jobId)) return { state: "saved" };              // an earlier attempt had merged
        if (!Number.isSafeInteger(price) || price <= 0) return { state: "refused", problems: ["The price must be a whole number above 0."] };
        const [row] = (await ws.queryInstance("shop", "SELECT price FROM products WHERE sku = ?", [sku])) as { price: number }[];
        if (row === undefined) return { state: "refused", problems: ["This product does not exist (any more)."] };
        if (row.price !== seen) return { state: "changed", current: row.price };
        await ws.executeBatch("shop", [
          { sql: "UPDATE products SET price = ? WHERE sku = ?", params: [price, sku] },
          { sql: "INSERT INTO applied_jobs(job_id) VALUES (?)", params: [jobId] }  // in the same merge as the work
        ]);
        await ws.saveWork(`job ${jobId}`);
        await ws.mergeBack();
        return { state: "saved" };
      });
    } catch (error) {
      // somebody merged the same row in this very moment: start again from their data, and the check of `seen` finds it
      if (refusalOf(error) !== "conflicts" || round === 3) throw error;
    }
  }
}

/** Before a job is dropped: was it saved after all? Also removes what a cut-off attempt left behind. */
export async function wasSaved(_input: unknown, { jobId }: JobContext): Promise<boolean> {
  const saved = await inSandbox(jobId, (ws) => isApplied(ws, jobId));
  if ((await listSandboxes(databaseFile())).some((s) => s.name === `ws-${jobId}`)) throw new Error("The sandbox of the job is still there.");
  return saved;
}
```

**3. `db-service.ts`: accepts requests, keeps them, and answers**

```ts
// db-service.ts: runs in your application. It accepts work, survives crashes, and always has an answer for the user.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JobProcess, type JobProcessOptions } from "doltlite-workspace/isolated";
import { attempt, type Failure } from "./failures.ts";
import type { JobAnswer } from "./db-jobs.ts";

export type Choice = "tryAgain" | "edit" | "useMine" | "keepTheirs" | "giveUp";

/** What the user is told. Every request ends in one of these; none ends in silence. */
export type Answer =
  | { state: "saved" | "dropped"; jobId: string; message: string }
  | { state: "working"; jobId: string; message: string }       // send the same request again to ask for the result
  | { state: "open"; jobId: string; message: string; choices: Choice[]; details: string[]; theirs?: number };

/** Choices that cannot lose or double anything. There is no "edit" where the first version may already have been saved. */
const CHOICES: Record<Failure["next"], Choice[]> = {
  repeat: ["tryAgain", "giveUp"],
  finish: ["tryAgain"],
  check: ["tryAgain", "giveUp"],   // both find out first whether it was saved
  decide: ["tryAgain", "giveUp"],
  correct: ["edit", "giveUp"],
  report: ["tryAgain", "giveUp"]
};

interface Entry { jobId: string; job: string; input: object }

export interface ServiceOptions {
  /** The module with the jobs. */
  jobs: URL;
  /** A folder for requests that are not finished. They contain what users typed: protect it like the database. */
  journal: string;
  /** Gets no user input. Alert somebody on "crash", and on "failure" with next "report". */
  log: (event: "crash" | "failure" | "journal", data: object) => void;
  /** After this time the user gets "working" instead of waiting on. Default: 10 seconds. */
  answerWithinMs?: number;
  execArgv?: JobProcessOptions["execArgv"];
}

export class DatabaseService {
  private readonly db: JobProcess;
  private readonly options: ServiceOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Promise<Answer>>();
  private readonly offered = new Map<string, { choices: Choice[]; theirs?: number }>();

  constructor(options: ServiceOptions) {
    this.options = options;
    this.db = new JobProcess(options.jobs, {
      onCrash: (end) => options.log("crash", end),
      ...(options.execArgv === undefined ? {} : { execArgv: options.execArgv })
    });
    fs.mkdirSync(options.journal, { recursive: true });
    for (const name of fs.readdirSync(options.journal).filter((n) => n.endsWith(".json"))) {
      const entry = JSON.parse(fs.readFileSync(path.join(options.journal, name), "utf8")) as Entry; // damaged: fail loudly at the start
      this.entries.set(entry.jobId, entry);
    }
  }

  /** Call once at the start, before new requests: finishes what a crash, a power loss or a restart interrupted. */
  async recover(): Promise<Answer[]> {
    const answers: Answer[] = [];
    for (const entry of [...this.entries.values()]) answers.push(await this.start(entry));
    return answers;
  }

  /**
   * Accept a request. It throws only when nothing was accepted (the journal cannot be written, a bad id). `jobId` is the id of the
   * request: a request that is sent twice, by a double click or a retry in the network, is done once.
   */
  async submit(job: string, input: object, jobId: string = randomUUID()): Promise<Answer> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(jobId)) throw new Error("The job id is not valid."); // it becomes a file name and a branch name
    const known = this.entries.get(jobId);
    if (known !== undefined && (known.job !== job || JSON.stringify(known.input) !== JSON.stringify(input))) throw new Error("This id belongs to another request.");
    const entry = known ?? { jobId, job, input };
    if (known === undefined) this.store(entry); // first on disk, then the work
    return this.limited(jobId, this.start(entry));
  }

  /** The user picked one of the offered choices. "edit" needs the corrected input. Check that it is the user who sent the job. */
  async choose(jobId: string, choice: Choice, corrected?: object): Promise<Answer> {
    const entry = this.entries.get(jobId);
    const offer = this.offered.get(jobId);
    if (entry === undefined || offer === undefined || !offer.choices.includes(choice)) throw new Error("This choice is not possible (any more).");
    if (choice === "giveUp" || choice === "keepTheirs") return this.limited(jobId, this.once(jobId, () => this.drop(entry, offer.choices)));
    let next = entry;
    if (choice === "edit") {
      if (corrected === undefined) throw new Error("The corrected input is missing.");
      next = { ...entry, input: corrected };
    }
    if (choice === "useMine") next = { ...entry, input: { ...entry.input, seen: offer.theirs } }; // they saw the other value and decided
    if (next !== entry) this.store(next);
    return this.limited(jobId, this.start(next));
  }

  /** At shutdown: waits for running jobs. What is still open is in the journal. */
  async close(): Promise<void> {
    await Promise.all(this.running.values());
    await this.db.close();
  }

  /** One run per job at a time: a second caller gets the result of the first. */
  private once(jobId: string, work: () => Promise<Answer>): Promise<Answer> {
    const current = this.running.get(jobId);
    if (current !== undefined) return current;
    this.offered.delete(jobId);
    const run = work().finally(() => this.running.delete(jobId));
    this.running.set(jobId, run);
    return run;
  }

  private start(entry: Entry): Promise<Answer> {
    return this.once(entry.jobId, async () => {
      const { jobId } = entry;
      // `retries` repeats after a crash, `attempt` while a file is busy; the job itself makes sure that it lands once
      const result = await attempt(() => this.db.run<JobAnswer>(entry.job, entry.input, { jobId, retries: 2 }), (failure) => this.report(jobId, failure));
      if (!result.ok) {
        const { next, message } = result.failure;
        return this.open(jobId, next === "check" ? "It is not certain yet that your change was saved. You can safely try again: it is never done twice." : message, CHOICES[next], []);
      }
      const answer = result.value;
      if (answer.state === "refused") return this.open(jobId, "This cannot be saved. Please correct it.", ["edit", "giveUp"], answer.problems);
      if (answer.state === "changed") return this.open(jobId, "Somebody else changed this in the meantime. Which version do you want to keep?", ["useMine", "keepTheirs"], [], answer.current);
      try { this.forget(jobId); } catch (error) { this.journalFailed(jobId, error); } // harmless: the next start finds that it is saved
      return { state: "saved", jobId, message: "Your change is saved." };
    });
  }

  private async drop(entry: Entry, choices: Choice[]): Promise<Answer> {
    const { jobId } = entry;
    const result = await attempt(() => this.db.run<boolean>("wasSaved", undefined, { jobId, retries: 2 }), (failure) => this.report(jobId, failure));
    if (!result.ok) return this.open(jobId, "This could not be dropped yet. Please try again in a moment.", choices, []);
    try {
      this.forget(jobId);
    } catch (error) { // never say "dropped" while it is still stored: the next start would run it
      this.journalFailed(jobId, error);
      return this.open(jobId, "This could not be dropped yet. Please try again in a moment.", choices, []);
    }
    return result.value
      ? { state: "saved", jobId, message: "Your change had already been saved, so it could not be dropped." }
      : { state: "dropped", jobId, message: "Your change was dropped. Nothing was saved." };
  }

  private open(jobId: string, message: string, choices: Choice[], details: string[], theirs?: number): Answer {
    this.offered.set(jobId, { choices, ...(theirs === undefined ? {} : { theirs }) });
    return { state: "open", jobId, message, choices, details, ...(theirs === undefined ? {} : { theirs }) };
  }

  private async limited(jobId: string, run: Promise<Answer>): Promise<Answer> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Answer>((resolve) => {
      timer = setTimeout(() => resolve({ state: "working", jobId, message: "This takes longer than usual. Your change is kept and still being worked on." }), this.options.answerWithinMs ?? 10_000);
    });
    try { return await Promise.race([run, late]); } finally { clearTimeout(timer); }
  }

  private report(jobId: string, failure: Failure): void {
    const { code } = failure.error as { code?: unknown };
    this.options.log("failure", { jobId, next: failure.next, code }); // no message and no details: they can contain personal data
  }

  private journalFailed(jobId: string, error: unknown): void {
    this.options.log("journal", { jobId, code: (error as { code?: unknown }).code });
  }

  /** Written completely or not at all: a new file, synced, then renamed over the old one. */
  private store(entry: Entry): void {
    const file = path.join(this.options.journal, `${entry.jobId}.json`);
    const handle = fs.openSync(`${file}.tmp`, "w", 0o600);
    try { fs.writeFileSync(handle, JSON.stringify(entry)); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.renameSync(`${file}.tmp`, file);
    this.entries.set(entry.jobId, entry);
  }

  private forget(jobId: string): void {
    fs.rmSync(path.join(this.options.journal, `${jobId}.json`), { force: true });
    this.entries.delete(jobId);
  }
}
```

**4. `app.ts`: start, stop, and what your user interface calls**

```ts
// app.ts: start, stop, and the two calls your user interface needs. Replace the declared functions by your own.
import { DatabaseService, type Answer, type Choice } from "./db-service.ts";
import type { PriceChange } from "./db-jobs.ts";

declare function alertOperator(event: string, data: object): void;             // your monitoring
declare function notifyUser(answer: Answer): void;                             // for example a message in the user's inbox
declare function assertOwnsRequest(userId: string, requestId: string): void;   // throws when it is somebody else's request

export async function startApp() {
  // A supervisor (a container platform, systemd, pm2) has to restart this process when it ends. After an unknown error a restart
  // is the safe way: every accepted request is in the journal, and recover() finishes it.
  const stop = (reason: string) => (error: unknown) => { alertOperator(reason, { name: (error as Error | undefined)?.name }); process.exit(1); };
  process.on("uncaughtException", stop("uncaughtException"));
  process.on("unhandledRejection", stop("unhandledRejection"));

  const service = new DatabaseService({ jobs: new URL("./db-jobs.ts", import.meta.url), journal: "./data/journal", log: alertOperator });
  process.once("SIGTERM", () => { void service.close().then(() => process.exit(0), stop("close")); });

  // Before the first request: finish what was interrupted, and tell the users about everything that needs them.
  for (const answer of await service.recover()) notifyUser(answer);

  const rejected = (error: unknown) => {
    alertOperator("rejected", { name: (error as Error).name });
    return { state: "rejected" as const, message: "Your request was not accepted. Nothing was changed by it." };
  };
  return {
    /** `requestId` is made by the user interface when the form is opened, so that sending it twice does the work once. */
    async savePrice(userId: string, requestId: string, change: PriceChange) {
      try { assertOwnsRequest(userId, requestId); return await service.submit("changePrice", { ...change }, requestId); } catch (error) { return rejected(error); }
    },
    async choose(userId: string, requestId: string, choice: Choice, corrected?: PriceChange) {
      try { assertOwnsRequest(userId, requestId); return await service.choose(requestId, choice, corrected); } catch (error) { return rejected(error); }
    }
  };
}
```

**What to show the user**

| Answer | Screen |
|---|---|
| `saved` | "Your change is saved." Only now close the form. |
| `working` | A notice, and send the same request again after some seconds. |
| `open` | `message`, the `details`, and one button per entry in `choices`. With `theirs`, show both values side by side. |
| `dropped` | "Nothing was saved." |
| `rejected` | The form stays open with what the user typed: nothing was accepted. If this answer, or no answer at all, comes back, send the request again with the same `requestId`. |

**Before you go to production**

- **One application process per journal folder.** Two would run the same requests. Several application processes may share the database file, each with its own journal.
- **Run it under a supervisor** that restarts it, and alert on the `log` events `crash` (many in a row) and `failure` with `next: "report"`.
- **Keep one job to one database file**, as here. A merge over several files can be cut off between two of them; such a job needs its own record and `resume` ([Crash recovery](#crash-recovery), `GUIDE.md` 7.4), and must not throw its sandbox away.
- **Give every job the same shape:** first look whether it is applied, then check the input, compare with what the user saw, write the work and the id in one batch, save, merge.
- **Side effects outside the database** (an email, a payment) are not undone or recognised by this. Do them after `saved`, with a system that accepts the same id twice.
- **Delete old rows of `applied_jobs`** only when their requests can no longer be sent again, and run `compactDatabase` when nothing else uses the file.
- **The files are TypeScript with `.ts` imports.** Node 24 runs them as they are; Node 22.12 needs `--experimental-strip-types`. If you compile them, set `rewriteRelativeImportExtensions` and use `./db-jobs.js` in `new URL(...)`.
- **Test it:** kill the child process and your application in the middle of a request, and check that the user still gets an answer.

## The execution guard

Every call that runs caller-supplied SQL on a workspace (`queryInstance`, `executeInstance`, `getInstance(id).query/execute`) is checked first. It refuses with `NOT_ALLOWED_IN_WORKSPACE`:

- every `dolt_*` function except the read-only allowlist `WORKSPACE_ALLOWED_DOLT_FUNCTIONS`: `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`. Functions DoltLite adds later are refused until added. Reading system tables and table-valued functions (log, status, diff) is allowed;
- writes to `dolt_nonlocal_tables` and to the per-table `dolt_workspace_<t>`, `dolt_conflicts_<t>` and `dolt_constraint_violations_<t>` tables (`dolt_docs`, `dolt_ignore`, `dolt_tests` stay writable like ordinary tables);
- `ATTACH`, `DETACH` and `VACUUM` (which can write a copy of the database to another file);
- `TEMP` tables, views and triggers in any spelling: they would outlive the call on the connection that the host and an agent share, shadow real tables and fire inside later statements;
- pragmas outside an allowlist. Allowed: reading the common settings (`PRAGMA foreign_keys`, `user_version`, `journal_mode`, …), the schema pragmas with an argument (`table_info(t)`, `table_xinfo`, `index_list`, `index_info`, `foreign_key_list`, `foreign_key_check`, `integrity_check`, `quick_check`, `table_list`), and assigning `foreign_keys` or `defer_foreign_keys`, which are put back after every call. Everything else is refused, including process-wide settings such as `hard_heap_limit` and `temp_store_directory`, and `database_list` (it reveals the file path).

Transaction control is refused with `TRANSACTION_CONTROL_NOT_ALLOWED`. After every `execute` the library checks that the connection is still on the sandbox branch. A **standalone `DoltLiteInstance` has no guard**: it is the host's own unrestricted tool (cherry-pick, revert and `dolt_gc` are available there).

How it works (this driver has no `setAuthorizer`): the library prepares `EXPLAIN <statement>` and decides from SQLite's own compiled bytecode (function calls, transaction control, `ATTACH`), checks pragma assignments lexically before anything is prepared (they take effect at prepare time), and re-asserts its pragmas, the active branch and the absence of nonlocal rules after every call. The pragma allowlists are `READABLE_PRAGMAS`, `ARGUMENT_READ_PRAGMAS` and `ASSIGNABLE_PRAGMAS` in `src/internal/guard.ts`. See [docs/GUARD_DESIGN.md](docs/GUARD_DESIGN.md).

`WORKSPACE_AGENT_GUIDE` is a static guide to the library itself (never DoltLite SQL) for the agents you control, reviewed whenever the public API or the allowlist changes; a unit test checks that every method and error code it names exists and that every public one is named. The library never reads or returns a database's own `AGENT.md`.

## Driver versions

The execution guard relies on how the driver reports statements through SQLite's `EXPLAIN` (function calls, transaction control, virtual-table writes). The peer dependency is therefore pinned to exactly the verified version, `0.51.15`. As a second line of defence (npm can be told to ignore peer ranges) the library also **verifies the installed driver itself**: the first time it opens a workspace connection with a driver it prepares a dozen probe statements under `EXPLAIN` (it never runs them) and checks that the guard decides each one correctly. A driver that does not pass is refused at `attachInstance` with `UNSUPPORTED_DRIVER` and a message that names the DoltLite version, the probe that went wrong, the version the guard was verified with (`0.51.15`) and what to do (install that version or update `doltlite-workspace`). The check is not cached when it fails, so fixing the installation needs no restart. Maintainers upgrading the driver: run `npm run test:probes` (the probes in `test/probes` are the regression suite for every assumption the library makes about DoltLite).

## Values and JSON

- **Native results** (`queryInstance`, `executeInstance` rows): `number`, `string`, `null`, `Uint8Array` for BLOBs, and `bigint` only for integers outside the safe range. `lastInsertRowid` is a number, or a decimal string when out of range.
- **Parameters** are positional (`?`, `?2`) and each one is `null`, a number (not `NaN`), a string, a boolean (stored as 0/1), a `bigint` within 64 bits, or a `Uint8Array` / other typed array (a BLOB of its bytes). Anything else is `INVALID_ARGUMENT` before SQLite sees it: otherwise a too-large `bigint` would be wrapped, `NaN` and `undefined` stored as NULL, and a `Date` or object read as named parameters. On the workspace, the number of parameters must match the statement. A lone UTF-16 surrogate in a string is stored as U+FFFD (JavaScript's UTF-8 conversion).
- **Everything the library builds itself** (outcomes, reports, status, diffs, logs, hints) is JSON-serializable: a `bigint` becomes a decimal string and a BLOB becomes `{ "$base64": "…" }`. `toJsonValue(value)` applies the same encoding to rows you want to serialize. Errors serialize too: `JSON.stringify(error)` keeps `message`, `code`, `instanceId` and `retryable`.

## Parts of a database you do not use

An app may use only part of a database. Nothing special is needed: attach it, query what you need. Tables you never write pass through `saveWork`, `syncFromSource`, `mergeBack` and `destroy` unchanged, also when another writer changes them on the source branch. `diff` and `status` list only changed tables.

## Ignored and nonlocal tables

- Tables matched by the database's `dolt_ignore` are **never saved or merged**. `status()` reports them as `ignoredChanges: true` (content that `dolt_status` cannot see), and `destroy` / `detachInstance` treat that content as unmerged work (`UNMERGED_WORK`) unless you pass `discard: true`.
- `dolt_nonlocal_tables` is **not supported**: a rule redirects writes to another branch, which breaks sandbox isolation. Attach refuses such a database (`UNSUPPORTED_DATABASE`), and so does `syncFromSource` if the source introduces a rule.

## Concurrency, locks and committer identity

- Each workspace opens its own connections per file; one durable writer per file. A process-wide write mutex per canonical file path serializes writers in your process, always acquired in sorted order for multi-file calls, so concurrent merges cannot deadlock. Write locks between processes are taken in the same order. Across processes, a peer waiting for a held lock fails after `busyTimeoutMs`.
- **A long merge blocks other writers on that file for its whole run**, and an open reader can delay a writer's `COMMIT` up to the busy timeout. DoltLite has one writer per **file**, not per branch: while a peer holds the write lock on `main`, writes to the sandboxes of that file wait too.
- **The driver is synchronous: it blocks the event loop while it works**, so nothing else in your process runs meanwhile. Large batches take noticeable time: one `executeBatch` of 10,000 single-row inserts took 0.7 to 0.8 s on a developer laptop, in one uninterrupted block. Between its statements the library lets the event loop run about every 10 ms, so many small calls started together do not freeze timers and sockets; a single long statement still does. Run heavy work (large imports, large merges) in a worker thread or a separate process that your application starts; the library has no worker mode. Busy waits run in slices (the longest measured freeze is about 200 ms), but `COMMIT` waits up to `busyTimeoutMs` (at most 2^31−1 ms) in one synchronous call, and DoltLite's own work cannot be split: resolving 30,000 conflicting rows took about 4.6 s and 100,000 rows about 21 s, with the event loop blocked and every file locked. Keep conflicts small. More measured times and sizes: [docs/LIMITS.md](docs/LIMITS.md).
- **`validate` reads only through its view.** It runs while `mergeBack` holds every file lock, so a workspace call from inside it that needs one of those locks (`executeInstance`, `saveWork`, `previewMerge`, `mergeBack`, `destroy`) fails at once with `INVALID_ARGUMENT` instead of waiting forever. `previewMerge` and `previewSync` never change data but take the same write locks for their length (usually a few milliseconds, GUIDE 6). If somebody else holds a file for longer than `busyTimeoutMs`, they throw an error marked `retryable`: catch it and try again.
- **Committer identity.** `new Workspace({ committer: { name, email? } })` is applied to every connection that can write, so commits and merge commits are attributable. Set a distinct committer per agent. Without it DoltLite records `doltlite` and an empty email.
- After `discard: true`, another workspace parked on the deleted sandbox can still read, but its writes fail naming the missing branch. Two workspaces on one sandbox branch (both `resume`) get refused writes with `database is locked` instead of silent overwrites.
- The library runs `dolt_gc` only when you call `compactDatabase(path)`. Deleted sandboxes keep their space until then; it fails, changing nothing, while any other connection has the file open.
- Do not use SQLite commit hooks to observe branch changes: ref moves (`dolt_commit`, `dolt_branch`, `dolt_tag`, `dolt_checkout`) fire none.

## Platform notes

- **Windows and in-memory databases:** DoltLite cannot see that another connection has a branch checked out. `dolt_branch -d` then refuses a branch with uncommitted changes instead, and deletes a clean one even if another connection is parked on it. The library's own unmerged-work guard is unaffected.
- Not supported in v1: in-memory databases, stock SQLite files, lazy clones, remotes and credentials (use a standalone `DoltLiteInstance` for those), and cherry-pick or revert inside a workspace.

## Hints (optional module)

`import { enableHints } from "doltlite-workspace/hints"` gives advisory conflict-risk hints: which tables or rows other workspaces' sandboxes (or the source) have also changed. Hints never block anything; `previewMerge` and `mergeBack` remain the authority. **Table-level hints can be false alarms** (same table, different rows), and "source moved" hints may name tables your app ignores. Same-process workspaces are notified instantly; other processes are detected only with the opt-in `watch({ intervalMs })`.

## Mapper (optional module)

`import { defineMapping, compose, diff, merge, order, toSql } from "doltlite-workspace/mapper"` is a generic, two-way mapper between rows and arbitrary TypeScript objects (classes, `Map`, `Set`, value objects, cycles), written to stand on its own: it knows nothing of DoltLite or this library's other parts. `compose` builds your objects from rows (queries, a subset, another database, JSON) and returns `roots`, `snapshot`, `lookup(entity, key)` (the object for any composed entity, including references no object points at) and `objectsOf(entity)`. `diff` turns the edited objects back into a neutral **change set** (inserts, updates with only the changed columns, deletes) that you can `merge` with others, `order` safely and optionally turn into parameterized SQL with `toSql` to run in a workspace sandbox. `merge` throws `ChangeSetConflictError` (with `db`, `table` and `key`) when change sets contradict each other. See [`src/mapper/README.md`](src/mapper/README.md) and the realistic example below.

## Using the package from CommonJS and TypeScript

The package is **ESM-only** and has no top-level `await`, so:

- **ESM:** `import { Workspace } from "doltlite-workspace"`.
- **CommonJS on Node >= 22.12:** `const { Workspace } = require("doltlite-workspace")` works. On Node 22.12 through 22.x Node prints an `ExperimentalWarning` for `require()` of an ES module (harmless, and gone in newer Node versions); `await import()` never warns. On any Node, `const { Workspace } = await import("doltlite-workspace")` works from CommonJS.
- **TypeScript** needs `"moduleResolution": "node16"`, `"nodenext"` or `"bundler"` to resolve the exports and the `doltlite-workspace/hints`, `doltlite-workspace/mapper` and `doltlite-workspace/isolated` subpaths; a `typesVersions` entry helps the old `node10` mode find their types.

Why not a dual build: the library keeps process-wide state (the write mutex, in a registry on `globalThis` under `Symbol.for('doltlite-workspace.registry')`), and two builds loaded side by side would keep two separate mutexes. The registry carries a format version and throws if an incompatible copy is found.

## Examples

Five short runnable scripts show the flows that are easiest to get wrong. Each exists twice with the same output: **TypeScript** in [`examples/ts/`](examples/ts/) (strict types, the way your server-side app would use the library) and plain **JavaScript** in [`examples/`](examples/). They import `doltlite-workspace` like your code would, make their own throwaway demo databases, and print what happens.

| TypeScript | JavaScript | Shows |
|---|---|---|
| [`01-quick-tour.ts`](examples/ts/01-quick-tour.ts) | [`.mjs`](examples/01-quick-tour.mjs) | Attach two databases, edit, save, diff, preview, merge back, destroy. |
| [`02-conflict.ts`](examples/ts/02-conflict.ts) | [`.mjs`](examples/02-conflict.mjs) | A peer changes the same row: the blocked `mergeBack`, the preview with rows, and a row-level resolution (plus where `force` fits). |
| [`03-crash-recovery.ts`](examples/ts/03-crash-recovery.ts) | [`.mjs`](examples/03-crash-recovery.mjs) | A process dies mid-work; a new one resumes the same sandbox with `resume: true` and finishes the job. |
| [`04-agent.ts`](examples/ts/04-agent.ts) | [`.mjs`](examples/04-agent.mjs) | Handing a workspace to an agent: `WORKSPACE_AGENT_GUIDE`, `describe()`, the guard refusing escape attempts, reviewing the agent's work before you merge. |
| [`05-create-database.ts`](examples/ts/05-create-database.ts) | [`.mjs`](examples/05-create-database.mjs) | An app creates its own small databases on first start (create if missing, a bad schema leaving nothing behind) and then works on them through a workspace. |
| [`realistic/`](examples/realistic/) | (TypeScript only) | A small application: three databases created if missing (one seen only through two queries, yet fully writable through them), two independent object graphs plus a JSON import mapped with the mapper, one safe write-back with an integrity proof. |
| [`sophisticated/`](examples/sophisticated/) | (TypeScript only) | The same kind of application with a colleague changing the data concurrently: conflicts shown to the user and resolved in the objects, policies, broken rules caught by `validate`, crash and resume, hints, a schema migration, an agent resolver, a staging branch. Built from `GUIDE.md` alone by another model session. |

Build the package first, then run a script with plain `node`. No extra tool is needed, because Node strips the types itself:

```sh
npm run build
node examples/ts/01-quick-tour.ts                                # Node 24 and newer
node --experimental-strip-types examples/ts/01-quick-tour.ts     # Node 22.12 (prints an ExperimentalWarning)
node examples/01-quick-tour.mjs                                  # the JavaScript version
npm run typecheck:examples                                       # strict type check of the TypeScript examples
```

The examples are part of the test suite (`test/examples`: type check plus a run of every script on both variants, plus `realistic.test.ts` and `sophisticated.test.ts` for the applications), so they cannot go stale.

## Development

`npm run check` runs the type check and the test suite with coverage thresholds on Node. Tests: unit (pure logic and the merge engine against a scripted fake driver), probes (DoltLite behavior through the raw driver), integration and scenarios (real DoltLite files, several databases), and a smoke test of the packed package. `npm run test:adversarial` builds `dist/` and runs the attack probes in `test/adversarial/` (excluded from `npm test`; do not run it in parallel with other suites that rebuild `dist/`); the plan and findings are in `docs/TESTING-PLAN.md` and `docs/ISSUES-FOUND.md`. Design records: `design/` (specification and decision log), `docs/` (driver API, probe results, deviations, traceability).

## Maintaining

To move to another `@dolthub/doltlite` version, follow the checklist in [docs/DRIVER-UPGRADE.md](docs/DRIVER-UPGRADE.md).
