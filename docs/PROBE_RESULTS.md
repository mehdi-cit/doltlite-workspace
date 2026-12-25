# Probe results

Environment: Windows 11 x64, Node 24.22.1, Bun 1.4.5, `@dolthub/doltlite` 0.51.15. All probes pass on both runtimes (38 tests). Raw observations per probe: `docs/probe-observations/<id>.node.json` (those of Bun, which is not supported, are in the git history only). Node and Bun observed the same behavior everywhere (only hashes, pointers and timings differ).

| Probe | Gate | Result | Matches docs |
|---|---|---|---|
| P01 | GATE | pass | yes |
| P02 | GATE | **redefined**: driver has no `setAuthorizer`; P02a to P02f prove the replacement guard (EXPLAIN bytecode) is feasible. See `GUARD_DESIGN.md`, DEVIATIONS 1 | no (driver lacks the API) |
| P03 | GATE | pass | yes |
| P04 | GATE | pass | yes |
| P05 | | pass | yes, one detail differs (lock after `dolt_commit`) |
| P06 | | pass | partly (`--abort` keeps the transaction) |
| P07 to P12 | | pass | yes |
| P13 to P23 | | pass | yes, with notes below |
| P24 | | pass on Node (added later, not run under Bun) | not in the spec |

## P01 GATE: `dolt_merge('--no-ff','--no-commit', ?)` inside `BEGIN IMMEDIATE`
- Ran: `main` and `ws-a`, fast-forwardable case and diverged case. Read `dolt_hashof('HEAD')`, `BEGIN IMMEDIATE`, `SELECT dolt_merge('--no-ff','--no-commit',?)` with the branch bound.
- Observed: no error; `inTransaction` true; HEAD unchanged in both cases (no fast-forward even when possible); merged rows visible; `dolt_add('-A')` + `dolt_commit('-m', ?)` returned a 40-hex hash equal to the new HEAD; `COMMIT` ok; `dolt_commit_ancestors` shows two parents.

## P02 GATE (redefined): execution guard without `setAuthorizer`
- Observed: `typeof db.setAuthorizer` is `undefined` (Node and Bun); no authorizer constants.
- P02a: `EXPLAIN <sql>` lists every called function in a `Function` opcode (`p4` = `name(argc)`), name already lowercased, through mixed case, quoted names, `CASE`, subqueries. EXPLAIN does not execute the statement (active branch and branch list unchanged).
- P02b: `BEGIN/COMMIT/END/ROLLBACK` give an `AutoCommit` opcode; `SAVEPOINT/RELEASE/ROLLBACK TO` give `Savepoint`; `ATTACH`/`DETACH` appear as `Function` `sqlite_attach`/`sqlite_detach`. Plain INSERT/UPDATE/DELETE/SELECT/CREATE TABLE show none of these.
- P02c: **a PRAGMA assignment takes effect at prepare time, even under `EXPLAIN`** (`EXPLAIN PRAGMA query_only=1` set it; `PRAGMA busy_timeout=777` was applied by `prepare` alone). Pragmas therefore need a lexical check *before* any prepare of caller SQL. A pragma read has a `ResultRow` opcode, an assignment has none. The table-valued form (`pragma_query_only(0)`) refuses arguments: `too many arguments on pragma_query_only() - max 0`.
- P02d: writes to virtual tables (`dolt_nonlocal_tables`, `dolt_ignore`, `dolt_workspace_*`) give `VUpdate` with `p4 = vtab:<pointer>`: the table name is not in the bytecode. `CREATE TRIGGER` gives `ParseSchema` and does not expand the body; a trigger firing is a `Program` opcode, also not expanded.
- P02e: **`createFunction` cannot shadow built-in `dolt_*` functions**: the built-in ran and switched the branch; the override was never called.
- P02f: a `dolt_*` call inside a trigger or view is accepted at `CREATE` but refused at every use with `unsafe use of dolt_branch()` / `unsafe use of dolt_checkout()` (direct-only), so such objects are inert.

## P03 GATE: `BEGIN IMMEDIATE` takes the write lock at once
- A write on another connection (other branch, same file) fails with `errcode 5` ("database is locked") immediately; succeeds after `ROLLBACK`.

## P04 GATE: rollback of a prepared conflicting merge
- After `ROLLBACK`: HEAD and `dolt_hashof_db('WORKING')` unchanged; `dolt_conflicts` and `dolt_constraint_violations` empty; `dirty = 0`; the row keeps the source value.

## P05: conflicts and `dolt_commit` inside a transaction
- Conflicting merge in `BEGIN IMMEDIATE` raises `Merge has 1 conflict(s). Resolve and then commit with dolt_commit.`; `inTransaction` stays true; `dolt_conflicts(table, num_conflicts)` and `dolt_conflicts_t` readable.
- After `dolt_commit` inside the transaction `inTransaction` is true. **Observed difference:** a peer write succeeded even *before* the follow-up `COMMIT`: the transaction `dolt_commit` begins is deferred and holds no lock until its first write. The follow-up `COMMIT` stays (harmless, D27 item 4). Trap 1 is therefore a safety measure, not a lock leak seen in this version.

## P06
- `dolt_merge` refuses a dirty working set that touches the same table: `uncommitted changes would be stomped by merge: t` (the library's own `UNSAVED_WORK`/`SOURCE_DIRTY` pre-checks come first).
- `dolt_merge('--abort')` on a prepared merge: no error, **the transaction stays open** (`inTransaction` true), working set restored. The spec uses `ROLLBACK` regardless.

## P07
- `dolt_branches.dirty` becomes 1 for another connection's uncommitted edit and is visible inside `BEGIN IMMEDIATE`.

## P08
- `dolt_connect_branch(?)` switches and returns; uncommitted rows of a table named like the target branch are untouched. `dolt_checkout('feat')` on a name that is both a table and a branch also switched the branch (no restore here), but remains forbidden by the library.

## P09
- Unmerged: `-d` fails with `branch is not fully merged`; `-D` deletes.
- "Merged" is measured against the deleting connection's branch: from `other` (which lacks the commit) `-d ws-a` fails `branch is not fully merged`; from `main` it succeeds.
- **Windows (this machine):** in-use detection is unavailable, in the same process and for a peer process. `-d` of a branch another connection has checked out: dirty branch -> `branch has uncommitted changes; use --force to delete it`; **clean branch -> deleted silently** under the other connection. On POSIX the expected message is `unsafe to delete or rename branches in use in other sessions...` (asserted on non-Windows, not observable here).

## P10
- `sourceSQL` is the first statement including its `;` and any leading comments; the remainder is the rest (`SELECT 1; SELECT 2` -> `" SELECT 2"`; trailing comment -> `-- trailing`). A `CREATE TRIGGER ... BEGIN ... END;` body is one statement with empty remainder. `columns()` is empty for INSERT and CREATE TABLE, non-empty for SELECT.

## P11
- Bound parameters work for `dolt_log(?)`, `dolt_diff_<t>(?)`, `dolt_diff_summary(?)`, `dolt_diff_stat(?)`, `dolt_patch(?, ?)`, `dolt_branch(?, ?)`, and `dolt_merge('--no-ff', '-m', ?, ?)`. No D32 fallback is needed.

## P12
- Read transaction upgrading after a peer commit on **another branch**: no error. After a peer commit on the **same branch**: `errcode 517` (SQLITE_BUSY_SNAPSHOT), `errstr`/`message` `database is locked`, `code` `ERR_SQLITE_ERROR`. So retry classification sees `errcode` 5 or 517.

## P13
- A read-only connection on `<file>@<other>` sees the other branch's uncommitted rows and does not block a writer. It does not block `dolt_branch('-d')` on Windows (same as P09: dirty branch refused, clean branch deleted).
- **A writer's `COMMIT` did not wait** for an idle read-only connection holding an open read transaction (ms ~ 4, no error). The docs say it waits up to the busy timeout; not reproduced here. Nothing depends on it.

## P14
- `doltlite_engine()`: `prolly` for DoltLite, `orig` for a stock file (made with the bundled CLI and `file:...?doltlite_engine=sqlite`). Fresh file: default branch `main`, initial commit `Initialize data repository (...)` plus the seed commit. Stock file: `dolt version-control features are not available on stock SQLite databases`.
- **Opening a missing path with the driver creates the file** (even for a read). The library must check existence itself (`FILE_NOT_FOUND`).

## P15
- `dolt_config('user.name'|'user.email', ?)` applies to normal and merge commits (committer and email appear in `dolt_log`). Other key: `unknown config key (valid: user.name, user.email)`.

## P16
- `dolt_commit('-A','--skip-empty','-m',?)` returns `0` with nothing staged and a 40-hex hash otherwise. Without `--skip-empty`: `nothing to commit, working tree clean (use dolt_add to stage changes)`. `dolt_status` columns `table_name, staged, status`; `staged` is `0`/`1`; values `new table`, `modified`.

## P17
- After a peer `-D`: reads still work; a write fails `cannot write: branch 'ws-a' no longer exists`; `dolt_connect_branch('main')` recovers.

## P18 (informational)
- `PRAGMA data_version` changes after a peer's autocommit write (1->2), `dolt_commit` (->3), `dolt_branch` (->4) and `dolt_tag` (->5). It is a usable first-level poll, but it also fires for every ordinary write.

## P19
- Under `query_only=1` an INSERT, `dolt_commit`, `dolt_branch`, `dolt_add`, `dolt_tag`, `dolt_merge` and `dolt_reset('--hard')` all fail with `attempt to write a readonly database`.

## P20
- A `dolt_ignore`d table with rows: `dolt_status` empty, `dolt_hashof_db('WORKING')` differs from `('HEAD')`, `dolt_commit('-A','--skip-empty',...)` returns 0, and `dolt_branches.dirty` is 1.

## P21
- `dolt_conflicts_<t>` columns: `from_root_ish`, `base_*`, `our_*`, `our_diff_type`, `their_*`, `their_diff_type`, `dolt_conflict_id`. `DELETE FROM dolt_conflicts_t WHERE dolt_conflict_id = ?` keeps ours; writing `their_v` into the real row and then deleting the conflict row takes theirs; after `dolt_add('-A')`, `dolt_commit`, `COMMIT` the merge is committed.
- One side removed: `their_diff_type = removed`, `our_diff_type = modified`. Keyless table: conflict table has the columns without a key; row-level resolution is refused by the library (spec).
- Column collision: a user column `diff_type` appears as `base_diff_type`, `our_diff_type_1`, `their_diff_type_1` next to the metadata `our_diff_type`/`their_diff_type`: collisions get a numeric suffix, and the user column comes first. Matching by position via `PRAGMA table_xinfo` works.

## P22
- Without big-int mode `9007199254740993` is read as the `number` `9007199254740992` (precision lost). With `setReadBigInts(true)` every integer (even `5`) is a `bigint`, so the library converts safe values to `number` (D31). BLOBs are `Uint8Array`.

## P23
- A path with a space and an `@` in the directory and the file name, and branch names `ws-feature/x@y` and `ws-plain`, open the right file and branch; a write on one branch is invisible on the other.

## P24
- Main, branch and read-only connections: `synchronous` 2 (FULL), `journal_mode` wal, `fullfsync` 0, `checkpoint_fullfsync` 0 (GUIDE 12, Durability).
