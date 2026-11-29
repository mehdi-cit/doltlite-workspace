# Traceability

> Later additions: every issue in `docs/ISSUES-FOUND.md` (IDs G-, M-, R-, A-, L-, C-, D-, X-, H-, E-) names its test file in `test/adversarial/` (tests are named `FIXED …`, `DOCUMENTED …` or `held: …`, most with the ID; C-2, M-4 and G-6 are covered by the tests their section names); spec changes from them are DEVIATIONS 37.

Updated in each phase. Status after Phase 9 (`hints.test.ts`), Phase 8 (`public-api.test.ts`, `test/smoke/run-smoke.mjs`) and Phase 7 (scenarios in `test/scenarios/`): probes, foundation tests, the integration tests `branch-model`, `query-execute`, `save-status`, `standalone-instance`, `diff-log`, `merge-back`, `resolutions`, `sync` (all under `test/integration/`) and the engine unit tests `test/unit/merge-engine.test.ts`.

## Spec tests (1 to 37) -> tests

| Spec test | Probe (Phase 0) | Library test (phase) |
|---|---|---|
| 1 | `p01-p04-gates.test.ts` [P01] | `merge-back.test.ts` [T01] (diverged and fast-forwardable, two-parent commit) |
| 2 | [P04] | `merge-back.test.ts` [T02] (all rolled back); `merge-engine.test.ts` (every blocking case rolls back all) |
| 3, 5 | `p05-p12.test.ts` [P06] | the engine pre-checks UNSAVED_WORK/SOURCE_DIRTY before merging (so a dirty working set never reaches dolt_merge) and always uses ROLLBACK, never `--abort`: `merge-back.test.ts` refusals, `merge-engine.test.ts` |
| 4, 34 | `p13-p23.test.ts` [P21] | `resolutions.test.ts` [T04][T34] |
| 6 | [P07] | `merge-back.test.ts` [T06] (including the in-transaction repeat in `merge-engine.test.ts`) |
| 7 | [P08] | `integration/connection.test.ts` [T28] guard-off `dolt_connect_branch`; `branch-model.test.ts` (sandbox connection opens on the right branch) |
| 8 | [P09] | `branch-model.test.ts` [T08] (two tests, platform-specific) |
| 9 | | `branch-model.test.ts` [T09] (cleanup after failed attach, resume, SANDBOX_MISSING, tip) |
| 10 | | `merge-back.test.ts` [T10] (data, schema, constraint, primary key) |
| 11 | [P10] | `connection.test.ts` [T11]; `query-execute.test.ts` [T11] (several statements, triggers) |
| 12 | [P12] | `connection.test.ts`, `query-execute.test.ts`, `merge-back.test.ts` [T12] (retryable, nothing committed, re-run works); S10 in Phase 7 |
| 13 | | `save-status.test.ts` [T13]; `merge-back.test.ts` [T13] (commit failure continues, crash and re-run); `merge-engine.test.ts`; S09 in Phase 7 |
| 14 | | `merge-back.test.ts` [T14] (opposite order, no deadlock); `concurrency.test.ts` (acquireMany x100); S08 in Phase 7 |
| 15, 21 | [P13] | `hints.test.ts` [T15] (uncommitted rows only with includeUncommitted, through a short-lived read-only connection) and [T21] (it blocks nobody: write, save, destroy afterwards) |
| 16 | [P23] | `branch-model.test.ts` [T16] |
| 17 | | `test/smoke/run-smoke.mjs` (`npm run test:smoke`): CommonJS `require()` and `import()`, ESM, on Node 24 and Bun; found and fixed the missing `default` export condition (DEVIATIONS 26). also run with Node 22.12.0 (the declared floor): all 446 tests and the smoke test pass (DEVIATIONS 27) |
| 18, 27 | [P19] | `query-execute.test.ts` [T18][T27] |
| 19 | [P03] | `merge-back.test.ts` [T12] (BEGIN IMMEDIATE contention) and [T06][D27] (checks under the lock) |
| 20 | [P12] | no library-level test: a busy-snapshot cannot be induced deterministically through the library. The engine never retries inside a transaction (`concurrency.test.ts` busy, `connection.test.ts`) and BEGIN IMMEDIATE avoids the upgrade case (P03, P12 probes) |
| 22 | [P14] | `branch-model.test.ts` [T22] (two tests) |
| 23 | [P15] | `integration/connection.test.ts` [T23], `branch-model.test.ts` [T23] |
| 24, 33 | [P16] | `save-status.test.ts` [T33]; `standalone-instance.test.ts` (commit return value, status columns) |
| 25 | [P17] | `branch-model.test.ts` [T25] |
| 26 | [P18] | informational probe only; hints use `dolt_branches` (hash, dirty) as spec 8 says, not `data_version` (DEVIATIONS 11) |
| 28 | `p02-guard-feasibility.test.ts` [P02] to [P02f] (redefined, DEVIATIONS 1) | `guard.test.ts`, `connection.test.ts` [T28]; `query-execute.test.ts` [T28]; `s06-s08.test.ts` [S07] (agent escape attempts) |
| 29 | [P05] | `merge-back.test.ts` [T29] (peer writes at once after mergeBack), crash-after-prepare test |
| 30 | | `merge-back.test.ts` [T10][T30] (unique violation), `merge-engine.test.ts` (violations with and without a raised error) |
| 31 | [P11] | `diff-log.test.ts` [T31] (quotes in branch and table names); every diff and log call binds its ranges |
| 32 | [P20] | `branch-model.test.ts` [T32] (ignored content refuses destroy; nonlocal refuses attach) |
| 35 | [P22] | `query-execute.test.ts` (native values); `diff-log.test.ts` [T35] (JSON encoding in diff rows); S11 in Phase 7 |
| 36 | | `s09-s12.test.ts` [S10][T36] (peer process holds the lock, timer keeps ticking, call succeeds after release) |
| 37 | | `s01-s02.test.ts` [S01][S02] (ignored tables unchanged through save, sync, merge, destroy, also when a peer changes them) |

## Decisions (D1 to D41) -> tests

| Decision | Tests (Phase 1) |
|---|---|
| D2 (mutex per canonical file, sorted multi-lock) | `test/unit/concurrency.test.ts` mutex, acquireMany; `errors-registry-paths.test.ts` registry, paths |
| D8 (per-connection FIFO queue) | `concurrency.test.ts` queue; `connection.test.ts` enqueue |
| D12 / D24 (error model, retry classification) | `errors-registry-paths.test.ts` errors |
| D17 (sandbox naming) | `helpers.test.ts` naming |
| D19 (path with @, branch names) | `errors-registry-paths.test.ts` openTarget; probe [P23] |
| D22 / D34 (registry on globalThis, format version) | `errors-registry-paths.test.ts` registry |
| D23 (committer on every connection) | `connection.test.ts`; `integration/connection.test.ts` [T23] |
| D26 / D39 (execution guard, replaced mechanism: GUARD_DESIGN.md) | `guard.test.ts`; `connection.test.ts` guard; `integration/connection.test.ts` [T28] |
| D31 (value encoding) | `helpers.test.ts` json |
| D32 (quoteIdent, safe SQL) | `helpers.test.ts` sql |
| D33 (busy slice, async retry, COMMIT timeout) | `concurrency.test.ts` busy; `connection.test.ts`; `integration/connection.test.ts` [T12] |
| D34 (statement counting, no cache for caller SQL) | `helpers.test.ts`; `connection.test.ts`; `integration/connection.test.ts` [T11] |

| Decision | Tests (Phase 2) |
|---|---|
| D5 (SANDBOX_EXISTS, resume) | `branch-model.test.ts` create/exists/resume |
| D6 (stateless source branch on resume) | `branch-model.test.ts` resume test, source resolution |
| D7 (three-tier source resolution) | `branch-model.test.ts` [T09] resolution |
| D10 / D11 (destroy and detach guard, discard) | `branch-model.test.ts` detach/destroy tests |
| D19 (never dolt_checkout; delete order; -D with discard) | `branch-model.test.ts` [T08], [T16] |
| D29 (ignored content, nonlocal refusal) | `branch-model.test.ts` [T32] |
| D35 (SANDBOX_MISSING) | `branch-model.test.ts` [T09] |

| Decision | Tests (Phase 3) |
|---|---|
| D4 / D28 (saveWork, single call, skip, partial failure) | `save-status.test.ts` |
| D9 (query_only, one statement) | `query-execute.test.ts` |
| D13 (one execute call is one atomic unit) | `query-execute.test.ts` |
| D15 (status, listInstances) | `save-status.test.ts` |
| D20 (sourceDirty in status) | `save-status.test.ts` status test |
| D26 / D39 (guard through the library) | `query-execute.test.ts` guard describe |
| D29 (ignoredChanges, ignored tables never saved) | `save-status.test.ts` |
| D31 (native bigint and BLOB, JSON) | `query-execute.test.ts` |
| D34 (standalone instance, merge returns report, checkout/merge throw when owned) | `standalone-instance.test.ts` |
| D38 (describe) | `save-status.test.ts` |

| Decision | Tests (Phase 4) |
|---|---|
| D15 (diff ranges, log two dots, PK change) | `diff-log.test.ts` |
| D31 (JSON encoding in diffs and logs) | `diff-log.test.ts` [T35] |
| D32 (bound refs, quoteIdent for table names) | `diff-log.test.ts` [T31] |

| Decision | Tests (Phase 5) |
|---|---|
| D3 / D3a / D3b (all-or-nothing, resolutions, force) | `merge-back.test.ts`, `resolutions.test.ts`, `merge-engine.test.ts` |
| D14 (schema conflicts, violations block; force cannot fix) | `merge-back.test.ts` [T10] |
| D20 (SOURCE_DIRTY, repeated in the transaction, preview refuses) | `merge-back.test.ts` [T06], `merge-engine.test.ts` |
| D24 (BEGIN IMMEDIATE) | `merge-engine.test.ts` (calls), `merge-back.test.ts` [T12] |
| D27 (locks first, conflict error handled, HEAD check, COMMIT after dolt_commit, continue after a failed commit) | `merge-back.test.ts`, `merge-engine.test.ts` |
| D30 (row-level rules) | `resolutions.test.ts` |

| Decision | Tests (Phase 6) |
|---|---|
| D18 (syncFromSource, previewSync: roles reversed, force keeps sandbox, only the sandbox changes, skip, UNSAVED_WORK, dirty source allowed) | `sync.test.ts`; side mapping in `merge-engine.test.ts` |
| D29 (nonlocal rule introduced by the source is refused) | `sync.test.ts` [T32] |
| D13 (re-run after an injected commit failure) | `sync.test.ts` [T13] |

## Scenarios (PROMPT 9.6) -> file and covered tests

| Scenario | File | Spec tests / decisions |
|---|---|---|
| S01 | `test/scenarios/s01-s02.test.ts` | T37, D3, D4, D15 |
| S02 | `test/scenarios/s01-s02.test.ts` | T37, D18, D41 |
| S03 | `test/scenarios/s03-s05.test.ts` | T01, T02, T10, D3, D14 |
| S04 | `test/scenarios/s03-s05.test.ts` | T04, T34, D3a, D3b, D30 |
| S05 | `test/scenarios/s03-s05.test.ts` | D18 |
| S06 | `test/scenarios/s06-s08.test.ts` | D20, D27, D29, T32 |
| S07 | `test/scenarios/s06-s08.test.ts` | T28, D26, D39 |
| S08 | `test/scenarios/s06-s08.test.ts` | T14, D2 |
| S09 | `test/scenarios/s09-s12.test.ts` | T13, D3, D5, D35 |
| S10 | `test/scenarios/s09-s12.test.ts` | T12, T36, D33 |
| S11 | `test/scenarios/s09-s12.test.ts` | T35, D31 |
| S12 | `test/scenarios/s09-s12.test.ts` | T22, D24, D29, D34 |

| Decision | Tests (Phase 8) |
|---|---|
| D22 (ESM-only, subpath exports, no top-level await, CommonJS consumption) | `test/smoke/run-smoke.mjs`; no `^await` in `src/` (checked at build) |
| D38 (WORKSPACE_AGENT_GUIDE, describe) | `public-api.test.ts` (length, every method and error code both ways, allowlist imported, no DoltLite SQL); `save-status.test.ts` (describe) |
| D40 (no tools module; exports `.` and `./hints` only) | `public-api.test.ts` exact export list |

| Decision | Tests (Phase 9) |
|---|---|
| D16 (on-demand hints, same-process notifications, watch for other processes, advisory only) | `hints.test.ts` (overlap, source-moved, notifications, watch, never blocks) |
| D17 (prefix, compared with substr not LIKE) | `hints.test.ts` prefix with `_` |
| D19 / D24 (uncommitted rows through a read-only connection, no commit hooks) | `hints.test.ts` includeUncommitted, watch |
| D41 (source-moved may name tables the app does not use) | `hints.test.ts` [D41] (trigger-written table) |
| D31 (hints are JSON-serializable, large integers as decimal strings) | `hints.test.ts` |

Every behavior-defining decision D1 to D41 appears above or in an earlier table, except the ones that only describe removed or superseded material (D21, D36, D37).

## Examples

`test/examples/examples.test.ts` builds the package and runs every script in `examples/` (JavaScript) and `examples/ts/` (TypeScript: quick tour, conflict, crash recovery, agent), type-checks the TypeScript ones strictly, and checks the key output of both variants on Node 24 and Node 22.12.0. It also checks that every example has expectations, so a new script cannot be added untested.

## createDatabase (DEVIATIONS 33)

`test/integration/create-database.test.ts` (14 tests): schema committed and visible in a sandbox, no-schema database attachable and not dirty, commit message and committer, no leftover files, odd paths, standalone use, FILE_EXISTS and every refusal, a failing schema leaving nothing behind, two creators racing, and the never-committed hand-made file looking dirty. `examples/ts/05-create-database.ts` and its `.mjs` twin run in `test/examples`.

## Mapper (DEVIATIONS 34)

`test/unit/mapper-read.test.ts` (compose: classes, `Map`/`Set`/array/custom containers, identity map, lookups, links, cycles, orphans, declarative fields, converters round trip, `defineMapping` validation), `mapper-write.test.ts` (diff: only changed columns, several tables per object, new keys and foreign keys, cascades, moves, hidden rows never deleted, `known`, imports with `existing` and `scope`, link rows, errors) and `mapper-merge-order-sql.test.ts` (merge conflicts, table ordering, `toSql` quoting and binding, serialization, and the independence test). `test/smoke/run-smoke.mjs` imports `doltlite-workspace/mapper` from the packed package in a CommonJS and an ESM consumer. `test/examples/realistic.test.ts` runs `examples/realistic` end to end: integrity checks, hidden data untouched (raw reads), idempotent second start, failing statement, peer conflict, conflicting import, hostile price list, and runs of the built example with plain `node`.

## GUIDE.md

`test/examples/guide.test.ts` checks that `GUIDE.md` is in the package files, names every Workspace method, library export, library error code, mapper export and mapper error code, and has no broken in-page link; and it runs the flows the guide teaches (first program, `inWorkspace`, review before merge, retry helper, a hand-written unit of work, the first mapping, a change set built from events, the application skeleton, independent verification). `test/smoke/run-smoke.mjs` requires `GUIDE.md` in the packed tarball.

## Review additions (DEVIATIONS 35)

`test/integration/additions.test.ts`: `partial` true only when some instances committed and others failed (and a re-run finishes), false for blocked merges; `validate` sees merged-but-uncommitted data, refuses with `problems` and rolls back every file, rethrows a validator's own error, catches a broken cross-database reference with no row conflict, and its view refuses writes, version control, several statements and unknown ids; `agentView` works in the sandbox, has no merge/teardown/attach/instance methods, is frozen and hides file paths; `listSandboxes`/`deleteSandboxes`/`compactDatabase` on leftovers, a user branch that is never touched, forced deletion, and gc refused while a connection is open. `test/examples/guide.test.ts` runs the guide's new recipes (partial-safe helper, validate, conflict row columns, reuse after merge, parallel calls, crash-safe job, housekeeping, agent view). `test/examples/realistic.test.ts` adds a peer that deletes a referenced customer: the example's `validate` hook refuses the merge and no database moves.
