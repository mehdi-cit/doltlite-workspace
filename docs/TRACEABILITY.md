# Traceability

Updated in each phase. Status after Phase 1: probes plus foundation unit and integration tests.

## Spec tests (1 to 37) -> tests

| Spec test | Probe (Phase 0) | Library test (phase) |
|---|---|---|
| 1 | `p01-p04-gates.test.ts` [P01] | Phase 5 |
| 2 | [P04] | Phase 5 |
| 3, 5 | `p05-p12.test.ts` [P06] | Phase 5 |
| 4, 34 | `p13-p23.test.ts` [P21] | Phase 5 |
| 6 | [P07] | Phase 5 |
| 7 | [P08] | Phase 2 |
| 8 | [P09] | Phase 2 |
| 9 | | Phase 2 |
| 10 | | Phase 5 |
| 11 | [P10] | `integration/connection.test.ts` [T11] (Phase 1), Phase 3 |
| 12 | [P12] | `integration/connection.test.ts` [T12] (Phase 1), Phase 5, 7 |
| 13, 14 | | Phase 3, 5, 7 |
| 15, 21 | [P13] | Phase 9 |
| 16 | [P23] | Phase 2 |
| 17 | | Phase 8 |
| 18, 27 | [P19] | Phase 3 |
| 19 | [P03] | Phase 5 |
| 20 | [P12] | Phase 5 |
| 22 | [P14] | Phase 2 |
| 23 | [P15] | `integration/connection.test.ts` [T23] (Phase 1), Phase 2 |
| 24, 33 | [P16] | Phase 3 |
| 25 | [P17] | Phase 2 |
| 26 | [P18] | Phase 9 (optional) |
| 28 | `p02-guard-feasibility.test.ts` [P02] to [P02f] (redefined, DEVIATIONS 1) | `guard.test.ts`, `integration/connection.test.ts` [T28] (Phase 1); Phase 3, S07 |
| 29 | [P05] | Phase 5 |
| 30 | | Phase 5 |
| 31 | [P11] | Phase 4 |
| 32 | [P20] | Phase 2, 3 |
| 35 | [P22] | Phase 4, S11 |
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

Decisions with later phases: D3 to D7, D9 to D11, D13 to D16, D18, D20, D27 to D30, D35, D38, D40, D41.
