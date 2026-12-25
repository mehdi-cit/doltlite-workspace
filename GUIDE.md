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
- `mergeBack` merges every sandbox into its source branch **all or nothing** as far as refusals go: if any database would conflict (or your own `validate` rule says no), none changes. It is not a cross-file transaction: after every check passes, the files are committed one after the other, so a crash or a failure in that last step leaves a **partial** merge (`WorkspaceOperationError.partial`), which you finish by calling `mergeBack()` again, never by discarding (7.4, 14). In this guide, "all or nothing" always means this.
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
npm install doltlite-workspace @dolthub/doltlite@0.51.15
```

- **Installing from a local tarball (the package is not on a registry).** In the library's folder, run `npm run pack`: it builds `dist/` and runs `npm pack`, which writes `doltlite-workspace-<version>.tgz` (for example `doltlite-workspace-0.1.0.tgz`) next to `package.json`. The tarball holds only what `files` lists (`dist`, `README.md`, `GUIDE.md`, `MINI-GUIDE.md`) plus `package.json`. In your application, install it together with the driver:

  ```sh
  npm install ../path/to/doltlite-workspace/doltlite-workspace-0.1.0.tgz @dolthub/doltlite@0.51.15
  ```

  npm records it as `"doltlite-workspace": "file:../path/to/doltlite-workspace/doltlite-workspace-0.1.0.tgz"`. The tarball is a copy: after a library change, run `npm run pack` again and reinstall it in the application (`npm install <same .tgz path>`). Prefer a tarball over `file:../path/to/doltlite-workspace` (a folder link): a linked folder resolves `@dolthub/doltlite` from the library's own `node_modules`, so your application could end up with two copies of the driver.
- `@dolthub/doltlite` is a **peer dependency** (exactly `0.51.15`, the version the library was verified with). The first time a workspace connection is opened, the library runs a self-test on the installed driver. A driver it cannot guard is refused with `UNSUPPORTED_DRIVER` and a message that says what to do.
- **Node `>=22.12.0`.** Node only: Bun is not supported, because the driver can crash it at random (`docs/BUN_CRASH.md` in the library's repository). Stock `better-sqlite3` and `bun:sqlite` have no version control and do not work.
- The package is **ESM-only** with no top-level `await`:
  - ESM: `import { Workspace } from "doltlite-workspace"`.
  - CommonJS on Node 22.12+: `require("doltlite-workspace")` works (Node 22 prints a harmless `ExperimentalWarning`); `await import(...)` never warns.
- Three entry points:
  - `doltlite-workspace`: the workspace, `createDatabase` and the housekeeping functions;
  - `doltlite-workspace/mapper`: the optional mapper (section 8), including `MapperError`;
  - `doltlite-workspace/hints`: optional, advisory conflict hints (section 13);
  - `doltlite-workspace/isolated`: runs database jobs in a child process, so that a crash of the driver does not end your application (section 7.11).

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
| `sandboxBranchName` | Use this exact sandbox name. Default: a generated name, the prefix and 8 characters from `a-z0-9` (`ws-k3f9a2xq`). A custom name must start with the prefix and be a valid branch name, else `INVALID_SANDBOX_NAME` (format below; check with `isValidSandboxName`). Needed to resume after a crash. |
| `sandboxPrefix` | Prefix of sandbox names (default `ws-`). Housekeeping and hints recognize workspace branches by it. |
| `busyTimeoutMs` | How long the library retries a busy database before giving up (default 5000). |
| `committer` | `{ name, email? }` recorded on every commit and merge commit. Set it: otherwise history says `doltlite`. |

### Workspace methods (all asynchronous unless marked)

| Call | Does | Returns |
|---|---|---|
| `attachInstance(id, path, { sourceBranch?, config?, resume? })` | Resolve the source branch, create the sandbox (or `resume` an existing one). Never creates a file; an empty file is `NOT_A_DOLTLITE_DATABASE`. Each file at most once per workspace (`INVALID_ARGUMENT`). | `Promise<void>` |
| `detachInstance(id, { discard? })` / `destroy({ discard? })` | Delete sandbox branch(es), close connections. Refuses with `UNMERGED_WORK` if work would be lost, unless `discard: true`. | `Promise<void>` |
| `close()` / `detachInstance(id, { keep: true })` | Close the connection(s) and **keep** the sandbox branch(es) with their saved commits and uncommitted changes. Nothing is checked or deleted, so it is safe at any time (also after a `partial` merge). Waits for in-flight attaches and calls. Resume later with the same `sandboxBranchName` and `attachInstance(…, { resume: true })` (7.4). `keep` with `discard` is `INVALID_ARGUMENT`; a failed `close` throws `WorkspaceOperationError` (operation `"close"`) and can be repeated. The workspace **remembers** what it closed: a later `destroy()` on it still checks those sandboxes (`UNMERGED_WORK` while they hold work) and `destroy({ discard: true })` deletes them; re-attaching the file (`resume: true`) takes it back as a live instance. | `Promise<void>` |
| `queryInstance(id, sql, params?)` | One read-only statement. | `Promise<unknown[]>` |
| `executeInstance(id, sql, params?)` | A write. One call is one atomic unit. | `Promise<{ changes, lastInsertRowid, rows? }>` |
| `executeBatch(id, [{ sql, params? }, …])` | Several statements, **each with its own parameters**, as one atomic unit (one transaction): any failure, guard refusal included, rolls back all of them. Each entry holds exactly one statement. An empty list does nothing. Also on `agentView()` and on a standalone `DoltLiteInstance` (`instance.executeBatch([...])`). | `Promise<{ changes, lastInsertRowid, results }>` |
| `describe()` | Sandbox name, prefix and the status of every instance. | `Promise<WorkspaceDescription>` |
| `listInstances()` | `{ id, instanceId, filePath, sandboxBranch, sourceBranch }` per instance. | `Promise<InstanceInfo[]>` |
| `status()` | Per instance: `uncommitted` tables, `unmergedCommits`, `behindSource`, `sourceDirty`, `ignoredChanges`, `sourceMissing` (someone deleted the source branch: nothing can merge; `destroy({ discard: true })` still works). | `Promise<InstanceStatus[]>` |
| `diff({ instanceId?, tables?, includeRows?, includeUncommitted?, limit?, offset?, format? })` | What each sandbox changed since it was copied from its source (changes others made to the source meanwhile are not listed) (`format: "patch"` gives SQL patches). Rows or patch statements are paged per table: `limit` (default 100) and `offset`; `stat` has the full counts. Not the mapper's `diff` (section 8). | `Promise<InstanceDiff[]>` |
| `log({ instanceId?, limit? })` | The sandbox's own commits. | `Promise<InstanceLog[]>` |
| `saveWork(message)` | Commit every sandbox (skips an unchanged one; safe to repeat). | `Promise<InstanceOutcome[]>` |
| `previewSync({ includeRows?, rowLimit? })` / `syncFromSource({ force?, resolutions?, conflicts? })` | Pull the source's committed changes into the sandboxes, all or nothing. `conflicts` (from `readConflicts`): refuse when anything else conflicts by now (7.9). | `Promise<MergePreview>` / `Promise<InstanceOutcome[]>` |
| `previewMerge({ includeRows?, rowLimit? })` / `mergeBack({ force?, resolutions?, validate?, validateTimeoutMs? })` | Merge every sandbox into its source, all or nothing. | `Promise<MergePreview>` / `Promise<InstanceOutcome[]>` |
| `agentView()` *(sync)* | A narrowed object to hand to an agent or untrusted code (section 13). | `AgentWorkspace` |
| `getInstance(id)` *(sync)* | The `DoltLiteInstance` of one attached file. Its `query`/`execute` behave exactly like `queryInstance`/`executeInstance` (guarded); version-control methods on it are refused and `close()` throws `INVALID_ARGUMENT` (end it with `detachInstance`). You rarely need it. | `DoltLiteInstance` |

Result shapes (all plain JSON):

- `ExecuteResult`: `{ changes, lastInsertRowid, rows? }` (`rows` when the statement returns rows, for example `RETURNING`).
- `BatchResult` (from `executeBatch`): `{ changes, lastInsertRowid, results }`, with one `BatchStatementResult` `{ changes, lastInsertRowid, rows? }` per statement (section 5).
- `InstanceInfo`: `{ id, instanceId, filePath, sandboxBranch, sourceBranch }` (`instanceId` equals `id`; it is the name every other result uses, so prefer it). `InstanceStatus` adds `uncommitted: { table_name, staged, status: "new table" | "modified" | "deleted" }[]`, `unmergedCommits`, `behindSource`, `sourceDirty`, `ignoredChanges`. `WorkspaceDescription`: `{ sandboxBranch, sandboxPrefix, instances: InstanceStatus[] }`.
- `InstanceDiff`: `{ instanceId, tables: [{ name, diffType, primaryKeyChanged?, uncommitted?, stat?, rows?, patch? }] }`. `stat` counts rows and cells (`rows_added`, `rows_deleted`, `rows_modified`, …). With `includeRows`, each row has `from_<col>` and `to_<col>` per column plus `diff_type` (`added`, `modified`, `removed`; the missing side is `null`). With `format: "patch"`, `patch` is a list of SQL statements (`UPDATE "p" SET "name"='z' WHERE "id"=1;`). Only changed tables are listed.
- `InstanceLog`: `{ instanceId, commits: LogCommit[] }` with `LogCommit` = `{ commit_hash, committer, email, date, message }` (all strings), newest first, the sandbox's own commits only.
- `InstanceOutcome` of `saveWork` for an unchanged sandbox: `{ status: "skipped", detail: "nothing to commit" }`.

`MergePreview` is `{ clean: boolean, instances: ConflictReport[] }`. A `ConflictReport` has `instanceId`, `sourceBranch`, `sandboxBranch`, `sourceDirty`, `dataConflicts: { table, count, rows? }[]`, `schemaConflicts: { table, description }[]` and `constraintViolations: { table, count, rows? }[]` (`rows` with `includeRows`, section 7.9). An `InstanceOutcome` is `{ instanceId, status: "succeeded" | "failed" | "skipped", detail?, commitHash?, error?: { message, retryable } }`. Everything the library builds itself is plain JSON.

### Other exports of `doltlite-workspace`

- `createDatabase(path, { schema?, commitMessage?, committer? })`: creates a new database file and returns its **canonical path** (section 12).
- `listSandboxes(path, { sourceBranch?, prefix? })`, `findSandbox(name, { id: path, ... }, options?)`, `deleteSandboxes(path, names, { sourceBranch?, prefix?, force? })`, `compactDatabase(path)`: housekeeping (section 7.8 and 12).
- `listDatabases(folder)`, `listBranches(path, { prefix? })`, `createBranch(path, name, { from, prefix? })`, `renameBranch(path, name, newName, { prefix? })`, `deleteBranch(path, name, { force?, prefix? })`, `compareRevisions(path, before, after, { tables?, includeRows?, limit?, offset? })`: database files, ordinary branches and comparisons, without a workspace (section 7.10).
- `readConflicts(ws, preview, direction?)`, `resolveConflicts(ws, conflicts, decisions, { validate?, validateTimeoutMs?, message? })`, `refusalOf(error)`: reading, resolving and classifying conflicts (section 7.9).
- `isValidSandboxName(name, prefix?)`, `GENERATED_SANDBOX_NAME`: the sandbox-name format (below).
- `setFaultHook(ws, hook)`: **for tests only**, injects a failure at a precise point of a merge (section 11).
- `new DoltLiteInstance(path, adapter, options?)` with `doltliteAdapter`: a **standalone, unguarded** connection to one file, for your own tooling (reading a real branch, verifying, simulating a colleague in tests). See the table below.
- `LibraryError` (has `code`), `WorkspaceOperationError` (has `operation`, `outcomes`, `reports`, `partial`, `problems`), `toJsonValue(value)`, `WORKSPACE_ALLOWED_DOLT_FUNCTIONS`, `WORKSPACE_AGENT_GUIDE`.
- Types: `WorkspaceOptions`, `LogCommit`, `MergeBackOptions`, `MergeValidationView`, `MergeValidator`, `ResolutionPlan`, `MergePreview`, `ConflictReport`, `InstanceOutcome`, `AgentWorkspace`, and the others named in the tables above.

### The sandbox-name format

- A custom name must start with the prefix (`ws-` by default) and be a valid branch name: no spaces or control characters, none of `:?[\^~*`, no `..`, no `@{`, no leading or trailing `/`, no trailing `.`, no part between slashes that starts with `.` or ends in `.lock`, not 40 hex characters.
- `isValidSandboxName(name, prefix = "ws-")` applies exactly the rules of `new Workspace({ sandboxBranchName })`, returns `false` for anything else (also a value that is not a string) and never throws. Use it to validate a stored name. It accepts the prefix alone (`ws-`), as the constructor does.
- DoltLite can still refuse an accepted name when the first file is attached (`INVALID_SANDBOX_NAME`, nothing changed), for example a name with non-ASCII characters or with `//`. Use ASCII names.
- `GENERATED_SANDBOX_NAME` (`/^ws-[a-z0-9]{8}$/`) matches the names generated with the **default** prefix. It does not match custom names or names with another prefix: do not use it to validate those.

### Standalone `DoltLiteInstance` (your own tooling, no sandbox, no guard)

```ts
import { DoltLiteInstance, doltliteAdapter } from "doltlite-workspace";
const db = new DoltLiteInstance("./data/crm.db", doltliteAdapter, { branch: "main", committer: { name: "Tool", email: "tool@example.invalid" } });
```

| Option / method | Meaning |
|---|---|
| `branch` | The branch this connection works on (default: the database's default branch, normally `main`). |
| `committer` | `{ name, email? }` recorded by `commit()`. Without it history says `doltlite`. |
| `busyTimeoutMs` | As for a workspace (default 5000). |
| `query(sql, params?)` / `execute(sql, params?)` | As in a workspace, but **unguarded**: `dolt_*` functions are allowed (`SELECT dolt_commit('-Am', ?, '--author', 'Name <mail>')` works). |
| `add(pathspec?)` | Stage changes (no argument: everything). |
| `commit(message)` | Commit what is staged on this connection's branch; returns the commit hash. Call `add()` first. |
| `branch(name, startPoint?)` / `checkout(name)` / `currentBranch()` | Create a branch, switch this connection to another branch, read the current one. |
| `merge(branch)` | Merge a branch into the current one. On success it is committed at once (a fast-forward when possible) and returns `{ success: true }`; on conflict it rolls back and returns `{ success: false, conflicts }`. |
| `status()` | Uncommitted changes on this connection's branch (`[]` when clean). Uncommitted changes are stored in the file: they survive `close()` and the death of the process, and any later connection on that branch sees them (and can `add()` + `commit()` them). That is how a crashed writer leaves a source branch dirty. |
| `close()` | Always call it (in `finally`); on Windows an open file cannot be deleted. |

It writes **real branches directly**: use it for maintenance, verification and tests, never for application work (that is what a workspace is for), and never hand it to untrusted code.

### Choosing the source branch

A source branch other than `main` (a `staging` branch that a person promotes later) must exist first; create it with `await createBranch(path, "staging", { from: "main" })` (section 7.10). Resolution order, strict: `attachInstance(…, { sourceBranch })`, then `attachInstance(…, { config: { defaultSourceBranch } })`, then `new Workspace({ defaultSourceBranch })`. If none gives a name: `NO_SOURCE_BRANCH`. A branch that does not exist: `SOURCE_BRANCH_MISSING`. A sandbox starts at the source's **committed** tip; uncommitted edits on the source are not included.

---

## 5. Reading and writing in a sandbox

- **`queryInstance`** accepts exactly one statement and runs it read-only. Rows come back as plain objects.
- **`executeInstance`** with one statement and `params` runs it atomically. With several statements in one string (no parameters allowed) they run in one transaction; if one fails the whole string is rolled back.
- **`executeBatch`** runs several statements with parameters atomically: `await ws.executeBatch("orders", [{ sql: "INSERT INTO orders(id, customer_id, status) VALUES (?, ?, 'new')", params: [7, "cust-0001"] }, { sql: "INSERT INTO order_lines(order_id, line_no, qty) VALUES (?, 1, ?)", params: [7, 2] }])`. Use it for one logical change that needs several statements, so a crash or an error can never leave half of it in the sandbox. With the mapper: `const stmts = toSql(order(change, mappings))`, then one `executeBatch` per database with that database's statements, in order (statements of different databases cannot share a transaction; the merge is still all or nothing).
- **What `executeBatch` returns:** `results` has one entry per statement, in order; `changes` is their sum and `lastInsertRowid` the last one.
  - `rows` is there exactly when the statement returns columns (`RETURNING`, `SELECT`), and is `[]` when no row matched. The values are those of `executeInstance`: an integer beyond 2^53 is a `bigint` and a BLOB a `Uint8Array` (`toJsonValue` makes them JSON-safe).
  - `changes` counts every row the statement inserted, updated or deleted, **those changed by its triggers and foreign-key actions included** (a `SELECT`: 0). `executeInstance` does not count those for a statement that returns no columns, so the two numbers can differ.
  - `lastInsertRowid` is the connection's last inserted rowid after the statement. A statement that inserts nothing keeps the one from before, which can be from an earlier call: read it only after an insert, or use `RETURNING`.
  - If any statement fails, the call throws: there are no results and nothing is kept, also not of the `RETURNING` statements before it.

  ```ts
  const { results } = await ws.executeBatch("orders", [
    { sql: "INSERT INTO orders(customer_id, status) VALUES (?, 'new') RETURNING id", params: ["cust-0001"] }
  ]);
  const [{ id }] = results[0]!.rows as [{ id: number }];
  ```
- **There is no `BEGIN`/`COMMIT` across calls** (`TRANSACTION_CONTROL_NOT_ALLOWED`). The whole sandbox is your transaction: it is merged all or nothing, and a failed sequence is simply discarded.
- **Writes change the working set, not history.** They become history at `saveWork`.
- **Always pass values as `params`**, never build SQL from data. DDL is ordinary SQL too (`CREATE TABLE`, `CREATE VIEW`, `ALTER`): in a sandbox it is saved and merged like data.
- **Parallel calls are safe.** `Promise.all` over calls on one workspace works: calls on one database are queued, and writers to one file are serialized. Await every call before `destroy`.
- **After `mergeBack` the workspace stays usable.** The sandbox still exists; keep working and call `saveWork` and `mergeBack` again. `status()` then shows `behindSource > 0` (the merge commit is on the source only), which is harmless; `syncFromSource()` brings it in if you want a clean picture.
- **Values:** results use `number`, `string`, `null`, `Uint8Array` (BLOBs; in Node a `Buffer`, which is a `Uint8Array`) and `bigint` only for integers outside the safe range (`9007199254740993n`; pass a `bigint` parameter to write one exactly). **Parameters** are positional and must be `null`, a number (not `NaN`), a string, a boolean (0/1), a `bigint` within 64 bits, or a `Uint8Array`/typed array; anything else (`undefined`, `Date`, objects, a too-large `bigint`) is `INVALID_ARGUMENT`, and so is a parameter count that does not match the statement. Convert dates yourself (`toISOString()`). `lastInsertRowid` is a number, or a decimal string if out of range. Everything the library builds (outcomes, reports, status, diffs) is JSON-safe; `toJsonValue(rows)` applies the same encoding (bigint to decimal string, BLOB to `{ "$base64": "…" }`).
- **What the guard refuses** (`NOT_ALLOWED_IN_WORKSPACE`):
  - `dolt_*` functions other than the read-only allowlist `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`;
  - writes to `dolt_nonlocal_tables` and to the per-table `dolt_workspace_<table>`, `dolt_conflicts_<table>` and `dolt_constraint_violations_<table>` tables;
  - `ATTACH`, `DETACH` and `VACUUM`;
  - `TEMP` tables, views and triggers (they would outlive the call on the connection the host shares with an agent and shadow real tables): create a real table instead;
  - pragmas outside an allowlist: reading common settings (`PRAGMA foreign_keys`, `user_version`, …) and the schema pragmas with an argument (`table_info(t)`, `table_xinfo`, `index_list`, `index_info`, `foreign_key_list`, `foreign_key_check`, `integrity_check`, `table_list`) is fine, and `foreign_keys` / `defer_foreign_keys` may be assigned (put back after the call). Everything else is refused, including `database_list` and process-wide settings.
  - any of these `dolt_*` functions inside a trigger, a view, a default or a check, because it would run later on other connections, also after the merge;
  - `dolt_diff_stat` and `dolt_diff_summary` without arguments (they mean the row changes of a table called `stat` or `summary`, which DoltLite cannot read safely).
  Reading system tables and table-valued functions (`dolt_log`, `dolt_status`, `dolt_diff`, `dolt_branches`) is allowed. `CREATE TRIGGER … BEGIN … END` is fine. `dolt_docs`, `dolt_ignore` and `dolt_tests` are writable like ordinary tables: note that a pattern added to `dolt_ignore` stops matching tables from being saved; `status()` then shows `ignoredChanges: true` and `destroy` refuses with `UNMERGED_WORK`, so such content is never lost silently.
- **Not supported:** in-memory databases (`UNSUPPORTED_DATABASE`), plain SQLite files (`NOT_A_DOLTLITE_DATABASE`), `file:` URIs, remotes and credentials (use a standalone `DoltLiteInstance`), databases using `dolt_nonlocal_tables`.

---

## 6. Save, sync, preview, merge back

The normal sequence:

1. **`saveWork(message)`**: commits every sandbox. Tables matched by the database's `dolt_ignore` are never committed.
2. *(optional)* **`previewSync()` then `syncFromSource()`**: bring other people's committed work into your sandbox first. The sandbox must be saved (`UNSAVED_WORK`). A dirty source does not stop a sync (only committed work is brought in); it stops `previewMerge` and `mergeBack`.
3. *(optional)* **`previewMerge({ includeRows?, rowLimit? })`**: what `mergeBack` would do, changing nothing. Use it in review flows; automated flows can call `mergeBack` directly and catch its error, since it runs the same checks.
4. **`mergeBack({ force?, resolutions?, validate? })`**: locks every file, checks every instance, prepares each merge in an open transaction, runs your `validate` hook on the merged data, and only if every instance is clean commits them one after the other. Any conflict, schema conflict, constraint violation or validation problem rolls back all of them and throws `WorkspaceOperationError`; nothing is committed anywhere. **`mergeBack` never deletes the sandboxes.**
5. **`destroy()`** when done.

Every successful `saveWork` adds a commit to the sandbox and every `mergeBack` adds a merge commit (message `Merge <sandbox> into <source>`) to the source branch, permanently. Write meaningful `saveWork` messages: they are your audit trail (read them with `log()` before merging, or `dolt_log` later).

**Refusals throw; they are not a preview result.** `previewMerge` and `mergeBack` throw `LibraryError` with `UNSAVED_WORK` (a sandbox has uncommitted changes: call `saveWork`) or `SOURCE_DIRTY` (someone left uncommitted changes on a source branch; the merge would silently include their unfinished work, so they must commit or discard it first). Both name the instances. Previews take the same write locks as the real call for their length: see below.

**How long a preview blocks others.** `previewMerge` and `previewSync` run the real merge and roll it back, because DoltLite has no read-only way to compute conflicts. Until the preview ends, nobody else can write to those files (reading is not affected). Measured on one Windows PC, one file with small rows:

| Rows changed in the sandbox | 100 | 10,000 |
|---|---|---|
| the source changed 10 other rows | 1 to 2 ms | 1 to 2 ms |
| the source changed the same rows, other columns | 2 ms | 24 to 30 ms |
| every row conflicts | 2 to 5 ms | 47 to 51 ms |

With several files, all of them stay locked until the last one is done. So call a preview when a person or a rule needs the answer, not on a timer.

**When a preview has to wait itself.** If someone else holds a file, the preview waits up to `busyTimeoutMs` (default 5000). After that it throws a `WorkspaceOperationError` whose `outcomes[].error.retryable` is `true` for the busy file. Nothing has changed, and you can catch it and decide: try again (`retrying`, at the end of this section), or tell the user:

```ts
try {
  const preview = await ws.previewMerge();
  // ...show it...
} catch (error) {
  const busy = error instanceof WorkspaceOperationError && error.outcomes.some((o) => o.error?.retryable);
  if (!busy) throw error;
  // someone else is writing right now: "Try again in a moment"
}
```

**What counts as a conflict.** DoltLite merges **cell by cell** (one column of one row), comparing both sides with their common ancestor:

| Your sandbox | The source (a peer, since you started) | Result |
|---|---|---|
| changed column A of a row | changed column B of the same row | **clean**: the merged row has both changes |
| changed a column to X | changed the same column to X | clean |
| changed a column to X | changed the same column to Y | **data conflict** on that row |
| changed (or deleted) a row | deleted (or changed) the same row | **data conflict** (one side `removed`) |
| deleted a row | deleted the same row | clean |
| inserted a row with key K | inserted a row with key K and different values | **data conflict** (both sides `added`) |
| inserted a row | inserted the identical row (same key, same values) | clean |
| inserted a row | inserted a different row, and together they break a `UNIQUE` (or other) constraint | **constraint violation** (`constraintViolations`, no rows; see 7.9) |
| changed the schema of a table | changed it differently | **schema conflict** (`schemaConflicts`; cannot be resolved by a plan) |
| dropped a column | changed a value in that column | **schema conflict** (the description says which column) |
| inserted a row into a table **without** a primary key | inserted the identical row | clean, and the table holds **two** copies (keyless tables are bags) |

A conflict blocks the whole `mergeBack` (every database), so nothing lands until it is resolved. Rules **between** rows or databases that no single cell shows (an order pointing to a customer a peer deleted) are not conflicts for DoltLite at all: that is what `validate` is for (below).

**Seeing conflicting rows.** `previewMerge({ includeRows: true, rowLimit: 20 })` adds up to `rowLimit` rows (default 100) per conflicting table to `dataConflicts[].rows`; compare `rows.length` with `count` to know whether you saw them all. The `reports` of a refused `mergeBack` have counts only: call `previewMerge({ includeRows: true })` to get the rows. Each row has, per column `c`, `base_c` (the common ancestor), `our_c`, `their_c`, plus `our_diff_type` and `their_diff_type` (`added`, `modified`, `removed`), plus two bookkeeping columns you can ignore (`from_root_ish`, `dolt_conflict_id`). A side that `removed` the row has `null` in all its columns; when both sides `added` it, every `base_c` is `null`. Values are JSON-encoded like everything else (section 5). **In a merge-back preview, `our_*` is the source branch and `their_*` is your sandbox; in a sync preview it is the reverse.** Resolutions always say `"sandbox"` or `"source"`, and the `readConflicts` helper in 7.9 turns rows into orientation-free records.

**Resolving conflicts with a plan.** Pass a plan when "this side wins" is the right answer:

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

Rows not named follow their table's choice, then the instance `default`, then `force`. A table name that does not exist is `INVALID_ARGUMENT` (with a hint when only the case differs). Row-level resolution writes the real table on the branch merged into, so its triggers fire; a trigger the merge **brings in** (not there before) makes the resolution refuse with `NOT_ALLOWED_IN_WORKSPACE` unless you reviewed it and pass `allowNewTriggers: true` in that instance's plan. `force: true` makes the sandbox win on conflicting tables and rows **only** (non-conflicting changes on the source are kept); it cannot fix schema conflicts, a changed primary key or constraint violations. `syncFromSource` takes the same `resolutions` (and `force`), with the same meaning of `"sandbox"` and `"source"`.

**A plan picks whole rows.** Taking `"sandbox"` for a conflicting row writes your entire version of that row, so a change the peer made to **another column of the same row** is lost (and taking `"source"` drops your other columns of that row). Example: you set a price, the peer set the same price differently *and* renamed the product; `take: "sandbox"` keeps your price and silently reverts the name. When columns matter, or the answer is neither side (a third value, a re-numbered key, a merged record), resolve in your own objects instead: 7.9.

**Your own rules, checked at the last moment: `validate`.** `mergeBack({ validate })` calls your function after every instance is prepared and before anything is committed, while every file is still locked. It reads each database **as it will be after the merge** through `view.query(instanceId, sql, params?)` (one read-only, guarded statement per call). Read only through the view: a workspace call from inside `validate` that needs a locked file (`executeInstance`, `saveWork`, `previewMerge`, `mergeBack`, `destroy`) fails at once with `INVALID_ARGUMENT`. Return a list of problems (or throw) and every instance is rolled back:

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

**A time limit: `validateTimeoutMs`.** Every file stays locked while `validate` runs, so one that never finishes blocks every writer. `mergeBack({ validate, validateTimeoutMs: 10_000 })` aborts the merge when the limit passes: every file is rolled back and unlocked, no file has changed, and the call throws `WorkspaceOperationError` with `timedOut: true` (`refusalOf(error)` is `"timeout"`, not `"rules"` or `"conflicts"`). The same call can be tried again. Whatever the late `validate` returns or throws is ignored, its `view` is closed, and its calls that need one of the locked files fail with `INVALID_ARGUMENT`. The limit is a whole number of milliseconds from 1; without it there is no limit. **What it cannot do:** it does not stop your function, which keeps running until it ends by itself (stop your own fetches and timers), and it cannot interrupt code that blocks the JavaScript thread (an endless loop, one huge query): the timer runs on that same thread, so the merge is aborted only when the thread is free again. For that, run the merge in a separate process that you can end.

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

**A `partial` merge stays unfinished until a repeated call succeeds.** The repeated call skips the files that are done. If it fails again, its error therefore has `partial: false`, although the files still differ. Remember that the first one was partial, and do not discard. The `attempt` function in the README ("Handling failures in your application", also `examples/always-on/failures.ts` in the repository) does this, and answers every other error too.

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

A preview locks the files for a moment, and can itself fail because someone else is writing (`retryable`, section 6): catch that and offer to try again. `diff`, `status`, `log` and `describe` are read-only; build review screens, audit trails and dry-run modes on them. The source can still move between the preview and `mergeBack`; `mergeBack` re-checks everything and refuses if needed.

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

- The fixed name is the prefix and your own characters, for example `ws-job-4711`; when you load it from storage, check it with `isValidSandboxName` (section 4, [The sandbox-name format](#the-sandbox-name-format)).
- Store the job (with its **fixed sandbox name** and source branch) **before** the first attach; a different name or source branch on resume could merge into the wrong branch.
- Make `work` idempotent: write absolute values (`UPDATE … SET qty = 5`), use `INSERT … ON CONFLICT DO UPDATE` or check-then-insert, or start from a clean sandbox (if the job is still `started`, `destroy({ discard: true })` the resumed sandbox first and re-attach fresh, so the work never runs twice on top of itself).
- `mergeBack` and `syncFromSource` are idempotent: already-merged files are reported as `skipped`.
- A missing sandbox for a job in state `merged` means it was already destroyed: just mark the job `done`.
- **A planned stop** (shutdown, deploy, a job paused for a person's answer, a test that restarts in the same process): `saveWork` if you want a checkpoint, then **`await ws.close()`**. It closes the connections (so the files can be moved or deleted, also on Windows) and keeps every sandbox and its uncommitted changes; never use `destroy` here. The next run resumes exactly as after a kill (below). `close` is also the right way to stop after a `partial` merge: the next run's `mergeBack()` finishes it.
- **After a hard kill** (no `destroy`, no `finally`): the restart attaches with the same name, gets `SANDBOX_EXISTS`, and resumes with `resume: true`. The resumed sandbox holds the saved commits **and the unsaved edits** of the killed run (`status()` lists them in `uncommitted`); decide whether to `saveWork` them (when your step is idempotent) or to start the step again from a clean sandbox. The lock sidecar `.<name>.db-lock` is left next to the file; leave it alone, it does not block reopening.
- **Detecting a crash inside a step.** Write the job state only after the `saveWork` that completes a step. On resume, compare the job record with `status()`: stored decisions for a step whose state was not reached, plus `behindSource === 0`, means the sync of that step already happened (re-compose and re-apply the stored decisions: they set absolute values); `behindSource > 0` means it did not (redo the step from the sync).
- A job that **asks questions** (conflict decisions, approvals, 7.9) stores every answer in the job record as soon as it has it (they are JSON), together with the state it reached ("constraints fixed", "conflicts resolved and saved"). A resumed job reuses the stored answers instead of asking again; its saved work is already in the resumed sandbox, so it continues with the next merge attempt. A change set you persisted (`serializeChangeSet`) can be kept in the same record as the audit trail.

### 7.5 Keeping up with others: sync first

If other processes or people merge into the same source while you work, call `previewSync()` then `syncFromSource()` (after `saveWork`) to bring their committed work into your sandbox, so conflicts surface early and on your terms. A sync with conflicts is refused like a merge (nothing changes) unless you pass `resolutions` or `force`; 7.9 shows how to resolve them in your objects. After a sync, re-read before you diff objects again.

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
- `compactDatabase` **needs the file to itself**: run it when nothing else is attached. It refuses with `FILE_IN_USE` (changing nothing) while **this process** has any connection open on the file (a workspace, a standalone instance), on every platform. Connections of **other processes** cannot be seen: on Windows `dolt_gc` then fails on its own (the file is locked), but on Linux and macOS it would run under their feet, so make sure no other process has the file open (a maintenance window, or at startup before any process attaches).
- **One sandbox across several files: `findSandbox(name, { id: path, ... })`.** It answers, per file, whether that sandbox exists there and with what work (`{ id, sandbox?: SandboxInfo, error?: { code, message } }`), in the order given; a file that cannot be read (damaged, missing) is reported in its own `error` instead of stopping the others. Use it to adopt a leftover sandbox (attach those files with its name and `resume: true`) or to check where a recorded session still has work:

  ```ts
  const where = await findSandbox("ws-1a2b3c4d", { products: "./data/products.db", orders: "./data/orders.db" });
  const filesWithIt = where.filter((w) => w.sandbox !== undefined).map((w) => w.id);
  ```

### 7.9 Conflicts resolved in your own objects, then merged cleanly

When a peer changed the same data, a plan (section 6) can only say "this side wins" for whole rows. Applications usually need more: show the conflict to a person or an LLM, keep my price but their name, pick a third value, re-number a new record, merge two duplicates. The recipe below does that in your domain objects and ends with a `mergeBack` that is **clean**, so no plan is needed at all.

**The idea (a rebase):**

1. `mergeBack` (or `previewMerge`) says there are conflicts. Read the conflicting rows with `previewMerge({ includeRows: true })` and turn them into orientation-free records (`readConflicts`, below).
2. Present them and collect a **decision** per conflict (a console prompt, a review screen, an LLM, a rule). The records are plain JSON.
3. `syncFromSource({ conflicts, resolutions: { <every instance>: { default: "source" } } })`: the sandbox now holds the source's current data, plus all your work that did not conflict, plus the **source's** version of each conflicting row.
4. **Re-read** the sandbox and build **fresh** objects and a fresh snapshot (your old objects and snapshot describe the state before the sync; diffing them now would revert the peer's other changes).
5. Apply each decision to the fresh objects with your own domain code.
6. Write the difference (the mapper's `diff` → `order` → `toSql`, or your own SQL), `saveWork`, and `mergeBack` again. Because the sandbox now contains everything on the source, this merge is clean, unless someone changed the source **again** in between: then loop (with a limit).

**Reading conflicts: `readConflicts(ws, preview, direction?)`.** The library turns preview rows into orientation-free records (it hides `our_`/`their_`, and reads each table's primary key itself). `direction` is `"merge"` (default) for a `previewMerge`, `"sync"` for a `previewSync`. Every conflicting row must be in the preview (`includeRows: true`, a large enough `rowLimit`; `INVALID_ARGUMENT` otherwise).

```ts
import { readConflicts, resolveConflicts, refusalOf, type RowConflict, type ConflictDecision } from "doltlite-workspace";

const conflicts: RowConflict[] = await readConflicts(ws, await ws.previewMerge({ includeRows: true, rowLimit: 1000 }));
// each RowConflict:
//   conflictId: "catalog/products/{\"id\":3}"         stable, quoted by decisions
//   instanceId, table, key (primary-key values), kind: "both-modified" | "sandbox-deleted-source-modified" | "sandbox-modified-source-deleted" | "both-added"
//   base / sandbox / source: the three versions (null: deleted there, or for base: both added)
//   sandboxChange / sourceChange: "added" | "modified" | "removed"
//   columns: only the differing columns, each { column, base, sandbox, source, sandboxChanged, sourceChanged, conflicting, defaultChoice }
//            defaultChoice is the side that changed it alone, or null when both did (a decision is required)
//   allowedResolutions: ["sandbox", "source", "columns"] (no "columns" when a side deleted the row)
//   wholeRowLoses: { sandbox: [...], source: [...] }: the columns a whole-row choice would undo (the pitfall of section 6)
```

**Resolving without writing the loop yourself: `resolveConflicts(ws, conflicts, decisions, { validate?, message? })`.** When every answer is "my row", "their row" or "per column, mine or theirs", the library does it for you. In **one transaction per database**, with every file locked, it merges the source into the sandbox, checks that what conflicts now is exactly what `conflicts` describes, writes the decisions, checks every constraint again and commits (the decisions become the commit message: the audit trail). Then it calls `mergeBack` with your `validate`. Until that first commit nothing has changed in any database, whatever goes wrong. Decisions are JSON and are checked strictly first (exactly one per conflict, an allowed `take`, only differing columns, a choice for every column changed on both sides, no extra properties), so they may come from a UI or an LLM. A column not named follows its `defaultChoice`, so a change the other side made to another column of the same row is kept.

**A decision holds only for the versions it was made on.** If the source or the sandbox changed since `readConflicts` (a decided row changed again, a new conflict appeared, one is gone), the call throws `WorkspaceOperationError` with `conflictsChanged: true` (`refusalOf` returns `"conflicts"`) and changes nothing: read the conflicts again and decide again. If nothing conflicts any more, `resolveConflicts(ws, [], [])` simply merges.

```ts
const decisions: ConflictDecision[] = [
  { conflictId: 'catalog/products/{"id":3}', take: "columns", columns: { price_cents: "sandbox" } },   // my price, their name
  { conflictId: 'crm/customers/{"id":"cust-0006"}', take: "source" }
];
await resolveConflicts(ws, conflicts, decisions, { validate });   // conflictsChanged: true if the source moved: read again
```

Use the loop below instead when an answer is neither side (a third value, a re-numbered key, merged duplicates) or must go through your domain objects.

Values in a `RowConflict` are **JSON-encoded** like every preview row (a big integer is a decimal string, a BLOB `{ "$base64": … }`): decode them (`BigInt(s)`, `Buffer.from(b64, "base64")`) in your `setColumn` for such columns. A record with `conflicting: true` columns is "both changed the same cell"; `sandbox === null` or `source === null` is "one side deleted, the other changed"; `sandboxChange === "added" && sourceChange === "added"` is "both created the same key". Columns where only one side changed are listed too (with `conflicting: false`): the source's version keeps the source's ones, and **yours must be re-applied** if you keep your side, because step 3 replaced the whole row.

**Always pass `conflicts` to that sync.** Without it, `default: "source"` also settles conflicts that appeared after you read them, and your edits to those rows are lost without a question.

**The loop**, here with the products of the first mapping in 8.C (`Product`, `Money`, the `catalog` mapping; any domain works the same way):

```ts
import { compose, diff, order, toSql } from "doltlite-workspace/mapper";

export type Decision = { take: "mine" } | { take: "theirs" } | { take: "values"; values: Record<string, unknown> };
export type Decide = (conflicts: RowConflict[]) => Promise<Decision[]>;   // one decision per conflict, same order

const blockedByConflicts = (e: unknown): e is WorkspaceOperationError =>
  e instanceof WorkspaceOperationError && !e.partial && e.problems.length === 0 && e.reports.some((r) => r.dataConflicts.length > 0);

/** Your domain code: one column of the products table -> the object. */
function setColumn(p: Product, column: string, value: unknown): void {
  if (column === "name") p.name = String(value);
  else if (column === "price_cents") p.price = Money.cents(Number(value));
  else if (column === "active") p.active = Number(value) === 1;
}

/** Apply one decision to the fresh objects (they hold the source's version of the row, or nothing if the source deleted it). */
function applyDecision(products: Product[], c: RowConflict, d: Decision): void {
  if (d.take === "theirs") return;                                  // the sandbox already holds the source's version
  const id = Number(c.key.id);
  let p = products.find((x) => x.id === id);
  if (d.take === "mine" && c.sandbox === null) {                    // you deleted it: delete it again
    if (p !== undefined) products.splice(products.indexOf(p), 1);
    return;
  }
  if (p === undefined) {                                            // the source deleted it: bring your version back
    const from = (c.sandbox ?? c.base) as Record<string, unknown>;
    p = new Product(id, String(from.name), Money.cents(Number(from.price_cents)), Number(from.active) === 1);
    products.push(p);
  }
  if (d.take === "mine") {
    for (const col of c.columns) if (col.sandboxChanged) setColumn(p, col.column, col.sandbox);   // every column YOU changed
  } else {
    for (const [column, value] of Object.entries(d.values)) setColumn(p, column, value);                         // a third value
  }
}

export async function mergeResolvingInObjects(ws: Workspace, decide: Decide, attempts = 3): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try { await ws.mergeBack(); return; }
    catch (error) { if (!blockedByConflicts(error) || attempt >= attempts) throw error; }

    const preview = await ws.previewMerge({ includeRows: true, rowLimit: 1000 });             // 1. what conflicts
    const conflicts = await readConflicts(ws, preview, "merge");
    const decisions = await decide(conflicts);                                                // 2. ask

    try {
      await ws.syncFromSource({                                                               // 3. take the source in
        conflicts,                                                                            //    refused if anything else conflicts by now
        resolutions: Object.fromEntries(preview.instances.map((r) => [r.instanceId, { default: "source" as const }]))
      });
    } catch (error) {
      if (error instanceof WorkspaceOperationError && error.conflictsChanged && attempt < attempts) continue;   // read and ask again
      throw error;
    }

    const rows = (await ws.queryInstance("catalog", "SELECT id, name, price_cents, active FROM products")) as Record<string, unknown>[];
    const { roots, snapshot } = compose<{ product: Product[] }>(catalog, { products: rows });  // 4. fresh objects

    conflicts.forEach((c, i) => applyDecision(roots.product, c, decisions[i] ?? { take: "theirs" }));   // 5. decide in objects

    for (const s of toSql(order(diff(catalog, snapshot, roots), [catalog]))) await ws.executeInstance(s.db, s.sql, s.params);
    await ws.saveWork(`resolve ${conflicts.length} merge conflict(s)`);                       // 6. save; the loop merges again
  }
}
```

Showing the conflicts can be as simple as printing them (`decide` is where a console prompt, a UI or an LLM call goes):

```ts
const decideOnConsole: Decide = async (conflicts) => {
  for (const c of conflicts) {
    console.log(`${c.instanceId}.${c.table} ${JSON.stringify(c.key)}: you ${c.sandboxChange}, the source ${c.sourceChange}`);
    for (const col of c.columns) console.log(`  ${col.column}: base=${JSON.stringify(col.base)} yours=${JSON.stringify(col.sandbox)} theirs=${JSON.stringify(col.source)}${col.conflicting ? "  <- both changed" : ""}`);
  }
  return conflicts.map(() => ({ take: "mine" }));   // replace with real answers
};
```

**Telling refusals apart: `refusalOf(error)`.** A refused `mergeBack` can need different treatments; classify it first. It returns `"partial"` (finish with `mergeBack()`, never discard), `"timeout"` (your `validate` ran past `validateTimeoutMs`: try again), `"rules"` (your `validate` said no: `error.problems`), `"constraints"` (fix these first: they also block a sync), `"schema"`, `"conflicts"` or `"other"` (not a `WorkspaceOperationError`):

```ts
try { await ws.mergeBack({ validate }); }
catch (error) {
  switch (refusalOf(error)) {
    case "partial": /* call mergeBack() again */ break;
    case "conflicts": /* readConflicts, decide, resolveConflicts */ break;
    case "constraints": /* previewMerge({ includeRows: true }): constraintViolations[].rows; fix, save, merge */ break;
    case "rules": /* sync, fix the data, save, merge */ break;
    default: throw error;
  }
}
```

**Notes**

- **The loop above is the one-graph shape.** With several databases and graphs: classify each refusal (`refusalOf`), handle `constraints` first, then `conflicts`, then `rules`; keep one decision type per question kind (for example `mine | theirs | values` for conflicts, `rename | adopt` for a duplicate, `substitute | remove | restore` for a broken rule); and in step 4 re-compose every graph.
- **Policies and questions together:** step 3's plan may also answer some conflicts by rule, without asking. Example: stock counts from the warehouse scanners always win: `{ inventory: { default: "source", tables: { stock: "sandbox" } } }` keeps your whole `stock` rows (whole rows, see section 6), so leave those conflicts out of the questions and report them as "resolved by policy". `force: true` on `mergeBack` is the blunt version: your sandbox wins every conflicting row of every table.
- **`SOURCE_DIRTY`** is not a conflict: someone left uncommitted edits on the source branch (`status()` shows `sourceDirty: true`). Report it and retry later (their owner must commit or discard them); never work around it.
- **Detect early instead:** after `saveWork`, `previewSync({ includeRows: true })` shows the same conflicts before you try to merge (`await readConflicts(ws, preview, "sync")`). Step 3 onwards is identical.
- **Several databases and graphs:** step 3 syncs every instance at once (all or nothing); in step 4 re-read and re-compose **every** graph whose rows may have changed, and route each conflict to the graph that owns its table (`c.instanceId`, `c.table`).
- **Children and new records:** when a peer took the key of a record you created (both `added`), the usual answer is to give **yours a new key** in step 5 (after the sync, `ctx.nextInt` sees the peer's row) and keep both; when you re-key a parent, its children follow (their foreign keys are filled from the parent). Check whether any of your child rows ended up under the peer's record after step 3 and move or delete them.
- **Constraint violations** (`report.constraintViolations`, for example both sides created the same `sku` under different ids) are not data conflicts (no `readConflicts` records) and **also block `syncFromSource`** (`previewSync` still works and reports them, `clean: false`, without throwing), so fix them first, in the current sandbox. `previewMerge({ includeRows: true })` lists the violating rows of the merged data in `constraintViolations[].rows`: each row with its columns plus `violation_type` (for example `"unique index"`) and `violation_info` (JSON naming the columns, for example `{"Columns": ["sku"], ...}`); both clashing rows are listed. To tell yours from theirs, compare with the source's current rows, read from inside the sandbox with DoltLite's table function `dolt_at_<table>(branch)` (read-only, allowed by the guard, also through an agent view). Re-read the sandbox and compose fresh objects (your earlier work is already written there), change them, write the difference, `saveWork`, then merge (or run the data-conflict loop). Two usual answers: **rename yours** (a new `sku`), or **adopt theirs**: remove your record, add an object holding an **exact copy** of their row (read with `dolt_at_<table>`; identical inserts on both sides merge cleanly), and point your references (children, links, rows in other databases) at its key:

  ```ts
  const theirs = (await ws.queryInstance("catalog", "SELECT id, sku FROM dolt_at_products(?)", [report.sourceBranch])) as { id: number; sku: string }[];
  const clash = mine.filter((p) => theirs.some((t) => t.sku === p.sku && t.id !== p.id));   // your new products whose sku the source took
  ```
- **Rules between databases** (`problems` from `validate`): there is no row conflict to read. `syncFromSource()` (clean), re-read, fix the objects (point the order at another customer, restore the record), write, save, merge.
- **Decisions are data.** Log them with the conflicts (they are JSON) as the audit trail of who decided what, and write a `saveWork` message that says so.
- **Giving up** is always possible: `destroy({ discard: true })` and the real data never saw your work.

### 7.10 Database files and long-lived branches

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

- **`listDatabases(folder)`** looks only in that folder, not in subfolders. Text files, stock SQLite files, empty files, lock files and compaction's temporary files (`<name>-gc-tmp`) are left out. A copy of a file that was cut short can still open as an older state and be listed: copy a database only when nothing has it open. A damaged database or an unreadable file is in `problems` and hides nothing. It changes nothing in the folder (on Linux and macOS it checks a database that is not in use through a hard link, or a copy, in the temporary folder, because DoltLite would create a lock file next to it).
- **`listBranches(file, { prefix? })`** works while workspaces have the file attached. A sandbox made by this version is recognized whatever its prefix; one made by an older version only by `prefix` (default `ws-`).
- **`createBranch`** starts at the *committed* tip: uncommitted edits of `from` are not copied. Names are ASCII; upper and lower case count as the same name.
- **`renameBranch`** keeps commits, data and uncommitted edits. A connection of yours that is parked on the old name can still read, but its writes fail: close it first.
- **`deleteBranch`** refuses with `UNMERGED_WORK` when the branch has uncommitted edits or commits that no other ordinary branch has. `force: true` deletes it anyway.
- **What is protected, also with `force`:** `main` and the default branch (`BRANCH_PROTECTED`), sandboxes (`SANDBOX_NOT_ALLOWED`), and a branch that live sandboxes were made from (`BRANCH_IN_USE`; a closed workspace's sandbox is live until it is deleted). A sandbox made by an older version does not record its source, so it blocks renaming and deleting every branch until you delete it or attach it once with `resume: true`.
- **How the source is recorded:** `attachInstance` writes one DoltLite tag per sandbox, `doltlite-workspace/source/<sandbox>`, and ending the sandbox removes it. Ignore these tags in `dolt_tags`, and do not delete them by hand.
- **`compareRevisions(file, before, after, { tables?, includeRows?, limit?, offset? })`** compares two branches or commits of one file directly. `added` means "only in `after`"; swapping the two swaps additions and removals. Only committed data is compared. A sandbox may be a side. Without `includeRows` you get counts only; with it, at most `limit` rows per table (default 100, page with `offset`), each with `from_<col>` (before) and `to_<col>` (after) for the columns of both sides, `null` where a side does not have the column. It differs from `ws.diff`, which shows only what a sandbox changed since it was copied. The rows of a table named `stat` or `summary` cannot be listed (`rowsUnavailable: true`); its counts are right. After a change of a table's primary key (`primaryKeyChanged: true`) rows whose key changed count as removed and added again (in a table named `stat` or `summary`, all rows do). A renamed table is reported as `renamed` only when its columns stayed the same and no other removed table has the same columns; otherwise the old name is `removed` and the new one `added`.

---

### 7.11 Surviving a crash of the driver: `JobProcess`

The complete pattern for an application that must stay up, with stored requests, safe repeats and answers for the user, is in the README ("Applications that must stay up") and in `examples/always-on` in the repository.

A native crash of the driver ends the process it happens in, without an exception. **Applications must expect it.** Keep the database work in a child process with `doltlite-workspace/isolated`:

```ts
import { JobProcess, ProcessCrashedError } from "doltlite-workspace/isolated";

const db = new JobProcess(new URL("./db-jobs.js", import.meta.url), { onCrash: (end) => log.error(end) });
const result = await db.run("placeOrder", { sku: "saw", qty: 1 }, { jobId: request.id, retries: 2 });
await db.close();
```

- `db-jobs.js` is your module; each function it exports is a job, called with `(input, { jobId, attempt })`. It opens, merges and destroys its own workspace and returns plain data.
- `run(name, input, { jobId, retries })`: when the process ends during the job, the job is repeated in a new process up to `retries` times (default 0), then fails with `ProcessCrashedError` (code `PROCESS_CRASHED`, with `jobId`, `attempts`, `exitCode`, `signal` and `nativeCrash`). Errors the job throws keep their class and are not repeated.
- **The process may have ended just after the merge.** Set `retries` only for a job that is safe to repeat. The recipe, tested with kills at 40 moments: name the sandbox after the `jobId`, delete what an earlier attempt left (`deleteSandboxes(file, [sandbox], { force: true })`), look for the `jobId` in a table `applied_jobs`, and insert it there in the same merge as the work. The full code is in `README.md`, "When the driver crashes".
- A job over **several files** needs the job record of 7.4 instead of a clean start: a merge cut off between two files must be finished, never discarded.
- One `JobProcess` runs its jobs together in one process, and a crash ends all of them. Create several (per file, per tenant) to separate them.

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

#### The API at a glance (TypeScript signatures)

```ts
type Row = Record<string, unknown>;                         // column -> value
type Key = Record<string, unknown>;                         // key column -> value
interface TableRef { db: string; table: string }
interface RowTarget { target: TableRef; key: Key; row: Row } // one row an object stands for
type RowsBySource = Record<string, readonly Row[]>;

function defineMapping(def: { entities: Record<string, EntityDef>; sources?: Record<string, { key: string[] }> }): Mapping;  // throws INVALID_MAPPING
function compose<T extends Record<string, unknown[]>>(mapping: Mapping, rows: RowsBySource): {
  roots: T; snapshot: Snapshot;
  lookup<V>(entity: string, key: Key): V | undefined;   // the object built for that row: roots, children and references
  objectsOf<V>(entity: string): V[];                   // every object built for an entity
};
function diff(mapping: Mapping, snapshot: Snapshot | undefined, roots: Record<string, unknown[]>,
              options?: { existing?: readonly RowTarget[]; known?: readonly RowTarget[]; scope?: "read" | "complete" }): ChangeSet;
function merge(sets: readonly ChangeSet[]): ChangeSet;                                       // throws ChangeSetConflictError
function order(cs: ChangeSet, mappings: readonly Mapping[], extra?: readonly TableDependency[]): Step[];
function toSql(steps: readonly Step[]): { db: string; table: string; sql: string; params: unknown[] }[];
function dependenciesOf(mappings: readonly Mapping[]): TableDependency[];
function quoteIdentifier(name: string): string;

interface ChangeSet { version: 1; tables: TableChange[] }
interface TableChange { db: string; table: string; keyColumns: string[]; inserts: Row[]; updates: { key: Key; set: Row }[]; deletes: Key[] }
type Step = { op: "insert"; db: string; table: string; row: Row }
          | { op: "update"; db: string; table: string; key: Key; set: Row }
          | { op: "delete"; db: string; table: string; key: Key };
interface TableDependency { table: TableRef; after: TableRef }

function emptyChangeSet(): ChangeSet;
function isEmpty(cs: ChangeSet): boolean;
function countChanges(cs: ChangeSet): { inserts: number; updates: number; deletes: number };
function rowsInserted(cs: ChangeSet): RowTarget[];                // feed to another diff as `known` or `existing`
function tableOf(cs: ChangeSet, db: string, table: string): TableChange | undefined;
function serializeChangeSet(cs: ChangeSet): unknown;              // JSON-safe (bigint, bytes, dates)
function deserializeChangeSet(json: unknown): ChangeSet;

interface ReadContext {    // given to fromRow and create
  entity: string; source: string;
  lookup(source: string, key: Key): Row | undefined;               // a row of another source (declared in `sources` if no entity reads it)
  ref<T>(entity: string, key: Key): T | undefined;                 // the object already built for that key (identity map)
}
interface WriteContext {   // given to toRows, newKey and validate
  entity: string; parent: unknown; parentKey: Key | undefined;     // for child entities
  find(db: string, table: string, match: Row): Row | undefined;    // a known row whose columns equal `match`
  nextInt(db: string, table: string, column: string): number;      // largest known value + 1 (each call hands out a new one)
  existingKeys(db: string, table: string): Key[];                  // keys of all known rows
}
```

"Known rows" for `find`, `nextInt` and `existingKeys` are: the snapshot (or `existing`), `known`, and the rows produced so far in this `diff`.

**Rules of the write direction** (they hold for both styles):

- An entity writes **exactly the columns its rows list**. A column left out is never written: an existing row keeps its value, a new row gets the database default. So a view that never lists `bank_ref` cannot change it, and a `Supplier` whose `toRows` lists `active: s.active ? 1 : 0` is deactivated by setting the property (an **update**, even though the row will no longer match a query that filters on `active = 1`).
- A row is identified by its `key`, which must be the table's **whole primary key** (for example `{ supplier_id, kind }`). A key absent from the snapshot is an **insert**, a key that disappeared is a **delete**, and a key present in both gives an **update** of the changed columns only. Changing a value that is part of the key (re-pointing a `stock` row from item 41 to item 900 when its key is `(warehouse_id, item_id)`) is therefore a delete of the old row plus an insert of the new one.
- **Visit order inside one `diff`:** root entities in declaration order, each object followed by its children (depth first), link tables last. So a child or another root that reads a new object's key (`level.item.id`) must be declared **after** the entity that owns that object (declare `item` before `warehouse`/`level`), otherwise the key is still missing (`MISSING_KEY`).
- `assignKey` runs **during `diff`** and stores the generated key in your object. Objects are yours, so an object may appear in several graphs: graph A's line can hold graph B's `Item` object and write `item_id: line.item.id`, as long as graph B was diffed first (so the new item has its id). The mapper compares rows, not object identity.
- `compose` puts only **root** objects in `roots`; children and references are reached through your objects (a line's `product`) or through the result's `lookup(entity, key)` and `objectsOf(entity)`. Use them to reach a reference **no object points at yet**: `const item25 = result.lookup<Item>("product", { id: 25 })` to give a new line a product nobody ordered before (a reference is built for every row of its source, not only for the ones in use). Both return the same instances the identity map handed out, so assigning them keeps identities intact.
- Declarative `create(props)` only sees the `fields`; link partners and children are added afterwards by `link.attach` / `attach`, so initialize containers empty (`tags = new Set()`). An entity that needs a reference (a stock level pointing at an `Item`) uses callbacks (`fromRow` with `ctx.ref`, `toRows` with `level.item.id`); styles mix per entity in one mapping.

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
| `validate(obj, ctx)` | Throw to refuse an object. Runs during `diff` (not in `compose`, so stored rows that break a rule can still be loaded and fixed). |
| `parent` + `attach` + `children` | A child entity: rows hang under a parent entity. `parent: { entity, foreignKey: { childCol: "parentKeyCol" } }`; `attach(parent, child)` puts a child into **any container**; `children(parent)` lists them. New children get their foreign key from the parent; removing a child from its parent deletes its rows. |
| `link` | A many-to-many table: `{ left, right, attach(left, right), pairs(left) }`. Adding to or removing from a `Set` (or any relation) creates or deletes the link row. |
| `reference: true` | Read for lookups, one shared instance per key, **never written**. |
| `orphans: "error" \| "skip"` | A row whose parent was not read (hidden by a subset): `error` (default) or `skip`. `skip` keeps it out of the model and out of the snapshot, so it is never deleted. |

Every entity needs a read side (`fromRow` or `fields`) and, unless it is a `reference`, a write side (`toRows`, or `fields` with `target`); `defineMapping` refuses it otherwise (`INVALID_MAPPING`). It also checks: a child needs `attach` and `children`; a parent and both ends of a link must be owned entities (not references, not links); a reference has no parent; a `foreignKey` must map exactly the key columns of the entity it points to. Entities must be declared in dependency order: a parent before its children, both ends of a link before the link. Row sets used only through `ctx.lookup` are declared in `defineMapping({ sources: { name: { key: [...] } } })`.

**Converters** (each is `{ read(columnValue), write(propertyValue) }`, satisfies `read(write(x)) == x`, and throws `MapperError` `INVALID_VALUE` on a value it cannot represent):

| Converter | Column value | Property value |
|---|---|---|
| `converter<A, B>(read, write)` | anything | your type (money, ids, value objects) |
| `boolean01` | `0` / `1` (also `0n`, `1n`, `true`, `false`) | `boolean` |
| `isoDate` | ISO 8601 text; reads anything `new Date()` accepts, except that zone-less date-time text (`2026-01-05 10:00:00`, what SQLite's `datetime()` writes) is read as **UTC**, like SQLite does; **writes** the `toISOString()` form (`2026-01-05T00:00:00.000Z`) | `Date` |
| `jsonText` | JSON text | the parsed value (written back with `JSON.stringify`, so key order is yours) |
| `enumOf(["draft", "sent"] as const)` | text, one of the values | the string union |
| `exactInteger` | any integer (`number` or `bigint`) | `bigint`; written back as `number` when safe, else `bigint` |
| `bytes` | BLOB (`Uint8Array`) | a private `Uint8Array` copy |
| `nullable(c)` | `NULL` or what `c` reads | `null` or what `c` returns |

The snapshot is built from your objects through the same write path, so an unedited object never shows as changed, whatever the stored format; but a value you **do** change is written in the converter's format (a column seeded as `2026-01-05` gets `2026-03-01T00:00:00.000Z`), so mixed formats appear in the table. Seed in the converter's format (full ISO timestamps), or write your own converter for date-only text. `field(column, converter?)` attaches one to a declarative field. In **callback style** call them yourself: `fromRow: (r) => new Order(…, isoDate.read(r.ordered_at), nullable(isoDate).read(r.expected_at))` and `toRows: (o) => [{ …, row: { ordered_at: isoDate.write(o.orderedAt), expected_at: nullable(isoDate).write(o.expectedAt) } }]` (`nullable(c).write(null)` returns `null`). On **read** a converter sees every value, `NULL` included, so wrap converters of nullable columns in `nullable(...)` (`isoDate` alone throws on `NULL`). On **write**, `null` and `undefined` property values are written as they are, without calling the converter.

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

#### Relations: children, links and references (a complete mapping)

```ts
import { defineMapping, field, boolean01, type Mapping, type Row } from "doltlite-workspace/mapper";

// your classes (plain fields, so Node's type stripping can run them)
class Product { id: number; sku: string; active: boolean; constructor(id: number, sku: string, active: boolean) { this.id = id; this.sku = sku; this.active = active; } }
class Line { lineNo: number; qty: number; product: Product; constructor(lineNo: number, qty: number, product: Product) { this.lineNo = lineNo; this.qty = qty; this.product = product; } }
class Order { id: number; status: string; lines: Line[] = []; constructor(id: number, status: string) { this.id = id; this.status = status; } }
class Supplier { id: string; name: string; orders = new Map<number, Order>(); constructor(id: string, name: string) { this.id = id; this.name = name; } }

const purchasing: Mapping = defineMapping({
  entities: {
    // a REFERENCE: read so that lines can point at it, one shared instance per key, never written by this mapping
    product: { source: "products", key: ["id"], reference: true, fromRow: (r: Row) => new Product(Number(r.id), String(r.sku), Number(r.active) === 1) },
    // a ROOT: no parent; compose returns these in roots.supplier
    supplier: {
      source: "suppliers", key: ["id"],
      fromRow: (r) => new Supplier(String(r.id), String(r.name)),
      toRows: (s: Supplier) => [{ target: { db: "partners", table: "suppliers" }, key: { id: s.id }, row: { id: s.id, name: s.name } }],
      tables: [{ db: "partners", table: "suppliers" }]
    },
    // a CHILD of supplier (one-to-many), kept in a Map
    order: {
      source: "orders", key: ["id"],
      parent: { entity: "supplier", foreignKey: { supplier_id: "id" } },        // orders.supplier_id -> suppliers.id
      fromRow: (r) => new Order(Number(r.id), String(r.status)),
      attach: (s: Supplier, o: Order) => { s.orders.set(o.id, o); },
      children: (s: Supplier) => s.orders.values(),
      // supplier_id is NOT written here: the mapper fills it from the parent (so moving an order to another supplier updates it)
      toRows: (o: Order) => [{ target: { db: "purchasing", table: "orders" }, key: { id: o.id }, row: { id: o.id, status: o.status } }],
      tables: [{ db: "purchasing", table: "orders" }],
      keyOf: (o: Order) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("purchasing", "orders", "id") }),
      assignKey: (o: Order, key) => { o.id = Number(key.id); }
    },
    // a CHILD of order with a composite key; order_id comes from the parent, so it is left undefined in key and row
    line: {
      source: "lines", key: ["order_id", "line_no"],
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r, ctx) => new Line(Number(r.line_no), Number(r.qty), ctx.ref<Product>("product", { id: r.product_id }) as Product),
      attach: (o: Order, l: Line) => { o.lines.push(l); },
      children: (o: Order) => o.lines,
      toRows: (l: Line) => [{ target: { db: "purchasing", table: "lines" }, key: { order_id: undefined, line_no: l.lineNo },
                              row: { line_no: l.lineNo, qty: l.qty, product_id: l.product.id } }],
      tables: [{ db: "purchasing", table: "lines" }]
    }
  }
});
```

- **Rows by source name:** `compose(purchasing, { products, suppliers, orders, lines })`, each an array of plain rows (cast what `queryInstance` returns: `as Row[]`). Every `source` an entity names must be present (`MISSING_SOURCE`), even if empty.
- **Children:** a child's foreign-key columns that the row leaves `undefined` are filled from the parent's key, in the row and in the key. Adding a child to its parent's container inserts it; removing it deletes its rows (and its own children's); moving it to another parent updates the foreign key. `keyOf` is needed only when the key cannot be read from the first row `toRows` returns.
- **References:** `ctx.ref(entity, key)` returns the one object built for that key (the identity map), so every line that points at product 7 holds the same `Product`. Changing a referenced object changes nothing in the database (this mapping never writes `product`); changing **which** object a line points at (`line.product = other`) updates `product_id`. The referenced entity must be declared before the entities that use it.
- **Links (many-to-many),** for example tags on products, both owned by the same mapping:

  ```ts
  productTags: {
    source: "productTags", key: ["product_id", "tag_id"],
    target: { db: "catalog", table: "product_tags" },
    link: {
      left: { entity: "product", foreignKey: { product_id: "id" } },   // link column -> key column of that entity
      right: { entity: "tag", foreignKey: { tag_id: "id" } },
      attach: (p: CatalogProduct, t: Tag) => { p.tags.add(t); },        // reading: wire a pair
      pairs: (p: CatalogProduct) => p.tags                              // writing: the partners of a left object, now
    }
  }
  ```

  Both ends must be entities of the same mapping, declared before the link. A pair added to the `Set` inserts a link row, a pair removed deletes it. A partner that is no longer in the graph (you removed the tag but a product still holds it) throws `DANGLING_REFERENCE`.
- **Declarative entities** (`fields` + `target`) write every property listed in `fields`; key columns are taken from the row (`targetKey` if the table's key differs from `key`).
- **Reading again** after the sandbox changed (after `syncFromSource`, after another writer): call `compose` again on fresh rows. A snapshot belongs to the objects composed with it; never diff objects against a snapshot taken from different rows.
- **Several rounds of edits:** a snapshot does not move when you apply a change set. Diffing the same objects again against the old snapshot repeats every change already written (inserts fail on their primary key). Before a second round (a fix after a conflict, the next step of a wizard), re-read the sandbox and `compose` again, then edit the fresh objects.

#### Objects that never came from a database (imports)

`diff(mapping, undefined, roots, { existing })`: with no snapshot, every object without a known row is an insert. Pass the rows that already exist as `existing` and an object whose row is known becomes an update of the differing columns; inside `toRows`, `ctx.find(db, table, match)` resolves a natural key (a sku, an email) to its row. `scope: "complete"` also deletes existing rows the objects do not mention: **every row passed as `existing` that no object produced** becomes a delete, so pass as `existing` only the rows of the tables (and the part of them) that the import is the whole truth for. Example: a complete list of warehouses, given the current `warehouses` rows as `existing`, inserts new ones, updates changed ones and deletes the ones missing from the list.

```ts
interface PriceItem { sku: string; name: string; price: number }   // parsed and checked JSON

const importMapping = defineMapping({
  entities: {
    priceItem: {
      source: "products", key: ["id"],
      // every entity must be readable (fromRow or fields), even one only used to write; defineMapping checks it
      fromRow: (r): PriceItem => ({ sku: String(r.sku), name: String(r.name), price: Number(r.price_cents) / 100 }),
      toRows: (item: PriceItem, ctx) => {
        const known = ctx.find("catalog", "products", { sku: item.sku });       // natural key -> existing row
        const cents = Math.round(item.price * 100);
        if (known !== undefined)                                                // existing: an update of the price only
          return [{ target: { db: "catalog", table: "products" }, key: { id: known.id }, row: { id: known.id, price_cents: cents } }];
        return [{ target: { db: "catalog", table: "products" }, key: { id: undefined },                // new: newKey fills the id
                  row: { id: undefined, sku: item.sku, name: item.name, price_cents: cents, active: 1 } }];
      },
      tables: [{ db: "catalog", table: "products" }],
      newKey: (_item, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
      validate: (item: PriceItem) => { if (!(item.price >= 0)) throw new Error(`bad price for ${item.sku}`); }
    }
  }
});

const existing = rows.map((r) => ({ target: { db: "catalog", table: "products" }, key: { id: r.id }, row: r }));
const imported = diff(importMapping, undefined, { priceItem: parsedItems }, { existing, known: rowsInserted(graphChanges) });
const all = merge([graphChanges, imported]);
```

**Two change sets that both create rows:** give the second `diff` the first one's new rows as `known` (`rowsInserted`), otherwise both hand out the same next id and `merge` reports a contradiction (two different inserts for one key). Identical inserts (same key, same values) coalesce.

**Treat imports as untrusted:** parse and check the shape with an allowlist (and `validate`) before objects exist.

#### Keys that the mapper cannot see: `known`

If some rows are invisible to a graph (hidden by a subset), a new id could collide with one. `diff(…, { known })`, where `known` is a `RowTarget[]` (`{ target, key, row }` per row, as `rowsInserted` returns), makes those rows visible to `find`, `nextInt` and `existingKeys` **without** ever updating or deleting them. Pass ids only, not hidden content. If you cannot, a collision is still caught by the primary key and the whole write is refused.

#### Change sets

```ts
{ version: 1, tables: [{ db, table, keyColumns, inserts: Row[], updates: [{ key, set }], deletes: Key[] }] }
```

Plain, JSON-friendly data you can log, test, review, store and replay: `serializeChangeSet` / `deserializeChangeSet` (bigint, bytes and dates survive `JSON.stringify`), `isEmpty`, `countChanges`, `tableOf`, `emptyChangeSet`, `rowsInserted`.

- **`merge([a, b, c])`** combines change sets (from several graphs, imports, jobs). Identical edits coalesce. Contradictions throw `ChangeSetConflictError` (two values for one column, an insert of a row another set inserts differently, an update or insert of a row another set deletes). Nothing is resolved silently.
- **`order(changeSet, [mappings], extraDependencies?)`** returns `Step[]`: all inserts (parents first), then updates, then deletes (children first). Dependencies come from the mappings (child after parent, link after both ends, tables of one entity in the order given); add your own as the third argument, for example `{ table: { db: "orders", table: "orders" }, after: { db: "crm", table: "customers" } }` for a reference between databases. A cycle throws `DEPENDENCY_CYCLE`.
- **`toSql(steps)`** is the one part that knows SQL and is optional: quoted identifiers, every value a bound parameter, an INSERT listing only the columns the row has (the rest keep their defaults), an UPDATE setting only the changed columns, always keyed by the row's primary key.
- **`rowsInserted(changeSet)`** lists the rows a change set creates, to pass to another `diff` as `existing` or `known`, so ids are not handed out twice across sources.

- **Small helpers:** `dependenciesOf([mappings])` returns the `TableDependency[]` that `order` derives from mappings (to inspect or extend); `quoteIdentifier(name)` quotes a table or column name the way `toSql` does. An `SqlStatement` from `toSql` is `{ db, table, sql, params }`.

**Errors:** `MapperError` (from `doltlite-workspace/mapper`) with a `code` and the `entity` it concerns: `INVALID_MAPPING`, `MISSING_SOURCE`, `MISSING_KEY`, `ORPHAN_ROW`, `DUPLICATE_ROW`, `DANGLING_REFERENCE`, `VALIDATION_FAILED`, `INVALID_VALUE`, `CHANGESET_CONFLICT`, `DEPENDENCY_CYCLE`. `ChangeSetConflictError` (code `CHANGESET_CONFLICT`, with `db`, `table` and `key`) is thrown by `merge`. `ValidationError` (code `VALIDATION_FAILED`, `new ValidationError(message, entity, key?)`) is a ready-made class for **your** `validate` callbacks to throw; the mapper never wraps errors: whatever your callbacks throw passes through unchanged. Objects reachable from two parents, or two objects with the same key, must produce identical rows, otherwise `DUPLICATE_ROW`.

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

**A unique value moving from one row to another.** `order` puts all inserts before all deletes. If a new row takes a `UNIQUE` value from a row you delete in the same change set (you replace your product `sku-9`, id 41, with an exact copy of the peer's `sku-9`, id 900), the insert fails on the constraint while the old row still exists. Apply the deletes of that table first:

```ts
const steps = order(change, mappings);
const first = steps.filter((s) => s.op === "delete" && s.db === "catalog" && s.table === "products");
for (const s of toSql([...first, ...steps.filter((s) => !first.includes(s))])) await ws.executeInstance(s.db, s.sql, s.params);
```

(Without SQLite `FOREIGN KEY` clauses nothing else objects to this order; if you declared them, delete the children that point at the old row in the same way, or re-point them before.)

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

**Test with real files.** Use a temporary folder per test, `createDatabase` for fresh databases, and the same code path as production. Inject failures to prove all-or-nothing: make one statement fail (for example an insert violating `NOT NULL`) and assert that every source branch head (`SELECT dolt_hashof('HEAD') AS h` on `main`, read with a standalone instance) is unchanged and only `main` exists afterwards (`SELECT name FROM dolt_branches`).

**Simulate a colleague (a peer)** by changing the source directly, between your `saveWork` and `mergeBack`, with a standalone connection that commits on `main` like another process would:

```ts
async function peerCommits(file: string, statements: string[], message: string): Promise<string> {
  const peer = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer: { name: "Peer", email: "peer@example.invalid" } });
  try {
    for (const sql of statements) await peer.execute(sql);
    await peer.add();                      // stage everything
    return await peer.commit(message);     // the new head of main
  } finally {
    await peer.close();
  }
}
```

A standalone connection may be open on a file while a workspace has it attached (that is exactly what another process would do); close it right after. Read a table's content hash with `SELECT dolt_hashof_table('audit_log') AS h` (one row `{ h }`); `compactDatabase` never changes it or any branch head.

Then assert the merge is refused (a conflict, a constraint violation, or your `validate` problems), that no database moved (heads equal what the peer left), and, after your resolution, the exact final rows: yours where you won, the peer's where they won, and the peer's other changes intact.

**Injecting failures (tests only): `setFaultHook(ws, hook)`.** To test how your application handles a partial merge or a crash at a precise moment, give a workspace a hook that is called at each point of the merge engine and throws where you want the failure: `afterPrepare:<instanceId>` (a throw aborts the whole call, like a crash), `beforeCommit:<instanceId>` (that instance's commit fails, the others go on: a **real partial merge** when another instance committed first), `afterCommit:<instanceId>` (a throw aborts after that instance committed). Remove it with `setFaultHook(ws, undefined)`. Never use it in production code.

```ts
setFaultHook(ws, (point) => { if (point === "beforeCommit:orders") throw new Error("injected"); });
const e = await ws.mergeBack().catch((x) => x);        // WorkspaceOperationError, partial: true (products committed, orders not)
setFaultHook(ws, undefined);
await ws.mergeBack();                                   // finishes: products "skipped", orders "succeeded"
```

**Always close what you open** (`destroy` or `close`, `DoltLiteInstance.close`, `hints.stop()`), especially on Windows where open files cannot be deleted.

---

## 12. Operating it

**Database files**
- One database is **one `.db` file** holding tables, history and every branch, **including sandboxes**. DoltLite keeps a hidden sidecar `.<name>.db-lock` next to it; it stays after the process ends (also after a crash) and does not block reopening. Leave it alone and out of version control. There is no separate `-wal` or journal file to copy.
- **Create** with `createDatabase(path, { schema?, commitMessage?, committer? })`, which returns the canonical path. It always makes the first commit (a sandbox starts at the committed tip; a never-committed file looks dirty from other branches and `mergeBack` would refuse with `SOURCE_DIRTY`), never overwrites (`FILE_EXISTS`: catch it to mean "already there"), builds under a temporary name and puts the file in place only when complete (a failing schema leaves nothing behind), and runs your schema as trusted SQL without the guard (never pass untrusted text). The folder must exist (`INVALID_ARGUMENT` otherwise).
- **Seed data** goes in the same `schema` string (it is plain SQL, several statements, no parameters): `INSERT … VALUES …`, and for many generated rows a recursive CTE, which is far faster than thousands of calls: `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) INSERT INTO audit_log(id, note) SELECT i, 'note ' || i FROM n;`. Only synthetic data.
- A file created by hand (driver or CLI) needs one commit before use: `SELECT dolt_commit('-A', '--allow-empty', '-m', 'first commit')`.
- **Existing SQLite files** are refused (`NOT_A_DOLTLITE_DATABASE`). Create a DoltLite database and copy the tables with the `doltlite` CLI (`ATTACH` the old file, then `INSERT INTO … SELECT`); the CLI ships inside the driver package (`binPath()` from `@dolthub/doltlite`).
- **Backups:** copy the single file while no process has it open, or use the CLI's `.backup`. A copy contains whatever sandboxes exist at that moment.
- **Space:** deleting a sandbox does not shrink the file. `compactDatabase(path)` runs `dolt_gc` and needs the file to itself (`FILE_IN_USE`, changing nothing, while a connection of this process is open; other processes are not detected on Linux and macOS, see 7.8). Run it after `deleteSandboxes`, at startup or in a maintenance window (7.8).
- **Leftover sandboxes:** `listSandboxes` / `deleteSandboxes` (7.8).
- **Deleting a database:** delete the file yourself when nothing has it open. `destroy`, `detachInstance` and `deleteSandboxes` delete only sandbox branches, never files or source branches.

**Limits to plan for** (measured on one Windows laptop with driver 0.51.15; yours will differ; more times and sizes in `docs/LIMITS.md` in the library's repository):

- **Live sandboxes:** keep fewer than about 100 per file. Every request rewrites the list of all branches and tags, so the file grows by about 120 KB per request with 100 live sandboxes and by about 1 MB with 900. `compactDatabase` takes it back: 2,000 abandoned sandboxes made a file of 2.1 GB, which compacted to 0.3 MB. Deleting many leftovers first makes the file bigger, about twice its size (1,000 leftovers: 180 MB, then 360 MB, compacted to 0.07 MB): leave free disk space for it, and compact right after. Delete leftovers and compact regularly.
- **Writer processes:** up to about 12 at the same time per file. With 24, some calls passed the default `busyTimeoutMs` of 5 seconds (they fail as `retryable`, nothing is lost).
- **Columns:** a table with more than about 660 columns cannot show its conflicting rows (`previewMerge({ includeRows: true })` says "too many columns"), so only a resolution plan can settle them; from about 1,000 columns `diff` and `compareRevisions` cannot show rows either.
- **The driver can crash, rarely:** DoltLite 0.51.15 (and 0.51.20) has a memory error that ends the whole process about once in several thousand request cycles (seen on Windows). No `try`/`catch` sees it. Every application must expect it: 7.11.
- **Large values:** keep a BLOB to a few MB. Memory peaks at many times its size (1.8 GB for two 60 MB values), and changing any column of a row stores the whole row again.

**Schema changes** (migrations) are ordinary changes: run your DDL through a workspace (`executeInstance`), save and merge it like data. A migration that must run once is made idempotent with a version table, all in one atomic string:

```ts
const found = (await ws.queryInstance("orders", "SELECT coalesce(max(v), 1) AS v FROM schema_version")) as { v: number }[];
const v = found[0]?.v ?? 1;   // also compiles with noUncheckedIndexedAccess
if (v < 2) await ws.executeInstance("orders", "ALTER TABLE order_lines ADD COLUMN note TEXT NOT NULL DEFAULT ''; INSERT INTO schema_version(v) VALUES (2);");
```

(create `schema_version` in the first schema; two workspaces that both run the same migration add identical columns and identical rows, which merges cleanly).

How schema changes merge:

| Your sandbox | The source | Result |
|---|---|---|
| added column A | added a different column B (or changed only data) | clean |
| added column A | added the same column A with the same definition | clean |
| added column A | added column A with a **different** definition | `schemaConflicts` (`"both branches add column 'note' with different definitions"`) |
| created table T | created the identical table T with identical rows | clean |

(A table whose primary key changed on one side is a schema conflict too.) A schema conflict blocks both `mergeBack` and `syncFromSource`, and neither a plan nor `force` can resolve it. Resolve it in the sandbox: **undo your schema change** (`ALTER TABLE … DROP COLUMN note`; your other data changes stay), `saveWork`, merge (now clean, the source's definition wins), then `syncFromSource()` and redo your change differently (another column name) if you still need it. A merge that changes a primary key is refused the same way.

**Concurrency and identity:** see 7.6. Set `committer` so history says who changed what. Do not rely on SQLite commit hooks to observe branch changes (ref moves fire none).

**Ignored tables:** tables matched by `dolt_ignore` are never saved or merged; `status()` reports their content as `ignoredChanges: true`, and `destroy` treats it as unmerged work unless you pass `discard: true`.

**Driver versions:** the library accepts exactly the driver version it was verified with (`0.51.15`); a newer one needs a new release of this library. It also verifies the installed driver at run time (a dozen probe statements under `EXPLAIN`, never executed). If another driver was forced in and behaves differently where the guard depends on it, `attachInstance` fails with `UNSUPPORTED_DRIVER` and tells you which version was verified (`0.51.15`). Maintainers of the library: the upgrade checklist is `docs/DRIVER-UPGRADE.md` in its repository.

**Platform note (Windows):** DoltLite cannot see that another connection has a branch checked out, so deleting a branch may succeed although another connection is parked on it. The library's own unmerged-work guard is unaffected.

### Durability

What is in a file after a failure. "Tested" names a test of this repository. "Source" is the code of DoltLite v0.51.15, read but not tested. No power was cut in any test.

**The settings.** Every driver connection has `synchronous=FULL`, `journal_mode=wal`, `fullfsync=0` and `checkpoint_fullfsync=0` (tested: `test/probes/p24-durability.test.ts`). The library does not change them. A workspace can read these pragmas but not set them (`ASSIGNABLE_PRAGMAS` in `src/internal/guard.ts`). DoltLite syncs the same way for `NORMAL`, `FULL` and `EXTRA`, and does not sync with `OFF` (source: `src/prolly_btree.c:1867-1873`, `src/chunk_store.c:222-227`).

**A killed or crashed process** (the operating system keeps running):

- What a call has acknowledged is in the file. Edits that were not saved stay in the sandbox as uncommitted changes (tested: `test/integration/durability.test.ts`, on a copy of the file taken right after the write).
- A call that was running is either applied or not: a multi-statement execute and `saveWork` are all or nothing, and an interrupted `mergeBack` is finished by `resume: true` and another `mergeBack` (tested with kills: `test/adversarial/lifecycle-crash.test.ts`).

**A power loss or an operating system crash.** A SQL commit, `dolt_commit` and a branch move add their data to the one file, then a root record, and sync the file before they return (source: `src/chunk_store_commit.c:653` and `:747`). What the sync reaches depends on the platform (source: `src/os_unix.c:3946-4015` for Linux and macOS):

| Platform | Sync | Acknowledged commits after a power loss |
|---|---|---|
| Windows | `FlushFileBuffers` | kept, if the drive honours the flush |
| Linux | `fsync` or `fdatasync` | kept, if the drive honours the flush |
| macOS | `fsync`, which does not empty the drive's cache (`F_FULLFSYNC` is used only with `fullfsync=1`) | **the most recent ones can be lost** |

- A commit that was interrupted is discarded at the next open, and the state before it is there (source: every chunk is checked against its hash and every root record is sealed; tested on a file cut off in the middle of its last write: `test/integration/durability.test.ts`).
- **One rare state:** the end of the last, unacknowledged commit reached the disk, but part of its content did not. Reads show the state before it. Every write fails with "database is locked" (`retryable: true`), also after reopening, although nobody else uses the file; a `mergeBack` with nothing left to merge still reports `skipped`. Close every connection to the file and call `compactDatabase(path)`: it repairs the file and keeps the previous state, sandboxes included (tested with damage made by hand: `test/integration/durability.test.ts`).
- `createDatabase` puts the finished file in place without syncing the folder (source: `src/create-database.ts`). On Linux and macOS a power loss right after it returns could lose the file name (assumed from POSIX rules, not observed).
- `compactDatabase` writes and syncs a new file, then renames it over the old one (source: `src/doltlite_gc.c:981-1065`).

**Several files are not atomic together.** A kill or a power loss between two commits of one call leaves some files done and others not (section 6; tested with kills: `test/adversarial/lifecycle-crash.test.ts`). On macOS, a power loss may also undo a merge in one file and not in another although `mergeBack` had returned (follows from the table, not tested).

**Not known:** the behaviour with a real power cut, on network drives and in cloud-synced folders.

**What an application should do:**

- Use a fixed sandbox name and keep a record of the job, and resume after a failure (7.4). After a power loss, also check that what the record calls merged is in the files.
- Keep backups (see "Database files" above), especially where losing the last commits matters.
- Never set `PRAGMA synchronous = OFF` through a standalone `DoltLiteInstance`, which has no guard: without syncs a power loss could damage the whole file (source, not tested). A workspace refuses it.
- If every write to a file says busy after a power loss although nobody else uses it: copy the file, close every connection and stop other processes that use it, then call `compactDatabase(path)`.

---

## 13. Hints, agents and the guard

### Agents and untrusted code: `agentView()`

```ts
const agentApi = ws.agentView();     // hand THIS to the agent, keep `ws`
// agentApi: queryInstance, executeInstance, describe, listInstances, status, diff, log,
//           saveWork, previewMerge, previewSync, syncFromSource, sandboxBranch
```

- The view has **no** `mergeBack`, `destroy`, `detachInstance`, `attachInstance` or `getInstance`, and `describe`, `listInstances` and `status` leave out file paths. It is a frozen object holding no reference the agent could use to reach the `Workspace`.
- `syncFromSource` is included because it changes only the sandboxes, but without `force` or `resolutions` (`NOT_ALLOWED_IN_WORKSPACE`): deciding conflicts is your call, not the agent's. A conflicting sync is refused and reported, so the agent tells you.
- Conflict detection is **not** a boundary against the agent: after a clean sync it can rewrite any value, also one a colleague just changed. Review `diff()` against the source (7.2) before you merge agent work.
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

Each `conflict-risk` event delivers the whole current list (`ConflictHint[]`), not one hint per event. A hint is `{ instanceId, kind, level, table, pk?, otherBranch?, otherState? }`: `sandbox-overlap` means another workspace's sandbox (`otherBranch`, `otherState: "committed" | "uncommitted"`) changed what you changed; `source-moved` means the source branch did since your sandbox was copied (for example after that other workspace merged). Every hint comes as a `table` entry plus, where rows are known, `row` entries with `pk`. Only workspaces of this process are observed without polling; changes made by other processes or by standalone connections show up through `watch` or an explicit `await hints.conflictHints()`, which always computes the current list. In one process, `conflict-risk` fires shortly after (asynchronously, not before the other call returns) another workspace on the same file saves or merges, and `await hints.conflictHints()` gives the current list at any time; for other processes call `watch`. A `sandbox-overlap` hint exists only **while the other sandbox exists**: once that workspace merges and destroys its sandbox, it becomes `source-moved` (or disappears). A colleague who saves and merges right away can come and go between two events, so to observe the overlap ask `await hints.conflictHints()` while their sandbox is alive. Typical use: two workspaces of the same app (two users' sessions) on the same files, each warned as soon as the other touches the same rows, long before either merges. Hints need the hints module only; stop them before `destroy`.

Hints are **advisory only** and never block anything: table-level hints can be false alarms (same table, different rows). `previewMerge` and `mergeBack` remain the authority.

---

## 14. Error reference

Single-instance calls rethrow the **native DoltLite error unchanged**, with `instanceId` and `retryable` added. DoltLite's messages are never rewritten. Library refusals are `LibraryError` with a `code`. Multi-instance calls throw **`WorkspaceOperationError`**:

**No paths in messages.** A `LibraryError` message never contains an absolute path, so it can be shown to an end user: a file is named by its base name only (`"products.db" is not a DoltLite database ...`). The full path, when the error is about a file or folder, is in **`error.path`**, which `toJSON()` leaves out so that structured logs do not carry it by accident; read it deliberately (for an operator). A standalone `DoltLiteInstance` without an `id` option takes the file's base name as its id (it labels errors as `instanceId`); workspace instances use the id you gave `attachInstance`.

| Field | Meaning |
|---|---|
| `operation` | `"attachInstance"`, `"saveWork"`, `"syncFromSource"`, `"previewSync"`, `"mergeBack"`, `"previewMerge"`, `"destroy"` or `"close"`. |
| `outcomes` | One `InstanceOutcome` per instance (`succeeded`, `failed`, `skipped`, with `detail` and `error`). |
| `reports` | For merges and syncs: one `ConflictReport` per instance. |
| `partial` | `true` when some instances completed and others failed: the files are in different states. Do not discard; run the same call again. |
| `problems` | For a `mergeBack` refused by its `validate` hook: the problems it returned. Empty otherwise. |
| `timedOut` | `true` when `validate` ran past `validateTimeoutMs`. Nothing was committed; the same call can be tried again. |
| `conflictsChanged` | `true` when `resolveConflicts`, or `syncFromSource` with `conflicts`, found other conflicts than the ones decided on. Nothing was changed; read the conflicts again (7.9). |

| `code` | Meaning and what to do |
|---|---|
| `NO_SOURCE_BRANCH` | No source branch resolved. Set `defaultSourceBranch` or `sourceBranch`. |
| `SOURCE_BRANCH_MISSING` | The source branch does not exist in that file. |
| `SANDBOX_EXISTS` | The sandbox already exists. Use `resume: true` (crash recovery, 7.4) or another name. |
| `SANDBOX_MISSING` | `resume` was requested but the sandbox does not exist. Attach without `resume`. |
| `INVALID_SANDBOX_NAME` | A custom name does not start with the prefix, or is not a valid branch name ([format](#the-sandbox-name-format)). |
| `UNSAVED_WORK` | A sandbox has uncommitted changes. Call `saveWork`. |
| `SOURCE_DIRTY` | A source branch has someone's uncommitted changes. They must commit or discard them. |
| `UNMERGED_WORK` | `destroy`/`detachInstance` would delete unmerged work. Merge it, or pass `discard: true`. |
| `TRANSACTION_CONTROL_NOT_ALLOWED` | `BEGIN`/`COMMIT`/`ROLLBACK`/`SAVEPOINT` are not allowed across calls. Use one multi-statement string. |
| `NOT_ALLOWED_IN_WORKSPACE` | The guard refused a function, table, `ATTACH`/`DETACH`/`VACUUM`, a TEMP object or a pragma outside the allowlist (named in the message); or a row resolution would fire a trigger the merge brings in (`allowNewTriggers`); or the agent view was asked to decide conflicts. |
| `FILE_NOT_FOUND` | The file does not exist (attach never creates; use `createDatabase`). |
| `FILE_EXISTS` | `createDatabase` refuses to overwrite. Treat as "already there". |
| `FILE_IN_USE` | `compactDatabase` refuses because a connection in this process has the file open (an attached or closed-but-not-yet workspace, a standalone instance). Close or destroy them, then run it again. Nothing was changed. |
| `NOT_A_DOLTLITE_DATABASE` / `UNSUPPORTED_DATABASE` | A plain SQLite file, a file that is not a database at all, an in-memory or temp database, or one using `dolt_nonlocal_tables`. Raised by every call that opens a database file (`attachInstance`, `listSandboxes`, `deleteSandboxes`, `compactDatabase`, a standalone `DoltLiteInstance` with or without a branch), before the driver touches it; nothing is created next to the file. |
| `UNSUPPORTED_DRIVER` | The installed driver cannot be guarded. Install the verified version or update the library. |
| `FOLDER_NOT_FOUND` / `FILE_UNREADABLE` | `listDatabases`: the folder does not exist / the folder (or, in `problems`, one file) cannot be read. |
| `PROCESS_CRASHED` | `JobProcess` (7.11): the child process ended during the job, usually by a crash of the driver. The files are intact; whether the job's work was merged is not known. Check, or make the job safe to repeat and set `retries`. |
| `BRANCH_EXISTS` / `BRANCH_MISSING` | The new name is taken (upper and lower case count as the same) / the branch to rename or delete does not exist. |
| `INVALID_BRANCH_NAME` | A new branch name is not valid (ASCII only, no spaces, at most 200 characters, ...) or starts with the sandbox prefix. |
| `BRANCH_PROTECTED` | `main` and the database's default branch cannot be renamed or deleted. |
| `BRANCH_IN_USE` | Live sandboxes were made from the branch, or a sandbox does not record its source. The message names them: end them first. |
| `REVISION_MISSING` | `createBranch` or `compareRevisions` was given something that is neither a branch nor a full commit hash of the file. |
| `SANDBOX_NOT_ALLOWED` | A branch call was given a sandbox. End sandboxes with `destroy`, `detachInstance` or `deleteSandboxes`. |
| `INVALID_ARGUMENT` | A wrong argument (an option name the call does not know, such as `validat`; an empty message, several statements for `queryInstance`, a bad resolution, a duplicate id, a `file:` URI, a missing folder, a branch name without the sandbox prefix for `deleteSandboxes`…). |

`retryable === true` (busy database): start the whole call again (section 6). A merge conflict or a `validate` refusal is not an error to retry as is: `reports` and `problems` tell you what to fix.

---

## 15. Pitfalls and recipes

| Symptom or question | Answer |
|---|---|
| `AUTOINCREMENT` ids have gaps, or differ from what I expected | DoltLite keeps one counter per **file**, shared by every branch and process. Ids stay unique across sandboxes, but they are not consecutive in one of them. |
| After a power loss, every write to one file says "database is locked", although nobody else uses it | The last commit reached the disk only in part. Close every connection and call `compactDatabase(path)` (section 12, [Durability](#durability)). |
| `diff` or `compareRevisions` says `rowsUnavailable` | The table is, or was, called `stat` or `summary`: DoltLite cannot list its row changes. The counts are right. Prefer another table name. |
| `compareRevisions` shows `schemaChanged` but no changed rows | DoltLite compares rows by the position of their columns, so a renamed or replaced column whose values are equal changes no row. |
| `mergeBack` says `UNSAVED_WORK` | You forgot `saveWork`. |
| `mergeBack` says `SOURCE_DIRTY` right after creating a database by hand | A never-committed file looks dirty from other branches. Use `createDatabase`, or commit once. |
| My change isn't visible in the real database | Nothing is real until `mergeBack`. Check `ws.status()` and `ws.diff()`. |
| `mergeBack` failed with `partial: true` | Some files merged. Keep the workspace and call `mergeBack()` again; never `destroy({ discard: true })` here. |
| I destroyed the workspace and lost my work | `destroy` refuses with `UNMERGED_WORK` unless you pass `discard: true`; only discard when nothing was merged and you mean it. |
| How do I shut down (or restart in the same process) without losing unmerged work? | `await ws.close()`: it closes the connections and keeps every sandbox and its uncommitted changes. Resume with the same `sandboxBranchName` and `attachInstance(…, { resume: true })` (7.4). `destroy` would delete the sandboxes. |
| `SANDBOX_EXISTS` on start | A previous run crashed and left its sandbox. Resume it (7.4), or attach with `resume: true` and `destroy({ discard: true })` to throw it away, or let housekeeping (7.8) remove it. |
| The file keeps growing | Delete leftover sandboxes and run `compactDatabase` when nothing else has the file open (7.8). |
| Can I use a transaction across several `executeInstance` calls? | No (`TRANSACTION_CONTROL_NOT_ALLOWED`). The whole sandbox is the transaction: it is merged all or nothing. |
| Can I run `dolt_commit` / `dolt_checkout` in SQL? | Not in a workspace. Use `saveWork`, `syncFromSource`, `mergeBack`. A standalone `DoltLiteInstance` allows them, unguarded. |
| Can I write through a view? | Write to the base tables (or define `INSTEAD OF` triggers, as in SQLite). Reading views is fine. |
| How do I insert rows whose ids the database assigns? | `executeInstance` returns `lastInsertRowid`. With the mapper prefer app-assigned keys (`newKey`) when children are created in the same change. |
| Two sources of change touched the same row | `merge` throws `ChangeSetConflictError` before anything is written; decide a policy (ordering, one wins, ask a person) in your code. |
| A peer changed the same row on `main` | `mergeBack` is blocked (`reports`). Resolve with `resolutions` (whole rows), in your objects (7.9), or discard. |
| A peer changed a different column of a row I changed | Not a conflict: the merge keeps both changes (section 6). |
| I took `"sandbox"` for a row and lost the peer's other edit | A plan takes whole rows. Resolve column by column in your objects (7.9). |
| `constraintViolations` but no conflicting rows | Both sides' rows together break a `UNIQUE` (or other) constraint. Find the clash with `dolt_at_<table>(sourceBranch)`, fix your rows, save, merge (7.9). `syncFromSource` is refused the same way until then. |
| How do I read the source's current data from inside a workspace? | `SELECT … FROM dolt_at_<table>(?)` with the source branch name: the table as of that branch's last commit, read-only. |
| After `syncFromSource` my diff reverts a peer's change | You diffed old objects against an old snapshot. Re-read and `compose` again after every sync (7.9, step 4). |
| My second round of edits fails with a primary-key error | The snapshot still describes the rows before your first change set, so the first round's inserts were emitted again. Re-read and `compose` before each new round (8.C). |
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

For the parts this skeleton leaves out: conflicts resolved in your objects (7.9), crash-safe jobs (7.4), review before merge (7.2), agents (7.7), and the mapper's relations (8.C).
