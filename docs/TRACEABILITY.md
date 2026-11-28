# Traceability

Updated in each phase. Status after Phase 4: probes, foundation tests, and the `branch-model`, `query-execute`, `save-status`, `standalone-instance` and `diff-log` integration tests (all under `test/integration/`).

## Spec tests (1 to 37) -> tests

| Spec test | Probe (Phase 0) | Library test (phase) |
|---|---|---|
| 1 | `p01-p04-gates.test.ts` [P01] | Phase 5 |
| 2 | [P04] | Phase 5 |
| 3, 5 | `p05-p12.test.ts` [P06] | Phase 5 |
| 4, 34 | `p13-p23.test.ts` [P21] | Phase 5 |
| 6 | [P07] | Phase 5 |
| 7 | [P08] | `integration/connection.test.ts` [T28] guard-off `dolt_connect_branch`; `branch-model.test.ts` (sandbox connection opens on the right branch) |
| 8 | [P09] | `branch-model.test.ts` [T08] (two tests, platform-specific) |
| 9 | | `branch-model.test.ts` [T09] (cleanup after failed attach, resume, SANDBOX_MISSING, tip) |
| 10 | | Phase 5 |
| 11 | [P10] | `connection.test.ts` [T11]; `query-execute.test.ts` [T11] (several statements, triggers) |
| 12 | [P12] | `connection.test.ts` [T12]; `query-execute.test.ts` [T12] (retryable after busyTimeoutMs); Phase 5, 7 |
| 13 | | `save-status.test.ts` [T13] (saveWork idempotent, partial failure); Phase 5, 7 for the merges |
| 14 | | Phase 5, 7 |
| 15, 21 | [P13] | Phase 9 |
| 16 | [P23] | `branch-model.test.ts` [T16] |
| 17 | | Phase 8 |
| 18, 27 | [P19] | `query-execute.test.ts` [T18][T27] |
| 19 | [P03] | Phase 5 |
| 20 | [P12] | Phase 5 |
| 22 | [P14] | `branch-model.test.ts` [T22] (two tests) |
| 23 | [P15] | `integration/connection.test.ts` [T23], `branch-model.test.ts` [T23] |
| 24, 33 | [P16] | `save-status.test.ts` [T33]; `standalone-instance.test.ts` (commit return value, status columns) |
| 25 | [P17] | `branch-model.test.ts` [T25] |
| 26 | [P18] | Phase 9 (optional) |
| 28 | `p02-guard-feasibility.test.ts` [P02] to [P02f] (redefined, DEVIATIONS 1) | `guard.test.ts`, `connection.test.ts` [T28]; `query-execute.test.ts` [T28] through executeInstance, queryInstance and getInstance(id).execute; S07 in Phase 7 |
| 29 | [P05] | Phase 5 |
| 30 | | Phase 5 |
| 31 | [P11] | `diff-log.test.ts` [T31] (quotes in branch and table names); every diff and log call binds its ranges |
| 32 | [P20] | `branch-model.test.ts` [T32] (ignored content refuses destroy; nonlocal refuses attach) |
| 35 | [P22] | `query-execute.test.ts` (native values); `diff-log.test.ts` [T35] (JSON encoding in diff rows); S11 in Phase 7 |
| 36 | | Phase 7 (S10) |
| 37 | | Phase 7 (S01, S02) |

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

Decisions with later phases: D3, D14, D16, D18, D27, D30, D40, D41.
