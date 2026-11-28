# doltlite-workspace: Decision Log

Running record of design decisions, their rationale, and consequences. Code and library documentation must follow this log. Updated as decisions are made.

**How to read this log.** Later entries refine or correct earlier ones. Wherever an earlier passage has been changed, it carries an inline note in the form **[Superseded by Dnn: …]** or **[Refined by Dnn]**. Always follow the newest entry. The specification is kept in line with the newest state of this log.

## Status legend

- **Accepted**: confirmed by the project owner
- **Proposed**: recommended, not yet explicitly confirmed
- **To verify**: assumption about DoltLite behavior that needs a test

---

## D1. Single driver: `@dolthub/doltlite` (Accepted)

**Decision.** The library supports one database driver, `@dolthub/doltlite`, which works on both Node.js and Bun. A thin `IDatabaseDriverAdapter` interface is kept only so the driver can be mocked in tests.

**Why.** `better-sqlite3` and `bun:sqlite` load stock SQLite, which has no `dolt_*` functions. `@dolthub/doltlite` is a drop-in for `node:sqlite` (`DatabaseSync` / `StatementSync`) with the `dolt_*` methods added.

**Consequences.**

- The spec's `better-sqlite3` / `bun:sqlite` adapters are dropped.
- The adapter interface must match the `node:sqlite` style, not `better-sqlite3`.
- Prebuilt binaries cover Linux x64/arm64, macOS x64/arm64 and Windows x64. Other platforms need `node-gyp` (Python 3 and a C++ toolchain).
- The spec's WAL configuration is removed. DoltLite has no WAL; `PRAGMA journal_mode` reports `wal` and ignores changes.

---

## D2. One connection per workspace per file (Accepted)

**Decision.** Each workspace opens its own connection to each attached file. Connections are not shared between workspaces. A write mutex keyed by absolute file path is shared across all workspaces in the process.

**Why.** Branch selection is per connection in DoltLite, and uncommitted work belongs to the branch. A shared singleton connection would let two workspaces overwrite each other's `checkout`.

**Consequences.**

- The spec's "singleton per file path" caching rule is replaced.
- Several agents can work on the same database file in parallel, each on its own sandbox branch.
- DoltLite allows one durable writer per file. Concurrent writers get `SQLITE_BUSY`, so the mutex and `busy_timeout` are both needed.
- The mutex must cover a whole transaction, not a single statement, because transactions span `await` points.
- Locks for several files are always acquired in sorted absolute-path order, to prevent deadlock between concurrent merges.
- Never `ATTACH` several files to one connection. A write transaction touching two file-backed databases is refused (`atomic commit across multiple file-backed databases is not supported`).

---

## D3. `mergeBack()`: all-or-nothing prepare, then commit (Accepted)

**Decision.** `mergeBack()` only commits if every instance merges cleanly.

1. **Prepare.** On each instance, using a dedicated connection on the source branch, run `BEGIN` and then `dolt_merge('--no-ff', '--no-commit', <sandbox>)`. Leave every transaction open. **[Superseded by D24: `BEGIN IMMEDIATE`, not `BEGIN`. Refined by D27: the merge call raises an error when it finds conflicts, and HEAD is checked after the merge.]**
2. **Any conflict.** Roll back all transactions on all instances. Nothing is committed anywhere. Throw an error carrying the raw Dolt error text and a structured per-instance, per-table conflict report.
3. **All clean.** Commit each instance in turn with `dolt_commit('-Am', ...)`.

The user or LLM resolves every conflict before the merge is accepted.

**Why.** A completed `dolt_merge` commits its transaction immediately (even a fast-forward), so a plain merge cannot serve as a prepare step. Conflicts exist only inside an open transaction, so the library must always use an explicit `BEGIN`. In autocommit a conflicting merge is rolled back.

**Consequences.**

- **Not truly atomic.** DoltLite has no cross-file transaction. A crash or error during step 3 can leave some instances merged and others not. The remaining instances are clean, just not yet updated.
- Mitigations:
  - Sandbox branches are never deleted until every instance has merged.
  - `mergeBack()` is idempotent. An instance that already contains the sandbox is skipped, so re-running finishes the job.
  - If a commit fails partway, the error lists which instances committed and which did not. **[Refined by D27: the remaining prepared instances are still committed.]**
- Write locks are held on every instance during the prepare phase. Other writers briefly get `SQLITE_BUSY`.
- If the source branch moves between prepare and commit, the commit fails cleanly with `cannot commit: database is busy or branch HEAD changed`. This is classified as retryable. **[Refined by D24: with `BEGIN IMMEDIATE` the write lock is held from prepare to commit, so the source cannot move in between. The error stays classified as retryable in case it occurs anyway.]**
- The merge needs a connection on the source branch, so the workspace's sandbox connection never switches branches.
- `mergeBack()` first checks `dolt_status`. Uncommitted sandbox work is either saved through `saveWork` or causes a refusal. **[Refined by D27: all pre-checks run while the file mutexes are held.]**
- Per-instance rollback is `ROLLBACK`. Whether `dolt_merge('--abort')` ends the transaction is undocumented, so `ROLLBACK` is primary.
- The spec's `mergeBack(): Promise<void>` stays async.
- **Raw errors stay raw.** Error messages from DoltLite are passed through unmodified, with structured metadata added beside them.

### D3a. Conflict inspection and resolution (Accepted)

- `previewMerge()` runs the same prepare step, reads `dolt_conflicts` and `dolt_conflicts_<table>` for each instance, then always rolls back.
- `mergeBack({ resolutions })` applies a resolution plan inside the prepare phase. Plans can be per-instance, per-table (`ours` or `theirs`) or per-row.
- Table-level resolution uses `dolt_conflicts_resolve('--ours' | '--theirs', table)`. In a merge of the sandbox into the source, **theirs = the sandbox**.
- Per-row resolution is indirect. Only `DELETE` is supported on `dolt_conflicts_<table>`, and it keeps the current (source) value. To take the sandbox value for a row, write the `their_*` values to the real table, then delete the conflict row. **[Refined by D30: exact rules for deleted rows, column mapping and keyless tables.]**
- Resolving does not stage anything. The commit must use `dolt_add('-A')` or `dolt_commit('-Am', ...)`, otherwise the resolution is silently lost.
- Schema conflicts cannot be auto-resolved, and a merge fails outright if a table's primary key changed on either side. `force` cannot fix these. The error must name the table.

### D3b. Meaning of `force` (Accepted)

**Decision.** `mergeBack({ force: true })` resolves every conflict in favor of the sandbox (`--theirs` on each conflicted table). Only the conflicting tables and rows are overridden. Non-conflicting changes made on the source branch since the sandbox was created are kept.

**Terms.** The *sandbox* is the workspace's private branch and holds everything that user or LLM saved, not only the conflicting part. *Force* means the sandbox's work wins wherever it collides with other work, and nowhere else.

**Consequences.**

- Other people's or agents' work is overwritten only on the rows or tables that conflict with the sandbox's changes.
- Schema conflicts and primary-key changes cannot be forced (see D3a). The error names the table.
- Overwriting the whole source branch with the sandbox state is not supported. If it is ever needed, it would be added as a separate, explicitly named option.

---

## D4. `saveWork()`: best effort with a report (Accepted)

**Decision.** `saveWork(message)` commits each instance on its sandbox branch in turn. If an instance fails, the others stay committed, and the call throws an error listing which instances succeeded and which failed (raw Dolt error included for each failure).

**Why.** Sandbox branches are private working state, so partial progress is harmless. Rolling back already-committed instances (resetting them) would add risk without protecting anything important.

**Consequences.**

- No cross-instance atomicity for `saveWork()`. This is documented behavior.
- Re-running `saveWork()` is safe. `dolt_status` is checked first, and instances with nothing to commit are skipped. This is needed because `dolt_commit` with nothing to commit still ends the SQL transaction. **[Superseded by D28: `saveWork` runs in autocommit, where that reason does not apply. It uses one call, `dolt_commit('-A', '--skip-empty', '-m', message)`, and a return value of `0` marks the instance as skipped.]**
- Retryable errors (`SQLITE_BUSY`, `database is busy or branch HEAD changed`) are flagged as retryable in the error metadata.

---

## D5. Existing sandbox branch: fail unless `resume: true` (Accepted)

**Decision.** If the sandbox branch already exists on an instance, `attachInstance` throws. The caller can pass `resume: true` (new field on `InstanceAttachOptions`) to attach to the existing branch and continue from its state.

**Why.** Branch creation is durable and `ROLLBACK` does not undo it. A sandbox branch can already exist because of an earlier crash during `mergeBack()` (sandbox branches are kept until every instance has merged), because a name was reused on purpose, or because of a collision between two workspaces. Silently reusing a branch could let two workspaces write to the same branch without anyone noticing. Always failing would make recovery after a crash much harder.

**Consequences.**

- Recovery path: after a crash, a new workspace attaches each instance with `resume: true` and calls `mergeBack()` again. Together with the idempotent `mergeBack()` of D3, this finishes the job.
- If `sandboxBranchName` is omitted, a unique generated name is used (for example `ws-xyz`), so accidental collisions are rare. Collisions mainly occur with explicit names.
- Uncommitted work belongs to the branch in DoltLite, so a resumed workspace sees the uncommitted work of the earlier session on that branch.
- Two live workspaces resuming the same branch are not isolated from each other. The shared write mutex (D2) serializes their writes but does not prevent them from interfering. This is documented behavior, not blocked by the library.
- To verify: how the library lists existing branches (likely the `dolt_branches` table) before creating one. **[Verified by D19: `dolt_branches`.]**
- **[Refined by D35: `resume: true` on an instance where the sandbox does not exist throws `SANDBOX_MISSING`.]**

---

## D6. Source branch on resume: stateless (Accepted)

**Decision.** The library stores no information about the source branch in the database or in a sidecar file. A resumed workspace (`resume: true`) re-resolves the source branch with the same 3-tier rule, from values the caller supplies again. The caller must pass the same values as in the original session.

**Why.** It keeps the library thin and avoids two costs. A metadata table inside the database would be versioned and would pollute diffs and merges. A sidecar file would add a second file to keep in sync and would be lost when only the database file is copied.

**Consequences.**

- Passing different source branches on resume can merge the sandbox into the wrong branch. This is documented behavior and a caller responsibility.
- Safety check: `resume: true` refuses to proceed if the resolved source branch does not exist on the instance.
- The library documentation must tell callers to persist their own workspace configuration (instance ids, file paths, source branches, sandbox branch name) if they want crash recovery.

---

## D7. Instance configuration passed at attach time (Accepted)

**Decision.** Tier 2 of the source-branch rule ("instance configuration") comes from an `InstanceConfig` object passed to `attachInstance`, with a field `defaultSourceBranch`. `InstanceAttachOptions` keeps `sourceBranch` (Tier 1) and gains a `config?: InstanceConfig` field. Precedence stays: `options.sourceBranch`, then `options.config.defaultSourceBranch`, then `WorkspaceOptions.defaultSourceBranch`.

**Why.** The spec's `DoltLiteInstance` constructor has no place for per-instance configuration, and under D2 each workspace creates its own connection per file, so the configuration must travel with the attach call. This is the smallest change to the spec and is consistent with the stateless approach of D6.

**Consequences.**

- A config object can be defined once in the caller's code and reused across `attachInstance` calls and workspaces.
- If none of the three tiers yields a branch name, `attachInstance` throws a clear error. It does not guess.
- Branch resolution happens during `attachInstance`, and the library checks that the resolved source branch exists on the instance.
- `InstanceConfig` can later grow more fields without changing the precedence rule.

---

## D8. Fully asynchronous public API (Accepted, diverges from the spec)

**Decision.** Every public method that touches a database returns a `Promise`, including `query`, `queryInstance`, `execute`, `branch`, `checkout`, `currentBranch`, `add`, `commit`, `merge`, `status`, `saveWork`, `mergeBack`, `previewMerge` and `attachInstance`. Each connection has one ordered operation queue. Operations on the same connection run one at a time, and transactions hold the queue for their whole duration.

**Why.** The spec's synchronous signatures cannot wait for a lock held across `await` points, such as a merge in its prepare phase. A mixed design (synchronous reads, asynchronous writes) would let a read jump into a half-finished write transaction on the same connection and see uncommitted rows. A single queue per connection removes that case and gives one uniform rule: every call is awaited.

**Consequences.**

- The underlying `@dolthub/doltlite` calls are still synchronous. The async API wraps them and does not run them on another thread.
- Reads on the same connection wait behind an in-flight transaction. They do not wait on other connections or other files.
- A long synchronous SQL statement still blocks the event loop while it runs.
- All spec signatures that returned plain values now return `Promise<T>`. Library documentation and examples must always use `await`.
- The per-file process-wide write mutex (D2) and the per-connection queue are two separate mechanisms. The mutex serializes writers across workspaces. The queue orders operations within one connection.

---

## D9. `queryInstance` is read-only, enforced with `PRAGMA query_only` (Accepted)

**Decision.** `query` and `queryInstance` run with `PRAGMA query_only=1` turned on for the duration of the call and turned off afterwards, inside the per-connection queue (D8). The library does not inspect the SQL text.

**Why.** A SQL string can contain any statement, including `DELETE` or `SELECT dolt_commit(...)`. This matters most for LLM agents, which could run a write through the read path and bypass the write mutex. DoltLite refuses `dolt_*` writes under `query_only` (`attempt to write a readonly database`), so one mechanism covers both plain SQL writes and version-control writes. It is enforced by the database, so there are no false positives from keyword matching.

**Consequences.**

- The error for a rejected write is DoltLite's own message, passed through raw.
- All writes must go through `execute`, `saveWork` and the other methods that take the lock.
- **[Refined by D26: `query_only` alone is not enough. `query` accepts exactly one statement, and an authorizer refuses `ATTACH`, turning `query_only` off, and the other escape routes.]**
- The `PRAGMA` pair is reset in a `finally` block, so a failed query cannot leave the connection read-only.
- Reads are not taken under the write mutex (D2), because `query_only` guarantees they do not write.

---

## D10. `destroy()` deletes the sandbox only when nothing is unmerged (Accepted)

**Decision.**

- `destroy()` deletes the temporary sandbox branch on every attached instance and closes all connections.
- Before deleting anything, it checks every instance. A sandbox has unmerged work if its HEAD is not already contained in the source branch, or if it has uncommitted changes.
- If any instance has unmerged work, `destroy()` throws and deletes nothing. The error names the instances and says what is unmerged. Connections stay open, so the caller can still call `saveWork()` or `mergeBack()`.
- `destroy({ discard: true })` skips the check and deletes the sandbox branches regardless.
- `destroy()` only ever deletes sandbox branches. It never touches source branches or data.

**Why.** The sandbox branch is temporary by design. It exists to be merged into the sources when the user or LLM is satisfied, so there is no reason to keep it once the work is done. A crash leaves the branches on disk automatically (`destroy()` is never reached), and that is what the `resume: true` recovery of D5 relies on. The only real risk is calling `destroy()` with unmerged work, for example after a failed `mergeBack()`, so that case requires an explicit `discard: true`.

**Consequences.**

- Each connection must switch off the sandbox branch before it is deleted, because DoltLite refuses to delete an attached branch (`branch '<branch>' is attached in this connection`).
- "Merged" is checked with `dolt_merge_base(sandbox, source)` compared with the sandbox HEAD, plus `dolt_status` for uncommitted changes. To verify with a test. **[Superseded by D15: unmerged commits exist exactly when `dolt_log('<source>..<sandbox>')` is non-empty. Refined by D29: uncommitted content in tables matched by `dolt_ignore` also counts as unmerged work.]**
- Deletion across several instances is not atomic. A partial failure is reported per instance, and `destroy()` can be run again.
- The merged check requires the resolved source branch, so it follows the D6 rule: a resumed workspace must be given the same source-branch values.

---

## D11. `detachInstance` follows the same rule as `destroy()` (Accepted)

**Decision.** `detachInstance(id)` deletes that instance's sandbox branch and closes its connection, but only if nothing is unmerged on it. Otherwise it refuses and leaves the instance attached. `detachInstance(id, { discard: true })` skips the check and deletes the sandbox branch regardless.

**Why.** One consistent rule for the whole library, and no way to lose unmerged work by accident. To pause work on one instance, its unmerged work has to be saved and merged first, or discarded explicitly.

**Consequences.**

- The unmerged check and the branch deletion are the same as in D10 (switch off the sandbox first, `dolt_merge_base` and `dolt_status` for the check). **[Superseded by D15 and D29, as noted in D10.]**
- After a successful detach, `saveWork()`, `mergeBack()` and `destroy()` no longer cover that instance. Its source branch is not changed by the detach itself.
- A refused detach leaves the instance attached and its connection open.
- The spec's `detachInstance(id: string): void` becomes `detachInstance(id: string, options?: { discard?: boolean }): Promise<void>` (see D8).

---

## D12. Error model: two layers (Accepted)

**Decision.**

- **Single-instance calls** (`execute`, `queryInstance`, `commit`, `merge` and so on) rethrow the native DoltLite error object unchanged. The library only attaches extra properties: `instanceId` and `retryable`.
- **Multi-instance calls** (`saveWork`, `mergeBack`, `previewMerge`, `destroy`, and `attachInstance` when it has to clean up) throw one `WorkspaceOperationError`. It holds a per-instance outcome list (succeeded, failed, skipped). Each failed entry keeps the raw native error as its `cause`, with the message unchanged. For `mergeBack` it also carries the structured conflict report (D3).

**Why.** A single call has exactly one possible culprit, so the raw error plus two properties is enough and stays true to the spec's "no opaque exceptions" rule. A multi-instance call needs to report mixed outcomes (D3, D4, D10), which a single native error cannot express.

**Consequences.**

- Error messages are never rewritten or prefixed. Callers and LLM agents see exactly what DoltLite said.
- `retryable` is true for `SQLITE_BUSY` and for `cannot commit: database is busy or branch HEAD changed. Please retry your transaction.`, and false otherwise. **[Refined by D24: also `SQLITE_BUSY_SNAPSHOT`. Refined by D33: the library itself first retries busy errors at safe points, so a `retryable` error reaches the caller only after `busyTimeoutMs` has run out.]**
- Errors raised by the library itself (no source branch resolved, sandbox branch exists, refused `destroy()`) are plain typed errors with clear messages, and are not presented as DoltLite errors.
- Outcome lists must be JSON-serializable, so agents can read them directly. **[Refined by D31: how BLOBs and large integers are encoded.]**

---

## D13. No transaction API: each `execute` call is atomic (Accepted, must be documented prominently)

**Decision.**

- The library offers no explicit transaction API (no `transaction(id, fn)`).
- Each `execute` call is atomic. A single statement runs with its parameters. A multi-statement SQL string is wrapped by the library in one `BEGIN` / `COMMIT`, and a failure rolls back the whole string. **[Superseded by D24: `BEGIN IMMEDIATE` / `COMMIT`.]**
- `execute` returns `{ changes, lastInsertRowid }` instead of `void`, and also returns rows for statements that produce them. **[Refined by D34: a multi-statement call returns no rows.]**
- Raw `BEGIN` / `COMMIT` / `ROLLBACK` spanning separate calls is not supported.

**Why.** Agents can express "these statements succeed together" by sending them in one multi-statement string, which covers the common case with no deadlock risk. A callback-based transaction API would deadlock if the callback called other workspace methods on the same instance, and would need extra guards. It can be added later without breaking this API.

**What the documentation must say (required).**

1. **Atomicity unit.** One `execute` call is one atomic unit. To make several statements succeed or fail together, put them in a single call as a multi-statement string.
2. **No cross-call transactions.** Because of the per-connection queue (D8), other operations can run between two calls, so a `BEGIN` in one call and a `COMMIT` in another is not supported. The library should reject a string that contains transaction-control statements (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`) with a clear library error rather than let it misbehave. To verify the exact detection method with a test. **[Superseded by D26: detection uses the authorizer action codes `SQLITE_TRANSACTION` and `SQLITE_SAVEPOINT`, never keyword matching, which would reject every `CREATE TRIGGER … BEGIN … END`.]**
3. **Parameters.** Parameters apply only to a single-statement call. Multi-statement strings run without parameters.
4. **Version-control functions end the transaction.** In DoltLite, `dolt_commit` (and any merge, cherry-pick, revert or rebase that completes) commits the enclosing SQL transaction and begins a new one, and `dolt_reset`, `dolt_branch`, `dolt_tag` and `dolt_checkout` are not undone by `ROLLBACK`. Atomicity of a multi-statement string therefore does not extend across such calls. Use the dedicated methods (`saveWork`, `mergeBack`, `branch`, `checkout`) for version control, not `execute`. **[Refined by D26: on workspace-owned connections, `execute` refuses every `dolt_*` command outside a small sandbox-local allowlist.]**
5. **Cross-instance writes are never atomic.** A transaction cannot span two database files (D2). Each instance's writes are independent.
6. **Working set, not history.** Writes through `execute` change the sandbox's working set. They become durable history only when `saveWork` commits them.

**Consequences.**

- The spec's `execute(sql, params?): void` becomes `execute(sql, params?): Promise<ExecuteResult>` (see D8).
- Returning rows needs the library to tell statements that return rows apart from statements that only change data. To verify how this is detected with the `node:sqlite` API. **[Refined by D34: statement count and row detection.]**
- `execute` inherits the write mutex (D2) for the duration of the call.

---

## D14. Constraint violations and schema conflicts also block a merge (Derived from D3, to verify with tests)

**Decision.** In the prepare phase of `mergeBack()`, after `dolt_merge('--no-ff', '--no-commit', <sandbox>)`, the library checks three things on every instance: `dolt_conflicts` (data conflicts), `dolt_schema_conflicts`, and `dolt_constraint_violations`. If any of them is non-empty on any instance, the whole `mergeBack()` rolls back on all instances and reports all three kinds in the structured report (D12). `previewMerge()` reports them too.

**Why.** Inside `BEGIN`, a merge can leave foreign-key, unique-index, check, `NOT NULL` or strict-type violations in the working set. They persist and block `dolt_commit` until they are resolved or forced. In autocommit mode the merge is rolled back instead. A merge is only "clean" if it has no data conflicts, no schema conflicts and no constraint violations.

**Consequences.**

- The library never uses `dolt_commit --force`. A forced commit would write violations to disk, and they would follow the branch. (`PRAGMA integrity_check` would also keep reporting problems such as `non-unique entry in index <name>`.)
- `force: true` (D3b) resolves data conflicts only. It cannot fix schema conflicts, primary-key changes or constraint violations. The error names the affected tables and says so.
- To resolve violations, the caller fixes the data (for example in the sandbox, then `saveWork`) and merges again. Deleting a violation record alone does not repair the data. `dolt_verify_constraints('--all')` re-scans.
- To verify: that violations are visible in the prepare phase before any commit, and that rolling back leaves no violation records behind.
- **[Refined by D27: whether `dolt_merge` raises an error when it records violations inside `BEGIN` is undocumented, so the prepare step handles both cases.]**

---

## D15. Read-only helpers: `listInstances`, `status`, `diff`, `log` (Accepted)

**Decision.** `Workspace` gains four read-only, asynchronous helpers (D8), run under `query_only` (D9):

- `listInstances()`: each instance's id, file path, sandbox branch and resolved source branch.
- `status()` **[refined by D20 and D29: also reports `sourceDirty` and `ignoredChanges`]**: per instance, the uncommitted changes (`dolt_status`), the number of sandbox commits not yet in the source branch (`dolt_log('<source>..<sandbox>')`), and how far the source branch has moved ahead of the sandbox (`dolt_log('<sandbox>..<source>')`).
- `diff(options?)`: per instance, what the sandbox changed. Table level uses `dolt_diff_summary('<source>...<sandbox>')` and `dolt_diff_stat`. Row level uses `dolt_diff_<table>('<source>...<sandbox>')`. Uncommitted changes use `dolt_diff_<table>` with `to_commit = 'WORKING'`. An optional SQL form uses `dolt_patch`.
- `log(options?)`: per instance, `dolt_log('<source>..<sandbox>')`.

**Why.** The goal of the library is to make workspaces easy for users and LLM agents. An agent needs to review what it changed across all instances before `mergeBack()`, without writing its own loops.

**Consequences.**

- The three-dot range `<source>...<sandbox>` shows what the sandbox changed since the merge base. Two dots are used for log, which should show only the sandbox's own commits.
- A table whose primary key set changed gets special handling in DoltLite: `dolt_diff_stat` emits one all-zero row, `dolt_diff_summary` omits the table, and naming it raises an error. `diff()` reports such tables as "primary key changed" without row detail.
- Row-level diffs can be large, so `diff()` takes paging and table-filter options.
- The merged check in D10 and D11 is simplified: a sandbox has unmerged commits exactly when `dolt_log('<source>..<sandbox>')` is non-empty. Uncommitted changes still come from `dolt_status`.
- All helpers return JSON-serializable results.

---

## D16. Conflict-risk hints: on demand plus notifications, as an optional module (Accepted)

**Decision.** Conflict-risk hints are built as a separate, optional module, after the core library, so they do not delay it.

- **On demand:** `conflictHints()` returns, per instance, the risks between this workspace's sandbox and (a) other workspaces' sandbox branches on the same instance and (b) movement of the source branch since the sandbox was created. Risks are reported at table level (same table changed) and row level (same primary key changed), and say whether the other side's change is committed or uncommitted.
- **Notifications:** `workspace.on('conflict-risk', handler)`. **[Superseded by D24: `enableHints(workspace)` returns a `Hints` object with `on(...)`, so the core stays free of hints code.]**
  - Workspaces in the same process are notified immediately through a shared in-memory registry keyed by absolute file path (the same place as the write mutex of D2). Triggers: `saveWork`, a successful `mergeBack` (the source branch moved), and attach or detach.
  - Workspaces in other processes are detected by opt-in polling: `watch({ intervalMs })`, off by default. Polling compares cheap hashes first (`dolt_hashof` for branch HEADs, `dolt_hashof_table` for tables) and computes diffs only when something changed. **[Superseded by D19: branch HEADs and dirty state are polled from `dolt_branches`.]**

**Why.** Workspaces are transient and may live in different processes, so the only shared state is the database files: the sandbox branches and their diffs. A hint is only valuable if it arrives before the work is lost, and an agent that has to remember to ask often won't.

**Consequences.**

- Hints are advisory only. They never block anything. `mergeBack()` and `previewMerge()` stay the authority (D3, D14).
- Table-level hints can be false alarms (same table, different rows). Row-level hints are more precise but cost more to compute.
- Reading another branch's uncommitted work needs a read-only connection on that branch (`db@branch`), because a branch's uncommitted work is shared by connections on that branch. To verify with a test. **[Refined by D24: a read-only connection never blocks a writer and sees uncommitted work.]**
- Polling uses readers only, so it does not take write locks. It still needs `busy_timeout`, because a peer's commit publish briefly blocks readers.
- Hint objects and events are JSON-serializable, so LLM agents can consume them directly.
- Open: how the module recognizes other workspaces' sandbox branches (see Ideas under discussion). **[Resolved by D17: by the sandbox name prefix.]**

---

## D17. Sandbox branches carry an enforced name prefix (Accepted)

**Decision.** Every sandbox branch name starts with a configurable prefix, `ws-` by default (new `WorkspaceOptions.sandboxPrefix`). Generated names get the prefix automatically (`ws-<id>`). A custom `sandboxBranchName` is used verbatim, but must start with the prefix, otherwise `attachInstance` throws a clear library error. Branches without the prefix are never treated as workspaces by the hints module (D16). A workspace's own sandbox is excluded from its own hints.

**Why.** Under D6 the database stores nothing that says "this branch is a workspace sandbox", and a prefix is the only reliable signal that needs no extra stored state. It also lets cleanup tools find stale sandboxes later.

**Consequences.**

- The spec's `sandboxBranchName` now means the full branch name and is validated against the prefix.
- Workspaces in different processes must use the same prefix to see each other in hints. This is documented.
- A sandbox left behind by a crashed workspace keeps its prefix and stays visible to hints until it is resumed and merged, or deleted. A later cleanup tool could list stale sandboxes.
- The existence check of D5 and the hints module both list branches through `dolt_branches`.
- To verify in the DoltLite docs and with a test: that a hyphen prefix such as `ws-` is a valid branch name and that no other characters are needed. **[Verified by D19.]**

---

## D18. `syncFromSource()`: pull source changes into the sandbox (Accepted)

**Decision.** `Workspace` gains `syncFromSource()` and `previewSync()`. They merge each instance's source branch into its sandbox, with the same all-or-nothing rules as `mergeBack()` (D3, D14):

- Prepare: on each instance, open a transaction on the sandbox branch and run `dolt_merge('--no-ff', '--no-commit', <source>)`.
- Any data conflict, schema conflict or constraint violation on any instance rolls back all of them and reports everything (D12). Nothing is committed anywhere.
- `previewSync()` runs the same prepare step, reports the problems and always rolls back.
- A resolutions plan applies fixes inside the prepare phase.
- If every instance is clean, the merges are committed instance by instance with `dolt_commit('-Am', ...)`.

**Why.** It is usually easier to resolve conflicts on the sandbox side, where the user's or agent's work is still in front of them, and only then merge back with a much smaller risk of conflict. It turns the hints of D16 and the "behind" count of D15 into something the agent can act on immediately. It reuses almost all of the `mergeBack()` machinery.

**Consequences.**

- Roles are reversed compared with `mergeBack()`: the sandbox is "ours" and the source is "theirs" in `dolt_conflicts_resolve`.
- Uncommitted sandbox work must be saved first (`saveWork`), otherwise the call refuses. A merge may refuse a dirty working set, to verify with a test (open item 3).
- The same crash window as in D3 exists: a failure during the commit step can leave some instances synced and others not. The operation is idempotent, because an instance that already contains the source branch is skipped, so re-running finishes the job.
- Sync changes the sandbox only. It never touches the source branch.
- `syncFromSource({ force: true })` resolves data conflicts in favor of the sandbox (`--ours` in a sync), only on the conflicting rows or tables. The rule is the same as in D3b: the sandbox's work wins on conflicts. Schema conflicts, primary-key changes and constraint violations cannot be forced (D14). To take the source's version for a table, use an explicit resolutions plan (`'theirs'` per table).

---

## D19. Findings from `refs.md`, `dolt_branch.md` and `dolt_log.md` (Verified; refines D5, D10, D11, D16, D17)

This section supersedes the earlier "Documents not yet read" note for these pages. Still unread: `concurrency.md`, `sqlite-compatibility.md`, `pragmas.md`, `dolt-differences.md`, `cli.md`. Anything that depends on them stays an open item to verify with tests. **[Superseded by D24 and D25: all DoltLite pages relevant to the library have now been read.]**

**Verified**

- Branch and tag names follow git's rules, and `ws-` is a valid prefix (D17). Rejected: empty names; `HEAD`, `head`, `WORKING`, `STAGED`, `-`, `@`; 40 hex characters; a leading or trailing `/`; a trailing `.`; a component starting with `.` or ending in `.lock`; and space, control characters, `:`, `?`, `[`, `\`, `^`, `~`, `*`, `..`, `@{`. Slashes and dots are otherwise fine. Generated ids must therefore never be 40 hex characters.
- Existing branches are listed in `dolt_branches` (D5, D17).
- In diffs, `a...b` means from the merge base of `a` and `b` to `b`, and in `dolt_log`, `a..b` means reachable from `b` but not `a`. The ranges used by D15 (`<source>...<sandbox>` for diff, `<source>..<sandbox>` for log) are correct.
- Every branch has its own working set. Switching branches never carries or refuses uncommitted work.
- A path with `@<branch>` opens a connection on that branch (`file.db@feature`), in every binding. The file is the longest existing prefix, so branch names may contain `/`.

**Refinements**

1. **Creating a sandbox (D5).** Use `dolt_branch('<sandbox>', '<source>')`, which starts at the source branch's committed tip without switching to it, then connect to the sandbox. The sandbox never includes uncommitted edits made on the source branch.
2. **Switching branches.** The library uses `dolt_connect_branch(name)` (or opens `file@branch`), never `dolt_checkout(name)`. A bare `dolt_checkout(x)` restores a table when `x` is a table name, which would discard edits. The library's `checkout()` method follows this rule. To verify that `dolt_connect_branch` exists in the shipped version. **[Verified by D25: `dolt_branch.md` documents `dolt_connect_branch(name)` as the primitive behind `db@branch`. A test still confirms it in the installed driver version.]**
3. **Deleting a sandbox (D10, D11).**
   - Order: run the unmerged guard; close the instance's sandbox connection or move it to another branch; then, from a connection on another branch, run `dolt_branch('-d', '<sandbox>')` after the guard passes.
   - `-d` refuses the current branch, the default branch, an unmerged branch, and any branch another connection (same process or another) has checked out (`unsafe to delete or rename branches in use in other sessions; use --force to force the change`).
   - `discard: true` uses `-D`, which deletes even if unmerged or checked out elsewhere, so it can pull the rug from under a live workspace that resumed the same branch (D5). This is documented.
   - In-use detection uses a byte-range lock. On Windows and for in-memory databases it is unavailable, and `-d` then refuses a branch with uncommitted changes instead.
   - Errors are passed through raw (D12).
4. **Hints (D16).**
   - Cheap polling: `SELECT name, hash, dirty, latest_commit_date FROM dolt_branches` filtered by the sandbox prefix (compare with `substr`, not `LIKE`, because a custom prefix may contain `_`). A changed `hash` means a new commit, and `dirty = 1` means uncommitted changes exist. This replaces the `dolt_hashof` polling idea for branch HEADs.
   - Committed row-level hints come from `dolt_diff_<table>('<source>...<other-sandbox>')` on any connection.
   - Reading another branch's uncommitted rows needs a connection on that branch. It is opt-in (`includeUncommitted`) and short-lived, because a branch checked out by another connection blocks that workspace's `destroy()` (see 3).
   - `latest_commit_date` supports spotting stale sandboxes (D17).
5. **Default branch.** A bare open lands on the default branch (`dolt_default_branch()`). The library opens every connection explicitly on its intended branch and never relies on the default. The default branch cannot be deleted, so it can never be a sandbox.
6. **Mutex key (D2).** The key is the plain file path, without any `@<branch>` suffix. Branch names may contain `@`, so the library keeps the file path and the branch name separately and builds the open string itself.
7. **Danger found: staging (D3, D18).** A branch's uncommitted work is shared by every connection on that branch. A merge connection on the source branch would join the source's working set, and `dolt_commit('-Am', ...)` stages everything in it, so it could commit other people's uncommitted edits into the merge commit. This is an open decision (next question). **[Resolved by D20.]**

---

## D20. `mergeBack()` refuses when a source branch has uncommitted changes (Accepted)

**Decision.** Before the prepare phase, `mergeBack()` checks `dolt_branches.dirty` for every instance's source branch. If any is dirty, it throws a library error naming the instances and their dirty source branches, and changes nothing. The check is repeated inside the open transaction on each instance, where it is reliable, because other writers get `SQLITE_BUSY` while that transaction is open. The commit step uses `dolt_add('-A')` and `dolt_commit`, which is safe because no unrelated edits can exist.

**Why.** A branch's uncommitted work is shared by every connection on that branch (D19, item 7). Without this check, the merge commit could silently include someone else's unfinished edits on a shared source branch. It matches the rule already applied to sandboxes in D18 (uncommitted work must be saved first).

**Consequences.**

- The fix for a refusal is simple: whoever owns the uncommitted edits on the source branch commits or discards them.
- `previewMerge()` applies the same check, so a preview always matches what a real merge would do.
- `status()` (D15) reports a `sourceDirty` flag per instance, so an agent can see the problem before calling `mergeBack()`.
- The error is a plain library error and is not retryable by itself (D12).
- To verify with a test: that `dirty` reflects another connection's uncommitted edits, and that the in-transaction re-check sees them.

---

## D21. Optional LLM-agent tool layer (Accepted)

**[Superseded by D40: the tools module is removed. The library has no LLM-related code.]**

**Decision.** The package includes an optional `tools` module, built after the core and exported as a separate entry point so it does not delay or enlarge the core.

- **Tool definitions:** JSON-schema function-calling definitions for the workspace methods: `listInstances`, `query`, `execute`, `status`, `diff`, `log`, `saveWork`, `previewMerge`, `mergeBack`, `previewSync`, `syncFromSource`, `conflictHints`. Tool names and descriptions are written for LLMs and state the key rules (queries are read-only, D9; one `execute` call is one atomic unit, D13).
- **Dispatcher:** `runTool(workspace, name, args)` returns JSON-serializable results (encoding per D31; the `execute` and `query` tools go through the guard of D26). Errors come back as structured JSON, with the raw DoltLite message untouched (D12).
- **Permission profiles:** a profile is an allowlist of tools. Two ship by default: `readOnly` (`listInstances`, `query`, `status`, `diff`, `log`, `previewMerge`, `previewSync`, `conflictHints`) and `full`. Hosts can define custom profiles. **[Refined by D34: `readOnly` means "never changes data". `previewMerge` and `previewSync` still take write locks for the length of the preview and refuse when a source is dirty, and the tool descriptions say so.]**

**Why.** The goal of the library is to make workspaces smooth for users and LLM agents. The results are already JSON-serializable by design (D12, D15, D16), so the cost is low, and permission profiles let a host give an agent a safe read-only view while keeping merging for a human or a supervising process.

**Consequences.**

- The core API stays free of any agent-specific code.
- Proposed detail, to confirm when the module is specified: the `force` and `discard` flags (D3b, D10, D11, D18) are only accepted when the profile explicitly allows destructive options. **[Accepted as D36.]**
- Workspace lifecycle (`attachInstance`, `detachInstance`, `destroy`) is owned by the host and is not exposed as tools by default. To confirm when the module is specified. **[Accepted as D37.]**
- The optional agent guide helper (see Ideas under discussion) fits naturally here as a `getAgentGuide` tool.

---

## D22. Packaging and testing: ESM-only package, two test layers (Accepted)

**Decision.**

- One ESM-only TypeScript package with subpath exports: `.` (core), `./hints` and `./tools`. **[Superseded by D40: `.` and `./hints` only.]**
- Two test layers. **Unit tests** run against a mock adapter on any runtime. **Integration tests** run against real DoltLite files in temporary directories, on both Node and Bun. Every "to verify" item in this log becomes a named integration test. A failing test sends us back to the log.

**Can CommonJS and other non-ESM apps use it? Yes.**

- `require('doltlite-workspace')` works on Node versions where `require()` of ES modules is enabled by default (22.12+, and 20.19+), provided the package has no top-level `await`.
- `await import('doltlite-workspace')` works from CommonJS on every Node version. The API is async anyway (D8).
- Bun handles both styles.
- TypeScript consumers need `moduleResolution` set to `node16`, `nodenext` or `bundler` to resolve the exports and subpath entry points. The package adds a `typesVersions` fallback so older `node10` resolution can still find the subpath types.

**Why ESM-only and not a dual build.** The library keeps process-wide state: the per-file write mutex (D2) and the in-process notification registry (D16). A dual ESM and CommonJS build can load as two separate copies in one process, each with its own registry, which would silently break the mutex.

**Consequences and rules.**

- No top-level `await` anywhere in the package, so `require()` of the ESM build keeps working.
- The shared registry is stored on `globalThis` under a `Symbol.for('doltlite-workspace.registry')` key, so even duplicate installs of the package (for example two versions in `node_modules`) share one mutex registry. **[Refined by D34: the registry carries a format version.]**
- A CI smoke test installs the built package into a CommonJS project and checks both `require()` and `await import()`, on the minimum and the latest supported Node, and on Bun.
- To verify: the minimum supported Node and Bun versions, from the `@dolthub/doltlite` docs. The driver's requirement probably sets the floor.

---

## D23. Committer identity option (Accepted; chosen by Claude on the owner's instruction, review welcome)

**Decision.** `WorkspaceOptions.committer?: { name: string; email?: string }`. The library applies it on every connection it opens that can write (sandbox and merge connections) with `dolt_config('user.name', <name>)` and `dolt_config('user.email', <email>)`. `DoltLiteInstance` takes the same option. If it is not set, DoltLite's default applies: commits record `doltlite` and an empty email.

**Why.** `dolt_config` is per connection. Without this option, commits made by an LLM agent and by a person are indistinguishable in `dolt_log`, including the merge commits created by `mergeBack` and `syncFromSource`.

**Consequences.**

- Hosts should set a distinct committer per agent. The documentation says so.
- To verify: the exact config keys (`user.name`, `user.email`) and their effect on `dolt_log` and on merge commits. **[Keys verified by D25 from `dolt_commit.md`: `user.name` and `user.email`, per connection, not persisted, any other key is an error. The effect on merge commits stays a test item.]**
- **[Refined by D26: `dolt_config` is refused inside `execute` on workspace-owned connections, so an agent cannot change the committer identity the host set.]**

---

## D24. Findings from `concurrency.md`, `sqlite-compatibility.md`, `pragmas.md`, `dolt-differences.md` and `cli.md` (Verified; corrects D3, D13, D18, D20; refines D5, D9, D12, D16)

These five pages are now read. Pages still unread (remotes, authentication, `dolt_commit.md`, `dolt_nonlocal_tables.md` and others) are either out of scope for v1 or covered by tests in the specification's test plan. **[Superseded by D25: those pages have now been read too, and they changed several decisions.]**

**Correction: use `BEGIN IMMEDIATE` (corrects D3, D13, D18, D20).**

- A version-control command, and a write transaction, takes DoltLite's write lock when the first write starts. A plain deferred `BEGIN` takes no lock until then.
- The prepare phases of `mergeBack` and `syncFromSource`, and the multi-statement wrapper of `execute`, therefore start with `BEGIN IMMEDIATE`. This (a) holds the write lock on every instance for the whole prepare phase, (b) makes D20's in-transaction dirty check reliable, because no peer can make the source dirty while the lock is held, and (c) avoids a `SQLITE_BUSY_SNAPSHOT` failure when a transaction that already read a snapshot tries to become a writer after a peer advanced the store.
- Across processes, library users acquire file locks in the same sorted order. A peer waiting on a held lock fails after its busy timeout, so there is no infinite deadlock.
- To verify with a test: that `BEGIN IMMEDIATE` takes the lock at once. Supporting evidence: `bindings.md` says DoltLite's own Go driver starts transactions with `BEGIN IMMEDIATE` so that lock contention surfaces at `Begin`.

**Refinements.**

1. **Retry classification (D12).** `retryable` is also true for `SQLITE_BUSY_SNAPSHOT` (`database is locked`), which DoltLite returns when a read snapshot cannot upgrade to a writer, and when a stale working-set publish is refused. "Retryable" means: restart the whole call. The library has already rolled back, and a statement cannot simply be re-run inside a transaction that hit a snapshot error.
2. **Two connections on one branch (D5).** DoltLite never overwrites a working set that a connection has not read. A stale write is refused with `SQLITE_BUSY_SNAPSHOT`, so two live workspaces on one sandbox branch get refused writes instead of silent overwrites.
3. **Hints (D16).** A connection opened read-only never blocks a writer, and still sees a peer's committed and uncommitted work. Hints read other sandboxes' uncommitted rows through a read-only connection on `<file>@<other>`. Keep read transactions short (open, read, close), because a writer's `COMMIT` waits for open readers up to its busy timeout. SQLite commit hooks do not fire for ref moves (`dolt_commit`, `dolt_branch`, `dolt_tag`, `dolt_checkout`, `dolt_reset('--hard')`), so hints must poll `dolt_branches`.
4. **D9 verified.** `PRAGMA query_only` blocks every `dolt_*` function that would write, with `attempt to write a readonly database`.
5. **Attach validation (D5).** `SELECT doltlite_engine()` must return `prolly`. Stock SQLite files open on the stock engine, where `dolt_*` functions fail. A missing file is refused rather than silently created. In-memory databases are not supported in v1.
6. **`dolt_commit` return value.** It returns a scalar: the commit hash, or a status string. `commit()` returns the raw scalar, and the library treats it as a hash only if it is 40 lowercase hex characters.
7. **Peer-deleted branch (D10, D11).** When a peer deletes a branch (for example `discard: true`, which uses `-D`), a connection parked on it can still read its snapshot, but its writes fail naming the missing branch. It recovers by connecting to an existing branch. This is documented.
8. **Long merges.** A version-control command is one write transaction, so a long merge blocks other writers on that file for its whole run. Documented.
9. **Out of scope for v1.** In-memory and shared in-memory databases, stock SQLite files, lazy clones (`lazy_origin=1`), remotes and credentials, `dbstat`.
10. **Optional polling shortcut.** `PRAGMA data_version` changes when another connection commits. Whether it also changes on branch or tag operations is to be verified before relying on it.

**Choices from the specification's section 14 (accepted on the owner's instruction).**

- `executeInstance` convenience on `Workspace`.
- `saveWork`, `mergeBack` and `syncFromSource` return `InstanceOutcome[]` on success.
- Library error codes: `NO_SOURCE_BRANCH`, `SOURCE_BRANCH_MISSING`, `SANDBOX_EXISTS`, `INVALID_SANDBOX_NAME`, `UNSAVED_WORK`, `SOURCE_DIRTY`, `UNMERGED_WORK`, `TRANSACTION_CONTROL_NOT_ALLOWED`, plus `FILE_NOT_FOUND`, `UNSUPPORTED_DATABASE`, `NOT_A_DOLTLITE_DATABASE` and `INVALID_ARGUMENT`.
- The resolution vocabulary `"sandbox" | "source"` (the library maps it to ours/theirs per operation).
- `previewMerge` and `previewSync` options `includeRows` and `rowLimit`.
- `busyTimeoutMs` default 5000.
- `DoltLiteInstance` keeps a public constructor with an options argument (`busyTimeoutMs`, `committer`).
- `DoltLiteInstance.merge` rolls back on conflict and returns a report. `checkout()` on a workspace-owned instance throws, because the sandbox connection must stay on the sandbox branch.
- Merge commit message: `Merge <from> into <to>`. `saveWork` rejects an empty or whitespace-only message with `INVALID_ARGUMENT`.
- `enableHints(workspace)` returning a `Hints` object (the core stays free of hints code).
- The `ConflictHint`, `StatusRow` and diff result shapes. `StatusRow` columns are confirmed against `dolt_status` by a test. **[Refined by D34: `StatusRow.staged` is a boolean.]**
- Generated sandbox id: 8 random lowercase letters and digits, for example `ws-k3f9a2xq`.

---

## D25. Findings from the remaining DoltLite pages (Verified)

Read: `dolt_commit.md`, `dolt_reset.md`, `dolt_ignore.md`, `dolt_nonlocal_tables.md`, `dolt_docs.md`, `dolt_cherry_pick.md`, `dolt_rebase.md`, `dolt_constraint_violations.md`, `dolt_workspace.md`, `dolt_hashof.md`, `dolt_gc.md`, `dolt_tests.md`, `dolt_version.md`, `dolt_schemas.md`, `dolt_dump.md`, `bindings.md`, `embedding.md`, the remote and credential pages, and `agents.md`. With D19 and D24, every page relevant to the library has been read.

**Verified**

- `dolt_commit('--skip-empty', ...)` returns `0` instead of erroring when nothing is staged. `-A` stages new tables too. `dolt_add('-A')` skips tables matched by `dolt_ignore`.
- `dolt_status` columns: `table_name`, `staged` (`1` or `0`), `status` (`new table`, `modified`, `deleted`). A table both staged and further modified appears twice. Tables matched by `dolt_ignore` are hidden.
- `dolt_config` keys are `user.name` and `user.email`. They are per connection and not persisted; any other key is an error.
- `dolt_connect_branch(name)` is documented: it switches to an existing local branch, with none of `dolt_checkout`'s create-from-remote or `-b` behavior.
- `dolt_merge('--no-commit')`: "A possible fast-forward still advances `HEAD`." The combination with `--no-ff` is not documented (see D27).
- Inside `BEGIN`, a conflicting `dolt_merge` raises the error `Merge has N conflict(s). Resolve and then commit with dolt_commit.` and the transaction stays open.
- `dolt_commit` and any completed merge commit the enclosing SQL transaction and begin a new one. `agents.md` says to `COMMIT` what follows.
- An authorizer registered with `sqlite3_set_authorizer` sees each `dolt_*` call as `SQLITE_FUNCTION` and may refuse it (`sqlite-compatibility.md`). `node:sqlite` exposes this as `DatabaseSync.setAuthorizer()`. Bun documents the same API. Whether `@dolthub/doltlite` exposes it is a test item (D26).
- `dolt_nonlocal_tables` redirects table names on a branch to a table on another branch. Reads and writes then go to that branch's working set, and the rule itself is an ordinary versioned row that merges like any other.
- Tables matched by `dolt_ignore` stay in the working set, are never staged by `dolt_add('-A')`, and do not block a pull.
- `dolt_hashof_db([rev])` hashes every table root and the catalog membership, and accepts `WORKING` and `STAGED`.
- `dolt_gc` is manual. Unreachable chunks, including those of deleted sandbox branches, occupy space until it runs. It needs exclusive access.
- `dolt_reset` inside `BEGIN` ends the SQL transaction, and a later `ROLLBACK` does not undo it.

---

## D26. Execution guard on workspace-owned connections (Accepted; chosen by Claude on the owner's instruction, review welcome)

**Decision.** Every connection a workspace owns (sandbox connections, and the connections behind `getInstance(id)` for a workspace-owned instance) gets an authorizer while it runs caller-supplied SQL through `query`, `queryInstance`, `execute`, `executeInstance` or the `query` and `execute` tools. The library's own internal statements (saveWork, merges, resolutions, guards) run with the guard switched off, inside the per-connection queue. The guard is default-deny for anything that could leave the sandbox:

- **`dolt_*` functions.** **[Superseded by D39: only the read-only functions remain on the allowlist.]** Every function whose name starts with `dolt_` is refused unless it is on this sandbox-local allowlist: `dolt_add`, `dolt_commit`, `dolt_reset`, `dolt_clean`, `dolt_cherry_pick`, `dolt_revert`, `dolt_conflicts_resolve`, `dolt_verify_constraints`, plus the read-only `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`. Refused examples: `dolt_checkout`, `dolt_connect_branch`, `dolt_branch`, `dolt_tag`, `dolt_merge`, `dolt_rebase`, `dolt_commit_all`, `dolt_default_branch`, `dolt_config`, `dolt_gc`, `dolt_dump`, all remote and `dolt_creds_*` functions. Functions DoltLite adds later are refused until they are added to the allowlist.
- **Writes to `dolt_nonlocal_tables`** are refused.
- **`ATTACH` and `DETACH`** are refused.
- **Transaction control** (`SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT`) is refused, which replaces keyword detection (D13). The error code is `TRANSACTION_CONTROL_NOT_ALLOWED`.
- **PRAGMA assignments** to `query_only`, `busy_timeout`, `trusted_schema` and `writable_schema` are refused. Reading any pragma is allowed.
- **`query` and `queryInstance` accept exactly one statement.** A string with more than one statement is refused with `INVALID_ARGUMENT`. Without this rule, `PRAGMA query_only=0; DELETE …` would defeat D9.
- After every `execute`, the library checks that `active_branch()` is still the sandbox. If not (which the guard should make impossible), it reconnects the connection to the sandbox and throws.

Refusals use the new library error code `NOT_ALLOWED_IN_WORKSPACE`, which names the refused function, table or action. A standalone `DoltLiteInstance` (not owned by a workspace) gets no guard: it is the host's own unrestricted tool.

**Why.** Without the guard, one `execute` call from an agent can move the sandbox connection onto the source branch (`dolt_checkout`), delete another workspace's sandbox (`dolt_branch('-D', …)`), redirect writes to the source branch through `dolt_nonlocal_tables`, or write another file through `ATTACH`, outside the file mutex. The sandbox model, D20 and the tool permission profiles all depend on these routes being closed. The authorizer is enforced by SQLite itself, so it does not have the false positives of keyword matching (D9's original reasoning) and it cannot be bypassed with comments or string tricks.

**Consequences.**

- Cherry-pick and revert stay reachable through `execute` on the sandbox (the non-goal in section 1 of the specification is unchanged). Both need a clean working set and behave like merges on conflict. **[Superseded by D39: not available inside a workspace in v1.]**
- Calls that a `dolt_*` function makes internally are not seen by the authorizer (documented in `sqlite-compatibility.md`), which is the desired behavior: the guard decides on the top-level call.
- **Hard requirement on the driver.** The guard needs `setAuthorizer` from `@dolthub/doltlite`. Test 28 confirms it on Node and Bun. If the installed driver lacks it, workspace construction fails with `UNSUPPORTED_DRIVER` rather than running without the guard. If test 28 fails for the current driver release, this decision goes back to the owner before the build continues.
- The allowlist is a named constant in the code and is listed in the library documentation and in the tool descriptions, so an agent knows what it may call. **[Refined by D40: in the documentation and `WORKSPACE_AGENT_GUIDE`; there are no tool descriptions.]**

---

## D27. Corrections to the merge machinery (Accepted; chosen by Claude on the owner's instruction, review welcome)

Applies to `mergeBack`, `previewMerge`, `syncFromSource`, `previewSync` and `DoltLiteInstance.merge`.

1. **Pre-checks run under the lock.** All file mutexes are acquired (sorted order, D2) before any pre-check (`UNSAVED_WORK`, `SOURCE_DIRTY`). This removes the window in which another call in the same process could change the state between check and merge.
2. **A conflict raises an error; that is expected.** Inside `BEGIN IMMEDIATE`, `dolt_merge` raises `Merge has N conflict(s)…` when it finds conflicts. The prepare step catches that error, confirms the transaction is still open (the driver's `isTransaction`, or `sqlite3_get_autocommit` semantics), and then reads the conflict tables. Any other error, or a closed transaction, is a real failure of that instance: every prepared instance is rolled back and the error is reported. Whether recording constraint violations also raises an error is undocumented, so the step handles both cases the same way (test 30).
3. **HEAD must not move during prepare.** The library reads `dolt_hashof('HEAD')` before and after the merge. If it moved, the merge was durably applied (a fast-forward). No further instance is prepared, every other instance is rolled back, and the moved instance is reported as `succeeded` with detail `fast-forwarded during prepare`. Test 1 is a hard gate that should make this unreachable with `--no-ff`.
4. **Close the transaction `dolt_commit` opens.** After each `dolt_commit` inside a transaction, the library immediately issues `COMMIT` on the new, empty transaction, so the connection never holds DoltLite's write lock after the operation.
5. **Partial commit-phase failure.** If the commit of one instance fails, the library keeps committing the remaining prepared instances (each is clean and still holds its lock), then throws `WorkspaceOperationError` listing every outcome. Re-running finishes the failed instance, because committed instances are skipped (D3).

**Why.** Item 2 is what DoltLite actually does and the earlier text assumed the merge call returns normally. Item 3 protects the all-or-nothing guarantee against undocumented flag behavior. Item 4 avoids a lingering write lock. Item 5 leaves the files closer to the intended end state than rolling back clean, already-prepared instances would.

---

## D28. `saveWork` uses a single commit call (Accepted; chosen by Claude on the owner's instruction, review welcome)

**Decision.** Per instance, under the file mutex and in autocommit: `SELECT dolt_commit('-A', '--skip-empty', '-m', ?)` with the message bound as a parameter. A return value of `0` means nothing was staged: the instance is `skipped`. A 40-character lowercase hex value is the `commitHash`. Anything else goes to `detail`.

**Why.** D4's reason for the separate status check (a `dolt_commit` with nothing to commit ends the SQL transaction) does not apply in autocommit. One call removes the race between the status check and the commit, and halves the round trips.

**Consequences.** Tables matched by `dolt_ignore` are never committed by `saveWork`. D29 reports them.

---

## D29. Ignored tables and nonlocal tables (Accepted; chosen by Claude on the owner's instruction, review welcome)

**Ignored tables.**

- The unmerged-work guard of `destroy` and `detachInstance` (D10, D11) also treats a sandbox as having unmerged work when `dolt_hashof_db('WORKING')` differs from `dolt_hashof_db('HEAD')` while `dolt_status` is empty. That difference can only come from tables matched by `dolt_ignore`, whose content `saveWork` never commits. The `UNMERGED_WORK` error says so, and `discard: true` deletes them.
- `status()` reports `ignoredChanges: boolean` per instance, computed the same way.
- `mergeBack` and `syncFromSource` do not refuse because of ignored tables, since that content can never be merged. Their `UNSAVED_WORK` check stays based on `dolt_status`.

**Nonlocal tables.**

- Not supported in v1. After the sandbox is created or resumed, `attachInstance` checks `SELECT count(*) FROM dolt_nonlocal_tables` on the sandbox connection. If any rule exists, attach cleans up the branch it created (if any) and throws `UNSUPPORTED_DATABASE`, naming `dolt_nonlocal_tables`.
- `syncFromSource` and `previewSync` check the same table after the merge in the prepare phase. If the source introduced rules, every instance is rolled back and the report flags `UNSUPPORTED_DATABASE`.
- The guard of D26 refuses writes to `dolt_nonlocal_tables` on workspace connections.

**Why.** A nonlocal rule sends sandbox writes straight to another branch's working set, which breaks sandbox isolation, makes the source dirty (and so blocks `mergeBack` through D20) and merges the rule itself back. Supporting it safely would need a design of its own. Ignored tables are the only way work can sit in a sandbox, invisible to `dolt_status`, and be lost by `destroy`.

---

## D30. Per-row resolution rules (Accepted; chosen by Claude on the owner's instruction, review welcome)

Refines D3a. A `RowChoice` is `{ pk, take }`.

- **Matching.** `pk` is keyed by the base table's primary-key column names. The library maps them to the conflict table's `base_*`, `our_*` and `their_*` columns by reading `PRAGMA table_xinfo` on both tables and matching by position, which handles the `_1`, `_2` suffixes DoltLite adds when a column name collides with a metadata column. A `pk` that matches no conflict row is an `INVALID_ARGUMENT` error, never silently ignored.
- **Keeping the connection's own side (ours).** Delete the conflict row (`DELETE FROM dolt_conflicts_<table> WHERE dolt_conflict_id = ?`).
- **Taking the other side (theirs).** If the other side's diff type is `removed`, delete the row from the real table by primary key. If our side's diff type is `removed`, insert the other side's values. Otherwise update the real table row by primary key with the other side's values. Then delete the conflict row. All values are bound parameters and all identifiers are quoted (D32).
- **Tables without a primary key.** Row-level resolution is not supported (`INVALID_ARGUMENT`). Table-level resolution still works.
- **Rows not named in the plan** follow the table-level choice, then the instance default, then `force`. Anything left is reported as an unresolved conflict.
- **Triggers.** Writing the real table fires the user's triggers. This is documented. The library does not disable them.

---

## D31. Encoding values in results (Accepted; chosen by Claude on the owner's instruction, review welcome)

- **Native results.** Rows from `query`, `queryInstance`, `execute` and `executeInstance` keep native JavaScript values: `number`, `string`, `null`, `Uint8Array` for BLOBs, and `bigint` for integers outside the safe range. The library reads integers in big-integer mode and converts every value within `Number.MAX_SAFE_INTEGER` to `number`, so callers see `bigint` only when precision would otherwise be lost.
- **JSON results.** Everything the library itself builds (outcomes, conflict reports, diffs, logs, status, hints) and everything the `tools` module returns **[the tools module is removed by D40]** uses one JSON encoding for user cell values: `bigint` becomes a decimal string, and a BLOB becomes `{ "$base64": "<base64>" }`. `lastInsertRowid` is a `number` when safe, otherwise a decimal string.
- The encoder is one exported helper (`toJsonValue`) so hosts can apply it to native rows too.

**Why.** The specification promised JSON-serializable results everywhere, which was false for BLOBs (including vec1 vectors) and for large integers such as the hashed rowid alias of a non-integer primary key.

---

## D32. Building SQL safely (Accepted; chosen by Claude on the owner's instruction, review welcome)

Required by the organization's security baseline (parameterize all queries; never concatenate input into SQL).

- **Values are always bound parameters**, including commit messages, branch names passed to `dolt_*` functions, conflict ids and primary-key values.
- **Identifiers** (table names in `dolt_diff_<table>`, `dolt_conflicts_<table>`, real tables during row resolution) are quoted with one helper that wraps the name in double quotes and doubles any embedded double quote. Table names come from DoltLite's own catalog, never from free text alone.
- **Ref arguments to table-valued functions** (`dolt_log(?)`, `dolt_diff_<table>(?)`, `dolt_diff_summary(?)`, `dolt_patch(?, ?)`) are bound as parameters. Test 31 confirms that each surface accepts bound arguments (`dolt_tests.md` documents this for `dolt_test_run`). If a surface does not, the library accepts only branch names made of `A–Z a–z 0–9 . _ / -` for that call and throws `INVALID_ARGUMENT` otherwise, then embeds the name as a quoted literal.
- **Numeric pragma values** (`busy_timeout`) are validated as non-negative integers before use.

---

## D33. Busy waits must not freeze the event loop (Accepted; chosen by Claude on the owner's instruction, review welcome)

**Decision.**

- The native `PRAGMA busy_timeout` is set to a short slice: `min(busyTimeoutMs, 100)` ms.
- The library retries busy errors itself, asynchronously with backoff, until `busyTimeoutMs` has passed, but only at safe restart points: `BEGIN IMMEDIATE`, a single autocommit statement (including an autocommit `dolt_*` call, which takes no effect when it fails), and reads outside a transaction.
- For `COMMIT` statements, the native busy timeout is raised to the full `busyTimeoutMs` for that statement only, because a writer's `COMMIT` waits for open readers and readers are short.
- Busy errors inside an open transaction are never retried statement by statement. The whole call is rolled back and the error reaches the caller with `retryable: true` (D24).

**Why.** The driver is synchronous, so a native busy wait blocks the whole Node event loop. With a 5-second native timeout and sorted locking across several files, a contended `mergeBack` could freeze a host server for N × 5 seconds, and in-process hint polling would stall with it.

---

## D34. API clarifications (Accepted; chosen by Claude on the owner's instruction, review welcome)

- **`StatusRow.staged`** is a `boolean` (DoltLite returns `1` or `0`).
- **`DoltLiteInstance`.** The constructor options gain `id?: string` (default: the absolute file path) and `branch?: string` (a standalone instance opens on this branch, otherwise on the default branch). A workspace-owned instance shares the workspace's file mutex, connection queue and guard (D26). `checkout()` and `merge()` throw on a workspace-owned instance; use `syncFromSource` and `mergeBack` instead. `add()` with no argument stages everything (`'-A'`). Standalone instances also take the process-wide file mutex for writes.
- **Multi-statement `execute`.** Returns no `rows`. `changes` is the difference in `total_changes()` before and after the call, and `lastInsertRowid` comes from `last_insert_rowid()`.
- **Counting statements.** The library prepares the string and compares the prepared statement's source text (`sqlite3_sql`, exposed as `sourceSQL` in `node:sqlite`) with the input. If the remainder holds more than whitespace, semicolons and comments, the string has several statements. Test 11 confirms the driver behavior. Statements that return rows are detected from the prepared statement's column list.
- **File paths.** The mutex key is the canonical path (`fs.realpath`), so symlinks and relative paths share one mutex. `file:` URIs are refused with `INVALID_ARGUMENT`; callers pass plain file system paths.
- **Registry version.** The `globalThis` registry carries `formatVersion: 1`. A library copy that finds an incompatible version throws at first use instead of silently keeping a separate mutex.
- **Previews.** `previewMerge` and `previewSync` never change data, but they take write locks for the length of the preview and refuse when a source is dirty. This is documented and stated in the tool descriptions.
- **Storage growth.** The library never runs `dolt_gc`. Deleted sandbox branches keep their chunks until the host runs `dolt_gc` (for example through a standalone `DoltLiteInstance`) at a time when no writer is active. Documented.
- New library error codes: `NOT_ALLOWED_IN_WORKSPACE` (D26) and `UNSUPPORTED_DRIVER` (D26).

---

## D35. `resume: true` with a missing sandbox fails (Accepted)

**Decision.** If `attachInstance` is called with `resume: true` and the sandbox branch does not exist on that instance, it throws the library error `SANDBOX_MISSING`, naming the instance, the file and the sandbox branch name. It creates nothing. The caller attaches that instance again without `resume` to create a fresh sandbox there.

**Why.** A sandbox can be missing on some instances after a crash part-way through `attachInstance` or `destroy`. Creating it silently would also hide a mistyped `sandboxBranchName`: the workspace would start an empty sandbox while the real work sat orphaned on the old branch. Failing explicitly keeps D5's rule that the library never guesses about sandbox branches.

**Consequences.**

- Recovery after a crash: attach each instance with `resume: true`; for every instance that throws `SANDBOX_MISSING`, decide whether a fresh sandbox is right and attach it without `resume`.
- The error message tells the caller both possible causes (crash part-way through attach or destroy, or a wrong sandbox name) and the fix.
- `SANDBOX_MISSING` joins the library error codes. It is not retryable.

---

## D36. Destructive options in the tool layer are off unless the host allows them (Accepted)

**[Superseded by D40: there is no tool layer, so this decision no longer applies.]**

**Decision.** A tool permission profile has a field `allowDestructive: boolean`, default `false`. When it is `false`, the tools refuse `force: true` (on `mergeBack` and `syncFromSource`) and `discard: true` (on any tool that ever exposes it) with the library error `NOT_ALLOWED_BY_PROFILE`, naming the tool and the option. Neither built-in profile sets it: `readOnly` has no destructive tools at all, and `full` has `allowDestructive: false`. A host that wants an agent to force merges defines a custom profile with `allowDestructive: true`.

**Why.** `force` lets the sandbox overwrite other people's conflicting rows on the source branch, and `discard` deletes unmerged work. Both should be a deliberate host decision, not something an agent can do because it was given the `full` profile.

**Consequences.**

- The tool schemas still list the `force` parameter, with a description saying it is refused unless the host allows destructive options, so an agent understands the refusal.
- The refusal happens before any database work, so nothing is locked or changed.
- `NOT_ALLOWED_BY_PROFILE` is a library error, not retryable. It is also used when a tool outside the profile's allowlist is called.
- The core API is unaffected: hosts calling `mergeBack({ force: true })` directly are not restricted.

---

## D37. Workspace lifecycle stays host-only (Accepted)

**[Superseded by D40: there is no tool layer. The intent still holds: only the developer's code attaches files and ends workspaces.]**

**Decision.** The tools module never exposes `attachInstance`, `detachInstance` or `destroy`, and a custom profile cannot add them, because no such tools exist. Only the host creates workspaces, attaches database files and ends workspaces.

**Why.** The host decides which database files an agent may touch and when a workspace ends. An agent can never open an arbitrary file path or delete a sandbox, so no path allowlist or extra guard is needed.

**Consequences.**

- `discard` is not reachable through the tools at all. D36 still covers `force`.
- An agent that wants a workspace cleaned up or another database attached asks the host, for example through its normal reply. The host's own code calls the core API.
- The tool list in D21 and section 9 of the specification is final for v1. **[Refined by D38: one read-only tool, `describe`, is added.]**

---

## D38. Agents learn the library, never DoltLite: static guide plus `describe()` (Accepted)

**Principle (stated by the owner).** Agents never use DoltLite directly. They use only this library, programmatically, exactly like human programmers do. The library is the whole surface an agent sees.

**Decision.**

- The library exports a static string constant, `WORKSPACE_AGENT_GUIDE`, written and maintained as part of the library's documentation. It describes only the library: what a sandbox is, one `execute` call as the atomic unit, `saveWork`, `syncFromSource`, `previewSync`, `mergeBack`, `previewMerge`, resolutions and `force`, what `retryable` means, the refusals (`UNSAVED_WORK`, `SOURCE_DIRTY`, `UNMERGED_WORK`) and what the execution guard refuses. It contains no DoltLite operating instructions.
- `Workspace.describe()` is a new read-only method returning live, JSON-serializable facts: the sandbox branch name, the sandbox prefix, and for each instance its id, file path, source branch, and the `InstanceStatus` fields of D15. It is the same data as `listInstances()` plus `status()` in one call.
- The tools module gains one read-only tool, `describe`, in the `readOnly` and `full` profiles. It returns `{ guide: WORKSPACE_AGENT_GUIDE, workspace: <describe() result> }`. **[Superseded by D40: no tools module. `WORKSPACE_AGENT_GUIDE` and `describe()` stay.]**
- **The library never reads or returns the database's own `AGENT.md`** (the `dolt_docs` row). That text teaches direct DoltLite use, which contradicts the principle.

**Why.** An agent driving the library needs its rules, and a guide written for the library cannot drift into advice the guard refuses. The live facts change, so they come from a method rather than the static text.

**Consequences.**

- `WORKSPACE_AGENT_GUIDE` is versioned with the library and reviewed whenever the public API or the guard's allowlist changes. A unit test checks that every public method and error code it names exists.
- `dolt_docs` rows remain ordinary versioned data: an agent could still read the table through `query`, like any other table. The library simply never surfaces it on its own.
- The principle also bears on the guard's allowlist (D26) and on whether the tools module is kept (D21). **[Resolved by D39 and D40.]**

---

## D39. The guard allows only read-only version-control functions (Accepted)

**Decision.** Narrows D26 under the principle of D38. On workspace-owned connections, `query`, `queryInstance`, `execute`, `executeInstance` and the `query` and `execute` tools accept plain SQL plus these read-only functions only: `dolt_hashof`, `dolt_hashof_table`, `dolt_hashof_index`, `dolt_hashof_db`, `dolt_hashof_catalog`, `dolt_merge_base`, `dolt_version`. Every other `dolt_*` function is refused with `NOT_ALLOWED_IN_WORKSPACE`, including `dolt_add`, `dolt_commit`, `dolt_reset`, `dolt_clean`, `dolt_cherry_pick`, `dolt_revert`, `dolt_conflicts_resolve` and `dolt_verify_constraints`. All other rules of D26 are unchanged. Reading DoltLite's system tables and table-valued functions (`dolt_log(...)`, `dolt_diff_<table>`, `dolt_status` and so on) through `query` stays allowed, because it changes nothing.

**Why.** Agents and programmers use the same core API, so the guard cannot distinguish them. Every state change to version control now goes through a library method, with its reporting, locking and refusals. An agent has no direct DoltLite write path.

**Consequences.**

- Cherry-pick and revert are not available inside a workspace in v1. A host that needs them uses a standalone `DoltLiteInstance`, which has no guard.
- There is no way to discard uncommitted sandbox changes in v1 short of `destroy({ discard: true })`. A dedicated method such as `discardWork()` can be added later if needed.
- Writes to the writable DoltLite system tables (`dolt_workspace_<table>`, `dolt_conflicts_<table>`, `dolt_constraint_violations_<table>`) are also refused through the guard, since they are version-control operations too. `dolt_docs`, `dolt_ignore` and `dolt_tests` remain writable like ordinary versioned tables. `dolt_nonlocal_tables` stays refused (D26).
- `WORKSPACE_ALLOWED_DOLT_FUNCTIONS` and `WORKSPACE_AGENT_GUIDE` reflect the narrowed list.

---

## D40. No tools module: the library is a pure code API (Accepted)

**Decision.** The optional `tools` module (D21) is removed, together with everything that only existed for it: function-calling schemas, `runTool`, permission profiles, `allowDestructive` (D36), the lifecycle rule for tools (D37), the `describe` tool (D38) and the `NOT_ALLOWED_BY_PROFILE` error. The package exports `.` (core) and `./hints` only.

**Owner's statement.** The library is a custom TypeScript wrapper around DoltLite. Developers import it into their own applications to work with DoltLite databases. It has no business calling LLMs or any other third-party service. "Agents" means agents under the control of the developer who imported the library; they call the same code API the developer's own code calls.

**Consequences.**

- The library contains no LLM-related code. (The removed module never called an LLM either; it only described the methods for function calling. It is removed because that glue belongs in the developer's application.)
- Protection against agents rests entirely on the core: the execution guard (D26, D39), the refusals (D14, D20, D29) and the explicit `force` and `discard` options, which only the developer's code can pass.
- `WORKSPACE_AGENT_GUIDE` and `Workspace.describe()` (D38) stay as plain exports a developer can hand to their agents.
- Everything the library builds itself stays JSON-serializable (D31), which still helps developers who pass results to their agents.

---

## D41. Databases the app only partly uses need no library feature (Accepted)

**Owner's requirement.** Some attached databases are only partly needed by the application: the app reads and writes a subset of their data through its own queries and ignores the rest.

**Decision.** No access-control or scoping feature is added. The app simply runs the queries it needs through `queryInstance` and `executeInstance`. Every instance is attached the same way.

**Why.** Version control already handles this. A sandbox branch contains every table, but the app only writes the tables it needs. In a three-way merge, tables the sandbox never changed cannot conflict and come through untouched; `status` and `diff` list only changed tables. Ignored tables changed by others on the source branch reach the sandbox through `syncFromSource` and are harmless.

**Consequences.**

- The test suite includes multi-database scenarios where some instances are used broadly and others only through a small set of app-defined queries touching a subset of tables. The tests check that the ignored tables come through every save, sync, merge and destroy unchanged, both in the sandbox and on the source branch.
- Hints may report "source moved" on tables the app ignores. This is documented as expected noise.

---

## Open questions for the owner

1. ~~`resume: true` when the sandbox is missing on some instances.~~ Resolved by D35 (option A).
2. ~~Destructive options in the tool layer.~~ Resolved by D36 (option A).
3. ~~Whether workspace lifecycle is exposed as tools.~~ Resolved by D37 (option A).
4. ~~Agent guide helper.~~ Resolved by D38.
5. ~~Should the guard's allowlist be narrowed?~~ Resolved by D39 (option A).
6. ~~Keep the optional `tools` module?~~ Resolved by D40: removed.

No open questions remain.

---

## Cross-cutting rules derived from the DoltLite docs

- Branch operations (`dolt_branch`, `dolt_checkout -b`, `dolt_tag`) are durable and are not undone by `ROLLBACK`. A failed `attachInstance` can leave a stray sandbox branch, so attach must clean up after itself.
- `destroy()` must switch each connection off the sandbox branch before deleting it. Deleting an attached branch fails with `branch '<branch>' is attached in this connection`.
- Set `busy_timeout` on every connection, including read-only use. A peer's publish or `dolt_gc` briefly blocks readers. (How long the native wait may be: D33.)
- `dolt_*` commands are direct-only (not usable in views, triggers, generated columns or indexes).
- Cherry-pick and revert are not available inside a workspace in v1 (D39). A host can use them through a standalone `DoltLiteInstance`. Both need a clean working set and behave like merges on conflict.

## Items to verify with tests

The authoritative list is section 12 of the specification. Earlier open items 1 to 5 of this log are tests 1, 2, 3, 4 and 5 there.