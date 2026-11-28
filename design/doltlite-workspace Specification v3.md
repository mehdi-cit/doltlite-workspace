# doltlite-workspace: Specification v3

Replaces Specification v2. Rule references such as D3 point to the Decision Log, which holds the reasons. Written for the coding LLM that implements the library. Where this document and the Decision Log disagree, the newest entry of the Decision Log wins and this document is a bug. In the log, passages marked **[Superseded by Dnn]** must not be followed.

**Changes from v2:** execution guard (D26), merge machinery corrections (D27), single-call `saveWork` (D28), ignored and nonlocal tables (D29), per-row resolution rules (D30), value encoding (D31), safe SQL construction (D32), busy waits (D33), API clarifications (D34), `SANDBOX_MISSING` on resume (D35), a static agent guide and `describe()` (D38), a read-only guard allowlist (D39), removal of the tools module (D40) and the note on partly used databases (D41).

## 1. Purpose and scope

doltlite-workspace is a thin TypeScript library that developers import into their own applications to work on several local DoltLite database files at once. It is used programmatically, both by the developer's own code and by agents the developer controls; agents use only this library, never DoltLite directly (D38). The library never calls an LLM or any other third-party service (D40). A workspace gives each attached database a private sandbox branch, runs group operations across all of them (save, sync, merge back), and still allows work on a single instance. An app may use only part of a database; it simply queries what it needs, and the tables it ignores pass through every operation unchanged (D41). Everything the library builds itself (outcomes, reports, status, diffs, logs, hints) is JSON-serializable using the encoding of D31. Rows returned by `query` and `execute` keep native JavaScript values (D31).

**Non-goals**

- No automatic conflict resolution. Conflicts are resolved only through an explicit resolutions plan or `force`.
- No mapping of query results into domain structures. That belongs to the host application.
- No cross-file atomicity. DoltLite cannot write two files in one transaction.
- No remote operations (push, pull, clone) in the core.
- No cherry-pick or revert inside a workspace in v1 (D39). A host can use them through a standalone `DoltLiteInstance`.
- No direct version-control writes through `execute` or `query` on a workspace (D39). Agents and programmers change version-control state only through library methods.
- No support for `dolt_nonlocal_tables` in v1 (D29).
- No garbage collection. The host runs `dolt_gc` itself when it wants space back (D34).

## 2. Runtime, driver and packaging

- Runtimes: Node.js and Bun. Minimum versions are to be taken from the `@dolthub/doltlite` documentation (D22).
- The only supported driver is `@dolthub/doltlite`, a peer dependency (D1). Stock `better-sqlite3` and `bun:sqlite` have no `dolt_*` functions and are not supported.
- A thin adapter interface exists so the driver can be mocked in tests. It follows the `node:sqlite` style. The default adapter wraps `@dolthub/doltlite`.
- **The driver must provide `setAuthorizer`** (D26). If it does not, `new Workspace(...)` throws `UNSUPPORTED_DRIVER`. Test 28 checks this on Node and Bun.
- DoltLite has no WAL. Do not configure WAL. `PRAGMA journal_mode` reports `wal` and ignores changes.
- Every connection sets `PRAGMA busy_timeout`, readers included, because a peer's commit publish briefly blocks readers. The native value is a short slice, `min(busyTimeoutMs, 100)` ms, and the library retries busy errors asynchronously until `busyTimeoutMs` (default 5000) has passed (D33, section 3.4).
- **SQL is always built safely** (D32): values are bound parameters, identifiers go through one quoting helper, and ref arguments to table-valued functions are bound.
- One ESM-only package with subpath exports: `.` (core) and `./hints` (D22, D40). No top-level `await` anywhere. No dual build. CommonJS apps use `require()` on Node versions that allow it, or `await import()`.
- The version-control surface is SQL: `SELECT dolt_commit(...)`, never `CALL`. The library never uses `dolt_commit --force` (D14).

* Committer identity (D23): `WorkspaceOptions.committer` is applied with `dolt_config('user.name', ...)` and `dolt_config('user.email', ...)` on every connection that can write. Without it DoltLite records `doltlite` and an empty email.

## 3. Core concepts and shared state

### 3.1 Instance and connections (D2)

A `DoltLiteInstance` is one workspace's view of one database file. It owns:

- a **sandbox connection**, opened on the file with the branch given explicitly as `<file>@<branch>`. It always stays on the sandbox branch.
- a **merge connection**, opened on demand as `<file>@<source>`, used by `mergeBack`, `previewMerge` and for deleting the sandbox. It is closed when the operation ends.

Connections are never shared between workspaces, even for the same file. The library never relies on the default branch: a bare open lands on `dolt_default_branch()`, so every open names its branch (D19). The file path and branch name are kept as separate fields, and the open string is built by the library (branch names may contain `@`). Callers pass plain file system paths; `file:` URIs are refused with `INVALID_ARGUMENT` (D34).

The sandbox connection carries the execution guard (section 3.5) whenever it runs caller-supplied SQL.

### 3.2 Process-wide registry (D2, D22)

Stored on `globalThis` under `Symbol.for('doltlite-workspace.registry')`, so duplicate installs share it. It holds:

- `formatVersion: 1`. A library copy that finds an incompatible version throws at first use instead of silently keeping a separate mutex (D34).
- one **write mutex per canonical file path** (`fs.realpath`, so symlinks and relative paths share one mutex). The key is the plain file path, without any `@<branch>` suffix. The mutex covers a whole transaction, including `await` points. Standalone `DoltLiteInstance` objects use the same mutexes for writes.
- the in-process notification registry for the hints module.

### 3.3 Per-connection queue (D8)

Every connection has one ordered operation queue. Operations on the same connection run one at a time, and a transaction holds the queue for its whole duration. All public methods that touch a database return a `Promise`. The underlying driver calls are synchronous and are only wrapped.

### 3.4 Locking rules

- Writers take the file mutex first, then the connection queue. Reads take only the queue, never the mutex.
- An operation that needs several files acquires their mutexes in **sorted absolute-path order** and releases them in a `finally` block. This prevents deadlock between concurrent merges in one process, and between processes that all use this library.
- Internal helpers called while a mutex is held must use "already locked" variants. The mutex is not re-entrant.
- Transactions that must own DoltLite's write lock for their whole duration (the prepare phases of `mergeBack` and `syncFromSource`, and multi-statement `execute`) start with **`BEGIN IMMEDIATE`**, never a plain `BEGIN` (D24). A deferred `BEGIN` takes no lock until the first write, so a peer could write in between, and a transaction that already read a snapshot cannot upgrade to a writer after a peer advanced the store (`SQLITE_BUSY_SNAPSHOT`).
- Pre-checks of multi-instance operations run **after** all their mutexes are held, never before (D27).
- **Busy handling (D33).** The native busy timeout is a short slice (`min(busyTimeoutMs, 100)` ms) so a synchronous wait never freezes the event loop for long. The library retries busy errors asynchronously with backoff until `busyTimeoutMs` has passed, but only at safe restart points: `BEGIN IMMEDIATE`, a single autocommit statement (including an autocommit `dolt_*` call), and reads outside a transaction. For each `COMMIT` statement the native timeout is raised to the full `busyTimeoutMs` for that statement only, because a writer's `COMMIT` waits for open readers and readers are short. A busy error inside an open transaction is never retried statement by statement: the call rolls back and throws with `retryable: true`.
- Cross-process contention is handled by this busy handling and the retry classification in section 7. A peer that waits on a held lock fails after `busyTimeoutMs`. It does not wait forever.

### 3.5 Execution guard (D26)

Installed on every workspace-owned connection while it runs caller-supplied SQL (`query`, `queryInstance`, `execute`, `executeInstance`, `getInstance(id).query/execute`). The library's own internal statements run with the guard off. The guard is an authorizer (`setAuthorizer`) and is default-deny for anything that could leave the sandbox:

| Action | Rule |
|---|---|
| `SQLITE_FUNCTION` named `dolt_*` | Refused unless on the read-only allowlist (D39): `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`. Everything else, including future functions, is refused. |
| `SQLITE_INSERT` / `SQLITE_UPDATE` / `SQLITE_DELETE` on `dolt_nonlocal_tables`, `dolt_workspace_<table>`, `dolt_conflicts_<table>` or `dolt_constraint_violations_<table>` | Refused (D26, D39). `dolt_docs`, `dolt_ignore` and `dolt_tests` stay writable like ordinary tables. |
| Reads of DoltLite system tables and table-valued functions | Allowed. |
| `SQLITE_ATTACH`, `SQLITE_DETACH` | Refused. |
| `SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT` | Refused with `TRANSACTION_CONTROL_NOT_ALLOWED`. |
| `SQLITE_PRAGMA` assigning `query_only`, `busy_timeout`, `trusted_schema` or `writable_schema` | Refused. Reading any pragma is allowed. |
| Everything else | Allowed. |

All refusals other than transaction control use the library error code `NOT_ALLOWED_IN_WORKSPACE`, naming the refused function, table or action. The allowlist is a named exported constant and is listed in the documentation and in `WORKSPACE_AGENT_GUIDE`. A standalone `DoltLiteInstance` has no guard.

## 4. Branch model

### 4.1 Source branch resolution (D7)

Resolved during `attachInstance`, in strict order:

1. `InstanceAttachOptions.sourceBranch`
2. `InstanceAttachOptions.config.defaultSourceBranch`
3. `WorkspaceOptions.defaultSourceBranch`

If none yields a name, throw `NO_SOURCE_BRANCH`. The resolved branch must exist in `dolt_branches`, otherwise throw `SOURCE_BRANCH_MISSING`.

### 4.2 Sandbox naming (D17)

- All instances in a workspace use the same sandbox branch name.
- Prefix: `WorkspaceOptions.sandboxPrefix`, default `ws-`.
- Generated name: `<prefix><id>` with a short random id. It must never be 40 hex characters or violate git-style branch rules.
- A custom `sandboxBranchName` is used verbatim, but must start with the prefix, otherwise throw `INVALID_SANDBOX_NAME`. DoltLite's own `invalid branch name` error passes through raw.
- Rejected by DoltLite: empty names; `HEAD`, `head`, `WORKING`, `STAGED`, `-`, `@`; 40 hex characters; a leading or trailing `/`; a trailing `.`; a component starting with `.` or ending in `.lock`; and space, control characters, `:`, `?`, `[`, `\`, `^`, `~`, `*`, `..`, `@{`.

### 4.3 Creation and resume (D5, D6, D19)

- **Validate the path and file first (D24, D34).** A `file:` URI is refused with `INVALID_ARGUMENT`. The file must exist, otherwise throw `FILE_NOT_FOUND`; the library never creates a database silently. It must not be `:memory:` or a shared in-memory name (`UNSUPPORTED_DATABASE`). `SELECT doltlite_engine()` must return `prolly`, otherwise throw `NOT_A_DOLTLITE_DATABASE` (stock SQLite files open as stock, where `dolt_*` functions fail).
- List branches with `SELECT name, hash, dirty, latest_commit_date FROM dolt_branches`.
- If the sandbox name exists: throw `SANDBOX_EXISTS` unless `resume: true`.
- Create with `dolt_branch('<sandbox>', '<source>')` (starts at the source's committed tip; uncommitted edits on the source are not included), then move the connection with `dolt_connect_branch('<sandbox>')`.
- With `resume: true`, attach to the existing branch. Uncommitted work on it stays visible. The caller must pass the same source-branch values as the original session. The library stores nothing about the source branch. It only checks that the resolved source branch exists.
- **Nonlocal tables (D29).** After creating or resuming the sandbox, run `SELECT count(*) FROM dolt_nonlocal_tables` on the sandbox connection. If any rule exists, throw `UNSUPPORTED_DATABASE` naming `dolt_nonlocal_tables` (and clean up as below).
- If attach fails after the branch was created, delete the branch it created and report the original error.
- **Resume when the sandbox is missing (D35):** with `resume: true`, if the sandbox branch does not exist on this instance, throw `SANDBOX_MISSING` (naming the instance, file and branch, and saying it may come from a crash part-way through attach or destroy, or from a wrong sandbox name). Create nothing. The caller attaches that instance again without `resume`.
- **Never use `dolt_checkout(name)`** to switch to an existing branch: it restores a table when `name` is a table name and would discard edits. Use `dolt_connect_branch(name)` or open `<file>@<branch>`.

## 5. Public API

```ts
// Adapter (D1). Mirrors the node:sqlite API that @dolthub/doltlite reproduces.
// Exact member names are confirmed against the installed driver's typings in
// the implementation's first phase; the adapter hides any differences.
export type AuthorizerCallback = (
  actionCode: number, arg1: string | null, arg2: string | null,
  dbName: string | null, triggerOrView: string | null) => number;   // SQLITE_OK | SQLITE_DENY | SQLITE_IGNORE
export interface IStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  readonly sourceSQL: string;            // sqlite3_sql: text of the prepared statement only (D34)
  columns(): { name: string }[];         // empty for statements that return no rows (D34)
  setReadBigInts(enabled: boolean): void;   // D31
}
export interface IDatabaseConnection {
  prepare(sql: string): IStatement;
  exec(sql: string): void;
  close(): void;
  readonly isTransaction: boolean;       // D27
  setAuthorizer(callback: AuthorizerCallback | null): void;   // D26
}
export interface IDatabaseDriverAdapter {
  /** A plain file path, or "<file>@<branch>" built by the library.
   *  readOnly is used by the hints module (D24). */
  open(target: string, options?: { readOnly?: boolean }): IDatabaseConnection;
}
export const doltliteAdapter: IDatabaseDriverAdapter; // wraps @dolthub/doltlite

// Options
export interface WorkspaceOptions {
  defaultSourceBranch?: string;   // tier 3
  sandboxBranchName?: string;     // full name, must start with sandboxPrefix
  sandboxPrefix?: string;         // default "ws-"
  busyTimeoutMs?: number;         // default 5000
  committer?: { name: string; email?: string };   // D23, applied with dolt_config
}
export interface InstanceConfig { defaultSourceBranch?: string }   // tier 2 (D7)
export interface InstanceAttachOptions {
  sourceBranch?: string;          // tier 1
  config?: InstanceConfig;
  resume?: boolean;               // D5, D6, D35
}


// Resolution vocabulary: "sandbox" and "source" (the library maps them to
// ours/theirs per operation, because roles differ between merge and sync).
export type Side = "sandbox" | "source";
export type RowChoice = { pk: Record<string, unknown>; take: Side };
export interface ResolutionPlan {
  [instanceId: string]: {
    default?: Side;
    tables?: { [table: string]: Side | { rows: RowChoice[] } };
  };
}
export interface MergeBackOptions { force?: boolean; resolutions?: ResolutionPlan }
export interface SyncOptions { force?: boolean; resolutions?: ResolutionPlan }

// Reports (all JSON-serializable; user cell values encoded with toJsonValue, D31)
export interface ConflictReport {
  instanceId: string; sourceBranch: string; sandboxBranch: string;
  sourceDirty: boolean;
  dataConflicts: { table: string; count: number; rows?: unknown[] }[];
  schemaConflicts: { table: string; description: string }[];
  constraintViolations: { table: string; count: number }[];
}
export interface MergePreview { clean: boolean; instances: ConflictReport[] }
export interface InstanceOutcome {
  instanceId: string;
  status: "succeeded" | "failed" | "skipped";
  detail?: string;
  commitHash?: string;
  error?: { message: string; retryable: boolean };
}
export interface ExecuteResult {
  changes: number;
  lastInsertRowid: number | string;   // string when outside the safe integer range (D31)
  rows?: unknown[];                    // native values; absent for multi-statement calls (D34)
}

// D31: JSON encoding for user values. bigint -> decimal string,
// Uint8Array -> { "$base64": "..." }, everything else unchanged.
export function toJsonValue(value: unknown): unknown;

// D26: the dolt_* functions callers may use through query/execute on a workspace.
export const WORKSPACE_ALLOWED_DOLT_FUNCTIONS: readonly string[];

// D38: static guide to this library for agents. Describes only the library,
// never DoltLite. The database's own AGENT.md is never read or returned.
export const WORKSPACE_AGENT_GUIDE: string;
export interface WorkspaceDescription {
  sandboxBranch: string;
  sandboxPrefix: string;
  instances: InstanceStatus[];   // section 6.6
}

export class Workspace {
  constructor(options?: WorkspaceOptions, adapter?: IDatabaseDriverAdapter);
  readonly sandboxBranchName: string;

  attachInstance(id: string, filePath: string, options?: InstanceAttachOptions): Promise<void>;
  detachInstance(id: string, options?: { discard?: boolean }): Promise<void>;   // D11
  getInstance(id: string): DoltLiteInstance;   // in-memory lookup

  queryInstance(id: string, sql: string, params?: unknown[]): Promise<unknown[]>;   // read-only, D9
  executeInstance(id: string, sql: string, params?: unknown[]): Promise<ExecuteResult>;

  describe(): Promise<WorkspaceDescription>;                     // D38
  listInstances(): Promise<InstanceInfo[]>;                     // D15
  status(): Promise<InstanceStatus[]>;
  diff(options?: DiffOptions): Promise<InstanceDiff[]>;
  log(options?: LogOptions): Promise<InstanceLog[]>;

  saveWork(message: string): Promise<InstanceOutcome[]>;        // D4
  previewMerge(options?: { includeRows?: boolean; rowLimit?: number }): Promise<MergePreview>;
  mergeBack(options?: MergeBackOptions): Promise<InstanceOutcome[]>;   // D3, D14, D20
  previewSync(options?: { includeRows?: boolean; rowLimit?: number }): Promise<MergePreview>;
  syncFromSource(options?: SyncOptions): Promise<InstanceOutcome[]>;  // D18

  destroy(options?: { discard?: boolean }): Promise<void>;       // D10
}

export class DoltLiteInstance {
  constructor(filePath: string, adapter: IDatabaseDriverAdapter,
              options?: {
                id?: string;              // default: the canonical file path (D34)
                branch?: string;          // standalone only; default: the default branch
                busyTimeoutMs?: number;
                committer?: { name: string; email?: string };
              });
  readonly id: string; readonly filePath: string;
  query(sql: string, params?: unknown[]): Promise<unknown[]>;          // read-only, one statement; guarded when workspace-owned
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult>;     // D13; guarded when workspace-owned
  branch(name: string, startPoint?: string): Promise<void>;
  checkout(branch: string): Promise<void>;     // dolt_connect_branch; throws on a workspace-owned instance
  currentBranch(): Promise<string>;            // active_branch()
  add(pathspec?: string): Promise<void>;       // no argument: '-A' (D34)
  commit(message: string): Promise<string>;    // raw scalar: the hash, or a status string (D24)
  merge(branch: string): Promise<{ success: boolean; conflicts?: ConflictReport }>;   // throws on a workspace-owned instance (D34)
  status(): Promise<StatusRow[]>;
  close(): Promise<void>;
}
```

The supporting types `InstanceInfo`, `InstanceStatus`, `DiffOptions`, `InstanceDiff`, `LogOptions`, `InstanceLog` and `StatusRow` are defined in section 6.6.

## 6. Behavior of each operation

### 6.1 `execute` and `query` (D9, D13)

- **Guard.** On workspace-owned connections, both run under the execution guard (section 3.5).
- **Counting statements (D34).** The library prepares the string and compares the prepared statement's source text (`sourceSQL`, i.e. `sqlite3_sql`) with the input. If the remainder holds anything other than whitespace, semicolons and comments, the string has several statements. Statements that return rows are detected from the prepared statement's column list. Test 11 confirms the driver behavior.
- `query` and `queryInstance` accept **exactly one statement**; more is `INVALID_ARGUMENT` (D26). They run with `PRAGMA query_only=1` turned on for the call and off again in a `finally` block. DoltLite documents that `query_only` covers every `dolt_*` function that would write (`dolt_add`, `dolt_commit`, `dolt_merge`, `dolt_branch`, `dolt_tag`, `dolt_gc` and others), with `attempt to write a readonly database`, and that error passes through raw.
- `execute` takes the file mutex (3.4). A single statement runs with its parameters. A multi-statement string runs without parameters, wrapped by the library in one `BEGIN IMMEDIATE` / `COMMIT`, and a failure rolls back the whole string.
- `execute` returns `{ changes, lastInsertRowid }`, plus `rows` (native values, D31) for a single statement that produces rows. A multi-statement call returns no `rows`; its `changes` is the difference in `total_changes()` before and after, and `lastInsertRowid` comes from `last_insert_rowid()` (D34).
- Transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`) is refused by the guard with `TRANSACTION_CONTROL_NOT_ALLOWED`. There is no keyword matching, so `CREATE TRIGGER … BEGIN … END` works.
- After every `execute`, the library checks that `active_branch()` is still the sandbox. If not, it reconnects to the sandbox and throws (D26).
- Writes change only the sandbox's working set. They become history when `saveWork` commits them.
- Version-control state changes are not possible through `execute` on a workspace (D39). Use `saveWork`, `syncFromSource`, `mergeBack` and the other methods.

### 6.2 `saveWork(message)` (D4)

An empty or whitespace-only message is rejected with `INVALID_ARGUMENT` before anything runs. Then, for each instance in turn, under that file's mutex and in autocommit (D28):

1. Run `SELECT dolt_commit('-A', '--skip-empty', '-m', ?)` with the message bound.
2. A result of `0` means nothing was staged: mark the instance `skipped`. A 40-character lowercase hex result is the `commitHash`. Anything else goes to `detail`.

Tables matched by `dolt_ignore` are never committed; `status()` reports them as `ignoredChanges` (D29).

A failure on one instance does not stop the others. If any instance failed, throw `WorkspaceOperationError` listing every instance's outcome. The call is safe to repeat. There is no cross-instance atomicity, and this is documented.

### 6.3 `mergeBack(options)` (D3, D14, D20)

Goal: merge each sandbox into its source branch, all instances or none.

**Step 0. Lock.** Acquire all file mutexes in sorted path order. Every later step runs while they are held (D27).

**Pre-checks** (nothing is changed if one fails):

- Every instance's sandbox has no uncommitted changes (`dolt_status` empty). Otherwise refuse with `UNSAVED_WORK`; the caller runs `saveWork` first. Content in tables matched by `dolt_ignore` does not count here (D29).
- Every source branch has `dirty = 0` in `dolt_branches`. Otherwise refuse with `SOURCE_DIRTY`, naming the instances (D20). This check is repeated inside each open transaction right after `BEGIN IMMEDIATE`. It is reliable there, because the transaction already holds the write lock, so no peer can make the source dirty.

**Prepare phase.** For each instance, on its merge connection (on the source branch):

1. `BEGIN IMMEDIATE`. This takes the write lock on this file now (with the busy retries of 3.4). If it still fails with a busy error after `busyTimeoutMs`, roll back every instance already prepared and report that instance as failed and retryable.
2. Skip the instance if its sandbox is already contained in the source (`dolt_log('<source>..<sandbox>')` is empty). This makes the whole operation idempotent.
3. Record `dolt_hashof('HEAD')`. Then run `SELECT dolt_merge('--no-ff', '--no-commit', ?)` with the sandbox name bound. Always inside an explicit transaction, because in autocommit a conflicting merge is rolled back and the conflict state is lost.
   - The call **raises an error when it finds conflicts** (`Merge has N conflict(s)…`) and leaves the transaction open. Catch it, confirm the transaction is still open, and continue (D27). Recording constraint violations may or may not raise an error; treat both cases alike (test 30).
   - Any other error, or a transaction that is no longer open, is a failure of this instance: roll back every prepared instance and report the error.
   - Read `dolt_hashof('HEAD')` again. If it moved, the merge was applied durably (a fast-forward): prepare no further instance, roll back the others, and report this instance as `succeeded` with detail `fast-forwarded during prepare`.
4. Apply `resolutions` (and `force`, which means `default: 'sandbox'` for every instance, D3b). Precedence: explicit resolutions over `force`.
5. Collect `dolt_conflicts` (data), `dolt_schema_conflicts` and `dolt_constraint_violations` (D14).

**Decision point.** If any instance still has a data conflict, schema conflict or constraint violation, roll back every open transaction on every instance (`ROLLBACK`; do not rely on `dolt_merge('--abort')`) and throw `WorkspaceOperationError` with the full `ConflictReport` list. Nothing is committed anywhere.

**Commit phase.** If all are clean, on each instance in turn run `dolt_add('-A')`, then `SELECT dolt_commit('-m', ?)` with the merge message bound, then immediately `COMMIT` to close the empty transaction that `dolt_commit` opens (D27). If one instance's commit fails, keep committing the remaining prepared instances, then throw with outcomes showing which instances committed and which did not; re-running `mergeBack` finishes the rest. The sandbox branches are never deleted by `mergeBack`.

**Resolution mapping.** In `mergeBack` the merge connection is on the source, so `source` = ours and `sandbox` = theirs.

- Table-level: `dolt_conflicts_resolve('--ours' | '--theirs', ?)` with the table name bound.
- Row-level (D30). Only `DELETE FROM dolt_conflicts_<table> WHERE dolt_conflict_id = ?` is supported, and it keeps the current working value (the connection's own side, "ours").
  - **Matching:** `RowChoice.pk` is keyed by the base table's primary-key column names. Map them to the conflict table's `base_*`, `our_*` and `their_*` columns by reading `PRAGMA table_xinfo` on both tables and matching by position, which handles DoltLite's `_1`, `_2` collision suffixes. A `pk` that matches no conflict row is `INVALID_ARGUMENT`.
  - **Keep ours:** delete the conflict row.
  - **Take theirs:** if `their_diff_type` is `removed`, delete the real row by primary key; if `our_diff_type` is `removed`, insert the `their_*` values; otherwise update the real row by primary key with the `their_*` values. Then delete the conflict row.
  - **Keyless tables:** row-level resolution is `INVALID_ARGUMENT`; use table-level resolution.
  - **Rows not named** follow the table choice, then the instance `default`, then `force`. Anything left stays a reported conflict.
  - Writing the real table fires the user's triggers. This is documented, not prevented.
- Resolving does not stage anything. Staging happens through `dolt_add('-A')`, which is safe because of the dirty-source check.
- Schema conflicts, a changed primary key, and constraint violations cannot be forced or resolved by choosing a side. Report the table by name.

**`previewMerge`** runs the same pre-checks and prepare phase, collects the report (with rows when `includeRows` is set), and always rolls back.

### 6.4 `syncFromSource(options)` and `previewSync()` (D18)

Same algorithm as `mergeBack`, with these differences:

- The merge runs on the **sandbox connection**, inside `BEGIN IMMEDIATE`: `dolt_merge('--no-ff', '--no-commit', '<source>')`.
- Roles are reversed: `sandbox` = ours, `source` = theirs. `force: true` keeps the sandbox's work (`default: 'sandbox'`, same rule as D3b).
- Pre-check: the sandbox has no uncommitted changes (`UNSAVED_WORK`). The source branch may be dirty; the merge reads only its committed tip.
- Skip an instance whose sandbox already contains the source (`dolt_log('<sandbox>..<source>')` is empty).
- After the merge in the prepare phase, check `dolt_nonlocal_tables`. If the source introduced any rule, roll back every instance and report `UNSUPPORTED_DATABASE` (D29).
- Only the sandbox changes. The source branch is never touched.
- All other steps, including the D27 corrections (lock first, conflict error handling, HEAD check, closing the transaction after `dolt_commit`, continuing after a partial commit failure), are the same as in 6.3.

### 6.5 `attachInstance`, `detachInstance`, `destroy` (D10, D11, D19)

`attachInstance`: resolve and check the source branch (4.1), check or create the sandbox (4.3), set `busy_timeout`, register the instance.

`detachInstance(id, { discard })` and `destroy({ discard })` use one rule:

1. **Guard** (skipped with `discard: true`): an instance has unmerged work if `dolt_log('<source>..<sandbox>')` is non-empty, or `dolt_status` is non-empty, or `dolt_hashof_db('WORKING')` differs from `dolt_hashof_db('HEAD')` (uncommitted content in tables matched by `dolt_ignore`, D29). If any instance has unmerged work, throw `UNMERGED_WORK` naming them and saying which kind, delete nothing, and leave all connections open.
2. Close the sandbox connection (or move it off the sandbox). A branch checked out by any other connection blocks `-d`.
3. From a connection on the source branch run `dolt_branch('-d', '<sandbox>')`; with `discard: true` run `-D`. `-d` also refuses the current and default branches, an unmerged branch, and a branch in use by another session (`unsafe to delete or rename branches in use in other sessions; use --force to force the change`). `-D` deletes even if unmerged or checked out elsewhere.
4. Close the remaining connections and unregister.

Deletion across instances is not atomic. A partial failure is reported per instance, and the call can be repeated. Only sandbox branches are ever deleted; never source branches or data. On Windows and for in-memory databases, branch-in-use detection is unavailable and `-d` refuses branches with uncommitted changes instead.

### 6.6 Read-only helpers (D15)

All run under `query_only`.

```ts
export interface InstanceInfo { id: string; filePath: string; sandboxBranch: string; sourceBranch: string }
export type StatusRow = { table_name: string; staged: boolean; status: "new table" | "modified" | "deleted" };
export interface InstanceStatus extends InstanceInfo {
  uncommitted: StatusRow[];
  unmergedCommits: number;   // count of dolt_log('<source>..<sandbox>')
  behindSource: number;      // count of dolt_log('<sandbox>..<source>')
  sourceDirty: boolean;      // dolt_branches.dirty of the source branch
  ignoredChanges: boolean;   // D29: dolt_hashof_db('WORKING') != dolt_hashof_db('HEAD') while dolt_status is empty
}
export interface DiffOptions {
  instanceId?: string; tables?: string[];
  includeRows?: boolean; includeUncommitted?: boolean;
  limit?: number; offset?: number; format?: "rows" | "patch";
}
export interface InstanceDiff {
  instanceId: string;
  tables: { name: string; diffType: string; primaryKeyChanged?: boolean;
            stat?: Record<string, number>; rows?: unknown[]; patch?: string[]; }[];
}
export interface LogOptions { instanceId?: string; limit?: number }
export interface InstanceLog { instanceId: string; commits: Record<string, unknown>[] }
```

- `diff` uses `dolt_diff_summary('<source>...<sandbox>')` and `dolt_diff_stat` for tables, `dolt_diff_<table>('<source>...<sandbox>')` for rows, `dolt_diff_<table>` with `to_commit = 'WORKING'` for uncommitted changes, and `dolt_patch` for the SQL form. The three-dot range means "from the merge base to the sandbox".
- A table whose primary key set changed: `dolt_diff_stat` emits one all-zero row, `dolt_diff_summary` omits it, and naming it is an error. Report such tables with `primaryKeyChanged: true` and no row detail.
- `log` uses `dolt_log('<source>..<sandbox>')`, two dots, so only the sandbox's own commits appear.
- `describe()` (D38) returns `{ sandboxBranch, sandboxPrefix, instances }`, where `instances` is the `status()` result. It is the one-call summary an agent reads next to `WORKSPACE_AGENT_GUIDE`.
- Ranges are bound as parameters (`dolt_log(?)`, `dolt_diff_summary(?)`) and table names in `dolt_diff_<table>` are quoted with the identifier helper (D32).
- Row values in diffs and logs use the JSON encoding of D31.

## 7. Error model (D12)

- **Single-instance calls** rethrow the native DoltLite error object unchanged. The library only attaches the properties `instanceId` and `retryable`. Messages are never rewritten or prefixed.
- `retryable` is true for `SQLITE_BUSY`, for `SQLITE_BUSY_SNAPSHOT` (message `database is locked`), and for `cannot commit: database is busy or branch HEAD changed. Please retry your transaction.`, and false otherwise. "Retryable" means: restart the whole call from the beginning. The library has already rolled the transaction back, and a statement cannot simply be re-run inside a transaction that hit a snapshot error. Because the library already retries at safe points (3.4, D33), a retryable error reaches the caller only after `busyTimeoutMs` has run out. Detection uses the driver's error code where it supplies one, and the message text otherwise (to verify).
- **Multi-instance calls** (`saveWork`, `mergeBack`, `previewMerge`, `syncFromSource`, `previewSync`, `destroy`, and `attachInstance` when it must clean up) throw one `WorkspaceOperationError`. It carries `operation`, `outcomes: InstanceOutcome[]`, and for merge-like operations the `ConflictReport[]`. Each failed outcome keeps the raw native error as `cause` and its unchanged message in `error.message`. Outcomes are JSON-serializable apart from `cause`.
- **Library errors** are plain typed errors with a `code` and a clear message, not presented as DoltLite errors: `NO_SOURCE_BRANCH`, `SOURCE_BRANCH_MISSING`, `SANDBOX_EXISTS`, `SANDBOX_MISSING`, `INVALID_SANDBOX_NAME`, `UNSAVED_WORK`, `SOURCE_DIRTY`, `UNMERGED_WORK`, `TRANSACTION_CONTROL_NOT_ALLOWED`, `NOT_ALLOWED_IN_WORKSPACE`, `FILE_NOT_FOUND`, `UNSUPPORTED_DATABASE`, `UNSUPPORTED_DRIVER`, `NOT_A_DOLTLITE_DATABASE`, `INVALID_ARGUMENT`. They are not retryable by themselves.

## 8. Optional module: hints (`./hints`; D16, D17, D19)

Built after the core. Advisory only: hints never block anything, and `mergeBack` and `previewMerge` stay the authority (D3, D14).

```ts
export interface ConflictHint {
  instanceId: string;
  kind: "sandbox-overlap" | "source-moved";
  level: "table" | "row";
  otherBranch?: string;                  // for sandbox-overlap
  otherState?: "committed" | "uncommitted";
  table: string;
  pk?: Record<string, unknown>;          // row level only
}
export function enableHints(workspace: Workspace, options?: { includeUncommitted?: boolean }): Hints;
export interface Hints {
  conflictHints(): Promise<ConflictHint[]>;
  on(event: "conflict-risk", handler: (hints: ConflictHint[]) => void): void;
  watch(options: { intervalMs: number }): void;   // opt-in polling, off by default
  stop(): void;
}
```

**How it works**

- Other workspaces' sandboxes are the branches whose name starts with the sandbox prefix, excluding this workspace's own. Compare the prefix with `substr`, not `LIKE`, because a custom prefix may contain `_`.
- Cheap poll: `SELECT name, hash, dirty, latest_commit_date FROM dolt_branches`. A changed `hash` means a new commit. `dirty = 1` means uncommitted changes exist. Compute diffs only when something changed. SQLite commit hooks cannot be used: ref moves (`dolt_commit`, `dolt_branch`, `dolt_tag`, `dolt_checkout`, `dolt_reset('--hard')`) fire none (D24).
- Table level: tables changed by this sandbox (`dolt_diff_summary('<source>...<sandbox>')`) that another sandbox also changed (`dolt_diff_summary('<source>...<other>')`). Row level: intersection of primary keys from `dolt_diff_<table>('<source>...<other>')`.
- `kind: "source-moved"`: the source branch changed the same tables or rows since the merge base (`<sandbox>...<source>`).
- Uncommitted row-level detail of another branch is read through a **read-only connection** on `<file>@<other>`, opened with `readOnly: true`. Such a connection never blocks a writer and still sees a peer's committed and uncommitted work (D24). It is opt-in (`includeUncommitted`) and short-lived (open, read, close): a writer's `COMMIT` waits for open readers up to its busy timeout, and a branch checked out by another connection may block that workspace's `destroy()` (whether a read-only connection counts is a test item).
- Same-process workspaces are notified instantly through the shared registry (triggers: `saveWork`, a successful `mergeBack`, attach, detach). Other processes are detected only through `watch`.
- Table-level hints can be false alarms (same table, different rows).
- "Source moved" hints may name tables the app ignores (D41). That is expected noise.

## 9. Removed: the tools module (D40)

There is no `./tools` entry point. The library is a pure TypeScript code API around DoltLite. It never calls an LLM or any other third-party service, and it ships no function-calling definitions, dispatcher or permission profiles. Developers who let their own agents use the library call its methods from their own code, under their own control, and can give those agents `WORKSPACE_AGENT_GUIDE` and `describe()` (D38). The execution guard (3.5) protects every caller, human or agent, equally.

## 10. DoltLite behavior the code relies on

- Each connection has its own branch. A branch's working set is shared by every connection on that branch. Switching branches never carries or refuses uncommitted work.
- `dolt_commit`, and any merge, cherry-pick, revert or rebase that completes, commits the enclosing SQL transaction and begins a new one. A `dolt_commit` with nothing to commit does so too.
- `ROLLBACK` does not undo `dolt_branch`, `dolt_tag`, `dolt_reset`, `dolt_checkout -b`, or a completed commit or merge.
- Conflicts exist only inside an open transaction. In autocommit a conflicting merge is rolled back. Inside `BEGIN`: `dolt_conflicts`, `dolt_conflicts_<table>` and `dolt_schema_conflicts` are populated; `dolt_commit` fails with `cannot commit: unresolved merge conflicts`; `COMMIT` fails with `constraint failed`. Conflicts are never written to disk.
- Constraint violations persist inside `BEGIN` and block `dolt_commit`. In autocommit the merge is rolled back.
- `dolt_conflicts_resolve('--ours' | '--theirs', table, ...)` resolves whole tables. Only `DELETE` is supported on `dolt_conflicts_<table>`. Resolving does not stage; `dolt_add('-A')` does. Schema conflicts and changed primary keys cannot be auto-resolved.
- One durable writer per file. A peer's open write transaction makes other writers fail with `database is locked` (`SQLITE_BUSY`). A `dolt_commit` can fail with `cannot commit: database is busy or branch HEAD changed. Please retry your transaction.` A peer's commit publish briefly blocks readers.
- A write transaction may not touch two file-backed databases (`atomic commit across multiple file-backed databases is not supported`). Never `ATTACH` several files to one connection.
- `dolt_*` commands are direct-only: not allowed in views, triggers, generated columns or indexes.
- Revision syntax: `a..b` and `a...b` as described in 6.6. `HEAD` is the tip of the connection's branch; `head` is an error. `WORKING` and `STAGED` are rejected by anything that needs a commit (`dolt_log`, `dolt_merge_base`, `dolt_hashof`).
- The default branch cannot be deleted and cannot be a sandbox.

* A version-control command that changes the database is one write transaction: it takes the write lock when it starts, holds it until it finishes, and publishes once. A long merge therefore blocks other writers on that file for its whole run.
* A connection opened read-only never blocks a writer and still sees a peer's committed and uncommitted work. A writer's `COMMIT` waits for open readers up to its busy timeout.
* A transaction that has read a snapshot cannot upgrade to a writer after a peer advanced the store (`SQLITE_BUSY_SNAPSHOT`, message `database is locked`). A working set is never replaced unread: a connection's publish is refused unless it replaces the working set it last read or wrote. Two connections on one branch therefore get refused writes instead of silent overwrites.
* A connection on a branch that a peer deleted can still read its snapshot, but its writes fail naming the missing branch. Connecting to an existing branch recovers it.
* SQLite commit and rollback hooks do not fire for ref moves. Observe branch movement through `dolt_branches`, `dolt_log` or `active_branch()`.
* Stock SQLite files open on the stock engine, and `dolt_*` functions fail there (`dolt version-control features are not available on stock SQLite databases`). `SELECT doltlite_engine()` returns `prolly` or `orig`.
* `dolt_commit` returns a scalar: the commit hash, or a status string.
* `dolt_config('user.name', ...)` sets the committer per connection. The default is `doltlite` with an empty email.
* Implicit rowids come from a counter shared by every branch, so inserts without a primary key merge cleanly. A merge involving a primary-key change, or a derived index the engine cannot rebuild, is refused rather than approximated.
* `dolt_docs` rows (including the default `AGENT.md`) are ordinary versioned rows. They can appear in diffs and conflicts.
* Branches of one file attached in one connection (`ATTACH 'file.db/branch'`) commit together as one root. The library does not use this.

Added from the remaining pages (D25):

* Inside `BEGIN`, a conflicting `dolt_merge` raises `Merge has N conflict(s). Resolve and then commit with dolt_commit.` and the transaction stays open.
* `dolt_merge('--no-commit')`: a possible fast-forward still advances `HEAD`. The combination with `--no-ff` is undocumented (test 1, D27).
* `dolt_commit('--skip-empty', ...)` returns `0` when nothing is staged. `-A` also stages new tables. `dolt_add('-A')` skips tables matched by `dolt_ignore`.
* `dolt_status` columns: `table_name`, `staged` (`1`/`0`), `status` (`new table`, `modified`, `deleted`). Ignored tables are hidden.
* `dolt_config` keys: `user.name`, `user.email`; per connection, not persisted.
* `dolt_connect_branch(name)` switches to an existing local branch with none of `dolt_checkout`'s side behavior.
* An authorizer sees each `dolt_*` call as `SQLITE_FUNCTION` and can refuse it; statements a command issues internally are not shown to it.
* `dolt_nonlocal_tables` redirects table names to another branch's working set; its rules are ordinary versioned rows.
* `dolt_hashof_db` accepts `WORKING` and `HEAD` and covers every table root, ignored tables included.
* `dolt_gc` is manual and needs exclusive access. Deleted branches keep their chunks until it runs.
* `dolt_reset` inside `BEGIN` ends the SQL transaction; `ROLLBACK` does not undo it.

## 11. Documentation the library must ship

1. **Transactions (D13):** one `execute` call is one atomic unit; no `BEGIN` / `COMMIT` across calls; parameters only for single statements; version-control functions end the transaction; no cross-instance atomicity; writes change the working set until `saveWork`.
2. **Crash recovery (D5, D6, D35):** sandbox branches survive a crash. Resume with `resume: true` and the same source-branch values, then run `mergeBack` again. An instance that throws `SANDBOX_MISSING` is attached again without `resume`. Hosts should persist their own workspace configuration (instance ids, file paths, source branches, sandbox name).
3. **Atomicity limits:** `saveWork`, the commit phase of `mergeBack`, `syncFromSource` and `destroy` are not atomic across files. All are safe to re-run.
4. **`force` and `discard`:** `force` makes the sandbox win on conflicting tables or rows only (D3b, D18). It cannot fix schema conflicts, changed primary keys or constraint violations (D14). `discard: true` deletes unmerged sandbox work (D10, D11) and uses `-D`, which also deletes a branch another session has checked out.
5. **Refusals:** `mergeBack` refuses when a source branch has uncommitted changes (D20).
6. **Naming:** the sandbox prefix rule and why (D17).
7. **Consuming the package from CommonJS and TypeScript (D22).**
8. **Platform note:** on Windows and for in-memory databases, branch-in-use detection is unavailable (D19).
9. **Hints are advisory** and table-level hints can be false alarms (D16).

**Also document** (added after reading the concurrency, compatibility and Dolt-difference pages):

- Committer identity: hosts should set a distinct `committer` per agent (D23).
- What `retryable` means: restart the whole call. The library has already rolled back.
- A long merge blocks other writers on that file for its whole run, and an open reader can delay a writer's `COMMIT` up to the busy timeout.
- After `discard: true`, another workspace parked on the deleted sandbox can still read, but its writes fail naming the missing branch.
- Two workspaces on one sandbox branch (resume) get refused writes with `database is locked` instead of silent overwrites.
- Not supported in v1: in-memory databases, stock SQLite files, lazy clones, remotes and credentials.
- Do not use SQLite commit hooks to observe branch changes.

**Also document** (added in v3):

- Apps that only use part of a database need nothing special: tables they never write pass through save, sync and merge unchanged (D41).
- `WORKSPACE_AGENT_GUIDE` itself is part of the documentation (D38). It is reviewed whenever the public API or the guard's allowlist changes, and a unit test checks that every method and error code it names exists. The library never surfaces the database's own `AGENT.md`.
- The execution guard (D26): what it refuses, the allowlist, and that a standalone `DoltLiteInstance` has no guard.
- Tables matched by `dolt_ignore` are never saved or merged; `destroy` treats their content as unmerged work (D29).
- `dolt_nonlocal_tables` is not supported in v1 (D29).
- Per-row resolution writes the real table and fires user triggers (D30).
- The JSON encoding of BLOBs and large integers, and `toJsonValue` (D31).
- The library never runs `dolt_gc`; deleted sandboxes keep their space until the host runs it (D34).
- Previews take write locks briefly and refuse on a dirty source (D34).

## 12. Test plan: items to verify against a real DoltLite database

Each item is a named integration test, run on Node and on Bun. A failing test sends us back to the Decision Log. The DoltLite pages most relevant to this library have been read (`transactions.md`, `concurrency.md`, `sqlite-compatibility.md`, `pragmas.md`, `dolt-differences.md`, `cli.md`, `refs.md`, branch, merge, diff, log, hash and constraint pages). These tests confirm behavior the pages leave unstated, or that depends on the installed driver version. Pages not read (remotes, authentication, `dolt_commit.md`, `dolt_nonlocal_tables.md` and others) are out of scope for v1 or covered by the tests below.

1. **(Hard gate, D27.)** `dolt_merge('--no-ff', '--no-commit', branch)` inside `BEGIN IMMEDIATE` leaves nothing durable and the result is stageable, including when a fast-forward is possible: `dolt_hashof('HEAD')` must be unchanged after the call. If this fails, stop and return to the Decision Log.
2. After `ROLLBACK`, the source branch HEAD and working set are untouched, and no constraint-violation records remain.
3. Whether `dolt_merge` refuses a dirty working set.
4. Per-row resolution: writing `their_*` / `our_*` values, then `DELETE` on the conflict row.
5. Whether `dolt_merge('--abort')` ends the SQL transaction (`ROLLBACK` is primary regardless).
6. `dolt_branches.dirty` reflects another connection's uncommitted edits, and the in-transaction re-check sees them.
7. `dolt_connect_branch` exists in the shipped version and switches branches without `dolt_checkout` side effects.
8. `dolt_branch('-d')`: what "fully merged" is measured against; refusal with another connection (same process and other process) on the branch; `-D` behavior.
9. Attach failure cleanup, `resume: true` including uncommitted work, and `resume: true` on an instance without the sandbox throwing `SANDBOX_MISSING` and creating nothing (D35).
10. Constraint violations and schema conflicts are visible in the prepare phase, before any commit.
11. Statement counting through `sourceSQL` (D34): a single statement, several statements, trailing semicolons and comments, and a `CREATE TRIGGER … BEGIN … END` body. Detection of statements that return rows from the column list. All with the `@dolthub/doltlite` API.
12. Busy and retry behavior: two connections contending, readers during a commit publish, `busy_timeout`.
13. Idempotent re-run of `saveWork`, `mergeBack`, `syncFromSource` and `destroy` after an injected failure during the commit phase.
14. Two concurrent `mergeBack` calls over overlapping instance sets, listed in opposite order, do not deadlock.
15. Hints: reading another branch's uncommitted rows through `<file>@<branch>`, and the effect on that workspace's `-d`.
16. A path containing `@`, and branch names containing `/` and `@`, open the right file and branch.
17. CommonJS smoke test (D22) and minimum Node and Bun versions.
18. `PRAGMA query_only` toggling around a query, including after an error.

**Added after reading the concurrency, compatibility and Dolt-difference pages:**

- **Test 19 (critical).** `BEGIN IMMEDIATE` takes the write lock at once: a peer connection's write gets a busy error immediately. D20's in-transaction dirty check depends on it.
- **Test 20.** `SQLITE_BUSY_SNAPSHOT` cases: upgrade after a peer advanced the store, and stale working-set publish by two connections on one branch. Includes how the error code and message are exposed by the `@dolthub/doltlite` API.
- **Test 21.** A read-only connection on `<file>@<other>` sees the other branch's uncommitted rows, does not block a writer, delays a writer's `COMMIT` only while a read transaction is open, and whether it blocks `dolt_branch('-d')`.
- **Test 22.** `doltlite_engine()` values; a stock SQLite file is refused; a missing file is not created; a fresh DoltLite file has a default branch and an initial commit so `dolt_branch(sandbox, source)` works.
- **Test 23.** `dolt_config('user.name')` and `dolt_config('user.email')` keys, and their effect on `dolt_log`, on `dolt_commit` and on merge commits.
- **Test 24.** What `dolt_commit` returns on success and when there is nothing to commit. Confirm the `StatusRow` columns of `dolt_status`.
- **Test 25.** Peer-deleted branch: the error message when writing after `-D`, and recovery with `dolt_connect_branch`.
- **Test 26 (optional).** Whether `PRAGMA data_version` changes on a peer's branch or tag operation, as a cheaper first-level poll.
- **Test 27.** `query_only` blocks all `dolt_*` writes (item 18 is expected to pass, as the pragma page documents).

**Added in v3:**

- **Test 28 (critical, D26).** `@dolthub/doltlite` exposes `setAuthorizer` on Node and Bun. The guard refuses each denied action in section 3.5 (`dolt_checkout`, `dolt_connect_branch`, `dolt_branch('-D', …)`, `dolt_commit`, `dolt_cherry_pick`, a write to `dolt_nonlocal_tables` or `dolt_workspace_<table>`, `ATTACH`, `BEGIN`, `SAVEPOINT`, `PRAGMA query_only=0`), allows each read-only allowlisted function, and allows reads of `dolt_log`, `dolt_status` and `dolt_diff_<table>`. If `setAuthorizer` is missing, stop and return to the Decision Log.
- **Test 29 (D27).** A conflicting merge inside `BEGIN IMMEDIATE` raises the expected error, the transaction stays open, and the conflict tables are readable. After `dolt_commit` inside a transaction, the follow-up `COMMIT` releases the write lock (a peer can write immediately afterwards).
- **Test 30 (D27).** Whether recording constraint violations inside `BEGIN` raises an error from `dolt_merge`, and that the prepare step handles both cases.
- **Test 31 (D32).** Each table-valued function the library uses (`dolt_log`, `dolt_diff_<table>`, `dolt_diff_summary`, `dolt_diff_stat`, `dolt_patch`) accepts bound ref arguments.
- **Test 32 (D29).** A table matched by `dolt_ignore` with content makes `dolt_hashof_db('WORKING')` differ from `dolt_hashof_db('HEAD')` while `dolt_status` is empty, and `destroy` refuses. Attach refuses a database with a `dolt_nonlocal_tables` rule.
- **Test 33 (D28).** `dolt_commit('-A', '--skip-empty', '-m', ?)` returns `0` with nothing staged and a hash otherwise.
- **Test 34 (D30).** Per-row resolution for: both sides modified, one side removed, a column name that collides with a metadata column, and a keyless table (refused).
- **Test 35 (D31).** BLOB and out-of-range integer values round-trip as `Uint8Array` and `bigint` in native rows and as `{ "$base64" }` and decimal strings in JSON results.
- **Test 37 (D41).** Multi-database scenario: some instances used broadly, others only through a few app-defined queries on a subset of tables. Tables the app never writes are byte-for-byte unchanged (`dolt_hashof_table`) in the sandbox and on the source branch after every save, sync, merge and destroy, including when another writer changes them on the source branch.
- **Test 36 (D33).** With a peer process holding the write lock for longer than the busy slice, the library's wait does not block the event loop (a timer keeps firing), and the call succeeds once the lock is released within `busyTimeoutMs`.

## 13. Build order

1. Adapter, instance, registry (mutex, queue), error types, execution guard, `toJsonValue`, the SQL quoting helper, busy retry logic.
2. Branch model: attach, resume, detach, destroy.
3. `query`, `execute`, `saveWork`, `listInstances`, `status`.
4. `diff` and `log`.
5. `previewMerge` and `mergeBack`, including resolutions and `force`.
6. `previewSync` and `syncFromSource`.
7. Packaging and the CommonJS smoke test.
8. `hints` module.

After every step, the integration tests for that step pass on Node and Bun before the next step starts.

## 14. Choices made in this specification that are not in the original decisions (accepted)

All items below were accepted on the owner's instruction ("pick the best options") and are recorded in the Decision Log (D23, D24).

- `executeInstance` on `Workspace` as a convenience.
- `saveWork`, `mergeBack` and `syncFromSource` return `InstanceOutcome[]` on success.
- The library error codes in section 7.
- The resolution vocabulary `"sandbox" | "source"` instead of `ours` / `theirs` (roles differ between merge and sync), and the `ResolutionPlan` shape.
- `previewMerge` and `previewSync` options `includeRows` and `rowLimit`.
- `busyTimeoutMs` with a default of 5000.
- `DoltLiteInstance` keeps a public constructor with an options argument (`busyTimeoutMs`, `committer`).
- `DoltLiteInstance.merge` rolls back on conflict and returns a report. `checkout()` on a workspace-owned instance throws, because the sandbox connection must stay on the sandbox branch.
- Merge commit message `Merge <from> into <to>`. `saveWork` rejects an empty or whitespace-only message with `INVALID_ARGUMENT`.
- `enableHints(workspace)` returning a `Hints` object, instead of `workspace.on(...)` as phrased in D16, so the core stays free of hints code.
- The `ConflictHint`, `StatusRow` and diff result shapes. `StatusRow` columns are confirmed by test 24.
- The generated sandbox id: 8 random lowercase letters and digits, for example `ws-k3f9a2xq`.
- The `committer` option (D23) and the attach validations (D24).
- Added in v3, accepted on the owner's instruction ("fix what you can without my input"): the execution guard and its allowlist (D26), the merge machinery corrections (D27), single-call `saveWork` (D28), the ignored and nonlocal table rules (D29), per-row resolution rules (D30), value encoding (D31), safe SQL construction (D32), busy waits (D33) and the API clarifications (D34).