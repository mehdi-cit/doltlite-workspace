# Adversarial testing plan

Goal: find every way `doltlite-workspace` can lose data, leak out of a sandbox, corrupt a file, hang, or mislead its caller. The existing suite (617 tests, ~96% line coverage) proves the happy paths and the documented refusals. This plan attacks the assumptions behind them.

Rules for this plan:
- **A test passes only if the library does the safe thing.** Either it refuses with a documented error code and changes nothing, or it succeeds and leaves every file consistent. "It threw something" is not enough: the test also checks the state of every branch afterwards.
- **Every refusal test asserts that nothing changed**: branches, `main` HEAD, working sets, and the file list in the directory (no stray files created).
- **The attacker is anyone who can reach `executeInstance`/`queryInstance` or the agent view**: an LLM agent, a buggy feed, a malicious row value. The trusted host app is not an attacker, but its mistakes count.
- **Concurrency means three things**: async interleaving inside one process, several `Workspace` objects in one process, and several processes on the same file.
- **Results go to `docs/ISSUES-FOUND.md`** with an ID, severity, reproduction, and suggested fix. Probes live in `test/adversarial/`.

Severity scale: **Critical** (a sandbox escape, data loss on `main`, or file corruption), **High** (work lost silently, a guarantee broken, process-wide denial of service), **Medium** (wrong result or misleading API under plausible use), **Low** (an edge case, poor error, or doc gap).

---

## 1. Execution guard (sandbox escape) — G

The guard is a denylist over SQLite bytecode plus a lexical pragma check. Every assumption below must be attacked.

| ID | Case | Expected |
|---|---|---|
| G1 | Every pragma assignment other than the four protected ones (`locking_mode`, `foreign_keys`, `ignore_check_constraints`, `schema_version`, `journal_mode`, `synchronous`, `soft_heap_limit`, `hard_heap_limit`, `threads`, `cache_size`, `mmap_size`, `case_sensitive_like`, `recursive_triggers`, `defer_foreign_keys`, `legacy_alter_table`, `reverse_unordered_selects`, `automatic_index`, `max_page_count`, `auto_vacuum`, `temp_store`, `user_version`, `application_id`) | Each one is either harmless and reset after the call, or refused. Process-wide settings (`soft_heap_limit`, `hard_heap_limit`) must never be reachable. |
| G2 | Pragma state that persists on the shared sandbox connection across calls, affecting the host app's later calls and the library's internal SQL on that connection | Reset after each call, or refused |
| G3 | `ignore_check_constraints=ON` / `foreign_keys=OFF` then writes that violate CHECK / FK, saved and merged | Bad rows never reach `main` without being reported |
| G4 | `PRAGMA schema_version = N` / `writable_schema` (protected) then reads and merges | No corruption; file still opens; `PRAGMA integrity_check` ok |
| G5 | `locking_mode = EXCLUSIVE` on the sandbox connection, then another workspace / process / `mergeBack` on the same file | No permanent lock; other writers proceed or get a retryable busy error |
| G6 | `dolt_*` calls hidden in triggers, temp triggers, views, CHECK constraints, DEFAULT expressions, generated columns, expression indexes, recursive CTEs, window functions, aggregates, `json_each` callbacks | Refused (by the guard or by DoltLite's "unsafe use") and nothing happens to branches |
| G7 | A trigger with plain SQL created by the agent on a user table (`AFTER UPDATE ... BEGIN DELETE FROM t; END`) that fires during the library's own statements: row resolutions in `syncFromSource` (sandbox connection) and in `mergeBack` (unguarded merge connection on `main`) | The library's internal writes must not run attacker SQL against `main` without the caller knowing |
| G8 | TEMP objects (`CREATE TEMP TABLE t`, `TEMP VIEW`, `TEMP TRIGGER`) on the shared sandbox connection: shadowing a real table for the host app, the mapper, row resolution and `status` | Shadowing must not redirect host writes to a table that is never saved |
| G9 | Names: `dolt_*` reserved names, quoting tricks (`"dolt_conflicts_t"`, `[dolt_nonlocal_tables]`, unicode look-alikes, case variants), writes to `dolt_ignore`, `dolt_docs`, `dolt_schemas`, `dolt_tests`, `dolt_branches`, `dolt_tags`, `dolt_remotes` | Writable ones are documented; protected ones refused |
| G10 | `load_extension`, `readfile`, `writefile`, `fts3_tokenizer`, `sqlite_dbpage`, `VACUUM`, `VACUUM INTO`, `ATTACH` in every spelling (`attach database`, inside a trigger, as `sqlite_attach()`) | Refused |
| G11 | Lexer: comments between tokens (`PRAGMA/**/query_only=0`), `EXPLAIN QUERY PLAN PRAGMA`, schema-qualified (`main.query_only`, `"temp".query_only`), function form (`query_only(0)`), unicode whitespace, NUL bytes, very long statements | Protected pragmas never assignable |
| G12 | Multi-statement `execute`: a later statement changes state that an earlier vetting relied on; the remainder computation when `sourceSQL` differs from the input (comments, trailing junk, non-ASCII) | Every statement is vetted; nothing runs unvetted |
| G13 | `queryInstance` with a statement that writes despite `query_only` (CTE + INSERT, `RETURNING`, `dolt_*` functions with side effects that ignore `query_only`) | Refused |
| G14 | Reading other branches from the sandbox (`dolt_at_<t>('main')`, `dolt_diff`, `dolt_log('main')`) | Allowed by design: documented as "the agent can read every branch" |
| G15 | The agent view: everything reachable from `agentView()` (including `syncFromSource({ force, resolutions })`) and whether it can reach `mergeBack`, `destroy`, the file path, or the `Workspace` through prototypes | No merge, no destroy, no path |

## 2. Merge and sync semantics — M

| ID | Case | Expected |
|---|---|---|
| M1 | Partial merge: the process dies, or a commit fails, between instance commits | `partial: true`; a re-run finishes; no double merge; outcome per instance is right |
| M2 | Re-running `mergeBack` after success, after `syncFromSource`, after the source moved on | Idempotent; skipped outcomes; no empty merge commits |
| M3 | The source branch reset to an older commit, force-moved, deleted or renamed while a workspace is attached | Clear error; no merge into the wrong place; no file created |
| M4 | The sandbox branch deleted, reset, or written by another connection between `saveWork` and `mergeBack` | Clear error, or the committed tip is merged and the uncommitted edits stay out |
| M5 | Constraint violations: UNIQUE, FK, CHECK, NOT NULL after a merge; FK across tables changed on both sides | Reported, never committed |
| M6 | Schema changes on both sides: added the same column with different types, dropped vs modified column, renamed table, dropped table vs edited rows, changed primary key, changed index, added trigger | Reported as schema conflicts; nothing committed |
| M7 | Tables without a primary key, `WITHOUT ROWID`, composite keys, keys of type TEXT/BLOB/REAL, generated columns, virtual tables (FTS) | Merge works or refuses clearly |
| M8 | `validate` hook misbehaviour: throws, returns non-array, hangs, calls back into the workspace (`ws.executeInstance` inside validate: deadlock?), tries to write | Refused cleanly, locks released, no deadlock |
| M9 | `previewMerge` vs `mergeBack` disagree (source changed between them) | `mergeBack` decides again under the locks |
| M10 | Empty sandbox (no changes), sandbox ahead with an empty commit, `dolt_ignore`d tables only | Skipped, no merge commit |

## 3. Conflict resolution — R

| ID | Case | Expected |
|---|---|---|
| R1 | A plan naming a table that does not exist or is misspelled, alongside a `default` | Refused, not silently resolved by the default |
| R2 | Row choices on tables with generated columns, hidden columns, columns added on one side, composite keys given in a different order, numeric keys passed as strings or bigint | Correct row or a clear refusal |
| R3 | Whole-row semantics: taking `"sandbox"` reverts the peer's other columns | Documented (README Caveats); test asserts the documented behaviour |
| R4 | Row resolution where the sandbox deleted the row and the peer edited it, and vice versa, and add/add | Correct final row |
| R5 | Triggers firing during row resolution (README says they do) | Documented; see G7 for the security side |
| R6 | `force: true` with schema conflicts / constraint violations | Still refused |
| R7 | A plan for `syncFromSource` vs `mergeBack`: ours/theirs mapping in both directions | "sandbox" always means the workspace's work |

## 4. Attach, names and paths — A

| ID | Case | Expected |
|---|---|---|
| A1 | `@` in the file path, in the source branch, in a custom sandbox name (the driver opens `file@branch`) | Opens the right file and branch, or refuses; **never creates a new database file** |
| A2 | Paths: different case on Windows, 8.3 short names, `\\?\` prefix, UNC, symlink, hard link, trailing dot or space, relative path after `process.chdir` | One mutex per real file, or a documented limit |
| A3 | Attaching the same file twice in one workspace under two ids; the same file in two workspaces with the same custom sandbox name | Refused (`SANDBOX_EXISTS` or similar) |
| A4 | A stock SQLite file, an empty file, a truncated or corrupt DoltLite file, a directory, a file being written by another process, a read-only file | Clear error; file untouched |
| A5 | Source branch names with spaces, unicode, `/`, `HEAD`, `main^`, `main~1`, a tag name, a commit hash | Refused or correct; never a detached/ambiguous ref |
| A6 | Sandbox prefix tricks: prefix that matches existing user branches (`ma` for `main`) and maintenance `deleteSandboxes` with a custom prefix | User branches never deleted |
| A7 | 1,000 instances in one workspace; 1,000 sandboxes in one file (listSandboxes performance) | Works, with stated limits |

## 5. Lifecycle, crash and resume — L

| ID | Case | Expected |
|---|---|---|
| L1 | Calls after `destroy()`, during `destroy()`, two concurrent `destroy()`s, `detachInstance` during an in-flight `executeInstance` | Clear error; no use of closed connections; no unhandled rejection |
| L2 | `resume: true` with a different source branch than the original | Documented risk; test what happens |
| L3 | Kill -9 during `executeInstance` (multi-statement), during `saveWork`, during each `mergeBack` phase, during `destroy` | Files open again; integrity ok; resume finishes |
| L4 | Leaked `Workspace` (never destroyed): open handles, file locks on Windows, process exit | Documented; process can exit |
| L5 | `createDatabase` racing with itself (two processes), on an existing non-DoltLite file, on a directory path, with unicode path | Exactly one creates; others `FILE_EXISTS`; nothing overwritten |

## 6. Concurrency — C

| ID | Case | Expected |
|---|---|---|
| C1 | 50 concurrent `executeInstance` calls on one instance mixed with `saveWork` and `queryInstance` | All serialized; no lost writes; `query_only` never leaks into an execute |
| C2 | Two workspaces in one process merging into the same `main` at the same time | Serialized by the file mutex; both merge or one is refused cleanly |
| C3 | Two processes merging into the same `main` at the same time (no shared mutex) | Serialized by DoltLite's lock; one waits or gets retryable busy; no lost merge |
| C4 | A peer process holding a long write transaction on `main` while `mergeBack` runs | `mergeBack` fails retryably after `busyTimeoutMs`, changes nothing, does not freeze the event loop |
| C5 | Lock ordering across two workspaces with overlapping files attached in different orders | No deadlock |
| C6 | `syncFromSource` while another call queues on the same instance | Queued behind, no interleaving inside the transaction |
| C7 | Event loop freeze: measure the longest synchronous block during busy waits | Bounded by the native busy slice (100 ms) |

## 7. Values and data — D

| ID | Case | Expected |
|---|---|---|
| D1 | Integers beyond 2^53, negative zero, NaN, Infinity, very large REAL | Round-trip exactly or documented |
| D2 | BLOBs (empty, 10 MB), TEXT with NUL bytes, invalid UTF-16 surrogates, emoji | Round-trip; merges and conflict rows preserve them |
| D3 | Params of unsupported types: objects, arrays, Date, undefined, symbols, functions, Buffer | Clear error, nothing written |
| D4 | 1 million rows in a table; a 100k-row conflict; diff and preview with `includeRows` | Bounded memory (`rowLimit`), finishes in reasonable time |

## 8. Mapper — X

| ID | Case | Expected |
|---|---|---|
| X1 | Cycles in object graphs, shared references, the same object in two roots | Deterministic, no infinite loop |
| X2 | Keys changed in place, keys colliding between new objects, NaN/undefined key values | Delete+insert, or `INVALID_MAPPING`/`CONFLICT` |
| X3 | Identifiers needing quotes (spaces, quotes, keywords, unicode) in table/column names | `toSql` quotes correctly; no SQL injection via names or values |
| X4 | Converters that throw, return undefined, return non-SQL values | Clear error |
| X5 | `deserializeChangeSet` on hostile JSON (prototype pollution `__proto__`, huge numbers, wrong shapes) | Rejected; no pollution |
| X6 | `merge` of change sets touching the same row in different ways | `ChangeSetConflictError` with db, table, key |

## 9. Hints, maintenance and errors — H/E

| ID | Case | Expected |
|---|---|---|
| H1 | Hints listener that throws or is slow; enable/disable repeatedly; poll interval 0 | Never breaks the operation; no timer leak |
| E1 | Error messages: no file paths or SQL text leaked to the agent view beyond what is documented | Documented |
| E2 | `toJSON` / `structuredClone` of `WorkspaceOperationError` (logged by apps) | No circular structure, no secrets |
| E3 | Two incompatible library copies in one process (registry version) | Clear error |
| E4 | API misuse: wrong argument types everywhere (null options, numbers as ids, negative timeouts, huge timeouts) | `INVALID_ARGUMENT`, nothing changed |
