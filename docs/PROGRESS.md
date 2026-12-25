# Progress

## Current phase
ALL PHASES DONE, plus the post-phase work below. Bun: resolved by owner decision, the library is Node only (commit 2a5e9bd; docs/BUN_CRASH.md is history). For a new session, start from `HANDOVER.md` at the repository root.

## After Phase 9 (state on 2026-11-29, commit 48a1212)
- Added after the phases: runnable examples (`examples/*.mjs`, `examples/ts`), `createDatabase`, the row/object mapper (`src/mapper`, `doltlite-workspace/mapper`), `examples/realistic`, `GUIDE.md` (self-contained guide, shipped and tested), `agentView`, `mergeBack` `validate` hook, sandbox housekeeping (`src/maintenance.ts`), `examples/sophisticated` (built from GUIDE.md alone; `GUIDE-GAPS.md`).
- Hardening: `docs/TESTING-PLAN.md` executed, 40 issues recorded in `docs/ISSUES-FOUND.md`, all resolved (33 fixed, 1 partly, 6 documented). Spec-level changes: DEVIATIONS 37. Probes: `test/adversarial/` (101 tests, `npm run test:adversarial`, excluded from `npm test`).
- Final numbers: `npm run check` 620/620, coverage stmts 95.04, branches 87.77, funcs 98.22, lines 97.4; adversarial 101/101; `typecheck:examples` clean; smoke 4/4 on Node 22.12.
- Not done (production readiness): independent review, Linux/macOS runs, CI, Snyk scan, soak and performance tests, plan items A5 and A7, raising branch coverage back above 90.

The phase notes below are history from the original build.

## Phase checklist
- [x] Phase 0: Setup, driver discovery and probes (commit: see `git log`, "phase 0: ...")
- [x] Phase 1: Foundations (212 tests; coverage stmts 99.8, branches 96.7, funcs 100, lines 100)
- [x] Phase 2: Branch model (241 tests; coverage stmts 96.8, branches 91.5, funcs 98.5, lines 97.8)
- [x] Phase 3: Query, execute, saveWork, status (286 tests; coverage stmts 97.3, branches 92.8, funcs 98.5, lines 98.4)
- [x] Phase 4: Diff and log (303 tests; coverage stmts 97.0, branches 92.3, funcs 98.3, lines 98.1)
- [x] Phase 5: Merge engine (366 tests; coverage stmts 97.1, branches 90.9, funcs 99.0, lines 98.4)
- [x] Phase 6: Sync (384 tests on Node; coverage stmts 97.0, branches 91.0, funcs 99.0, lines 98.4). Bun: see docs/BUN_CRASH.md
- [x] Phase 7: Scenarios (400 tests on Node; S01 to S12 pass three runs in a row on Node and, per file, on Bun)
- [x] Phase 8: Packaging and docs (413 tests; coverage stmts 97.0, branches 91.0, funcs 99.0, lines 98.4; smoke 4/4)
- [x] Phase 9: Hints (434 tests on Node; coverage stmts 96.5, branches 89.9, funcs 99.2, lines 98.5)

## Handoff notes
- Phase 9 built: `src/hints/{index,overlap,poll}.ts`, `test/integration/hints.test.ts` (20 tests, stable over 5 runs), smoke test imports `doltlite-workspace/hints` in both consumers.
- Final state: Node: typecheck, 434 tests, coverage thresholds, smoke all pass. Bun: every test passes when its process does not crash, but `@dolthub/doltlite` crashes Bun at random (1 of 5 full runs clean): docs/BUN_CRASH.md.
- Phase 8 built: `src/index.ts` (exact surface), `src/agent-guide.ts` (135 lines), `LIBRARY_ERROR_CODES` in `errors.ts`, `README.md`, `test/smoke/run-smoke.mjs`, `test/unit/public-api.test.ts`. `package.json` exports have a `default` condition (DEVIATIONS 26). The `./hints` export points at `dist/hints/index.js`, which Phase 9 must create; the smoke test does not check it yet (add an `import "doltlite-workspace/hints"` check in Phase 9).
- Phase 9 to do: `src/hints/{index,poll,overlap}.ts` per spec section 8 and README's Hints section; tests for T15, T21 (read-only connection on `<file>@<other>`), in-process notifications (`notify` in registry already called on saved/merged/attached/detached), `watch({intervalMs})` with a peer process, prefix compared with `substr`, JSON-serializable hints, D41 noise. Hints must never block anything.
- Phase 7 built: `test/support/world.ts` (the three fixture databases, `attachWorld`, `ignoredSnapshot`, `worldState`, peer helpers), `test/support/app-queries.ts`, `test/scenarios/s01-s02, s03-s05, s06-s08, s09-s12`. Event-loop timing assertions are deliberately loose (a blocked loop would show a gap of the whole timeout).
- Phase 8 still to do: `src/index.ts` (exact public surface of spec 5 plus WorkspaceOperationError, LibraryError, the error-code union), `src/agent-guide.ts` (`WORKSPACE_AGENT_GUIDE`, imports `WORKSPACE_ALLOWED_DOLT_FUNCTIONS`, ~120-200 lines, no DoltLite SQL), unit tests (export names; guide mentions every method and error code and vice versa), `README.md` covering spec section 11, `npm run build`, `test/smoke/run-smoke.mjs` (npm pack, install into CommonJS and ESM consumer projects, attach a fixture and call status()).
- `WORKSPACE_ALLOWED_DOLT_FUNCTIONS` is exported from `src/internal/guard.ts`. `toJsonValue` is in `src/internal/json.ts`. `DoltLiteInstance` options/`Committer` types are in `src/instance.ts`.
- **OPEN ISSUE (needs the owner):** `@dolthub/doltlite` 0.51.15 crashes Bun (segfault in `doltlite.node`) at random after many connection open/close cycles; reproduced with the raw driver, not with Node. `npm run test:bun` is `node test/run-bun.mjs` (one Bun process per file), which lowers but does not remove the odds. Details and repro: `docs/BUN_CRASH.md`, `docs/repro/bun-open-close-crash.cjs`. The Phase 7 DoD "scenarios pass three runs in a row on Bun" cannot be guaranteed while this exists. (Later: Bun is not supported; `test:bun` and `test/run-bun.mjs` were removed.)
- Phase 6 built: `ops/sync.ts`, `Workspace.syncFromSource/previewSync`. The engine's `fastForwardedAbort` now uses the real operation name.
- Phase 5 built: `ops/merge-engine.ts` (`runMerge`, direction `back`|`sync` already implemented and unit-tested with the fake driver), `ops/merge-back.ts` (`mergeBack`, `previewMerge`, `previewSettings`, `DEFAULT_ROW_LIMIT`), `ops/resolve.ts`, `internal/test-hooks.ts` (`TEST_HOOK`, hook points afterPrepare/beforeCommit/afterCommit). Workspace has `mergeBack`, `previewMerge`.
- Phase 6 only has to add `ops/sync.ts` (thin: `runMerge` with `direction: "sync"`, operations `syncFromSource`/`previewSync`) plus the two Workspace methods and integration tests (roles reversed, force keeps sandbox, dirty source allowed, UNSAVED_WORK, skip when synced, only the sandbox changes, nonlocal refused, rerun after injected failure).
- Engine facts: a conflict-raising merge is expected; the "error without conflicts" test uses the report BEFORE resolutions; WorkspaceOperationError/LibraryError from inside prepare pass through; sync holds the sandbox queue (`holdQueue`); `fastForwardedAbort` always names operation "mergeBack" (fix for sync operations in Phase 6 if it is ever reachable).
- Phase 4 built: `ops/diff.ts` (`diff`, `log`), `Workspace.diff/log`. Uncommitted entries carry `uncommitted: true` (additive field, DEVIATIONS 19).
- Phase 5 plan (not started): `ops/merge-engine.ts` (lock all files sorted -> pre-checks -> prepare per instance on a merge connection `file@source` -> decision -> commit phase), `ops/merge-back.ts`, `ops/resolve.ts`, test-only failure hook. Reuse `readConflictReport`/`isClean` (ops/report.ts), `Conn.beginImmediate/commit/rollback`, `lockFiles`, `deleteSandboxes` style per-instance connection opening. Facts: conflict merge raises `Merge has N conflict(s)` with the tx open (P05); HEAD unchanged after `--no-ff --no-commit` (P01); after `dolt_commit` in a tx no lock is held but still COMMIT (DEVIATIONS 6); `dolt_conflicts_<t>` columns and suffix collisions (P21); dolt_merge refuses a dirty working set touching the same table (P06).
- Phase 3 built: `ops/query.ts` (runQuery/runExecute), `ops/save.ts`, `ops/readonly.ts` (`readOnlyJob`, `readStatusRows`, `instanceStatus`, `listInstances`, `allStatus`; Phase 4 adds diff and log here or in a new file), `ops/report.ts` (`readConflictReport`, `isClean`: reused by the Phase 5 engine), `ops/vc.ts` (DoltLiteInstance methods). Workspace now has queryInstance, executeInstance, describe, listInstances, status, saveWork.
- Conventions: caller SQL only via `conn.prepareCaller` (guarded); library SQL via `conn.all/get/scalar/run/exec` inside `conn.enqueue`; writers take `mutexFor(inst.filePath)` first; reads run through `readOnlyJob` (query_only on, reset in finally); single-instance errors go through `annotateError`/`LibraryError.instanceId`.
- Findings to remember: errcode carries extended codes (1555 constraint, 517 busy-snapshot); a peer-deleted branch shows as errcode 5 (not retryable, DEVIATIONS 18); `PRAGMA query_only` read inside `queryInstance` reports 1.
- Phase 2 built: `instance.ts` (DoltLiteInstance with `state`, lazy standalone `connection()`, `close()`), `ops/attach.ts`, `ops/teardown.ts` (`unmergedKinds`, `assertNothingUnmerged`, `deleteSandboxes`), `workspace.ts` (attachInstance, detachInstance, getInstance, destroy, `allInstances()` internal). Owned instances hold `state.owner = {sandboxBranch, sourceBranch, conn}`. Attach uses a bare admin connection (default branch) for checks and `-D` cleanup of what it created; teardown deletes from a connection on the source branch.
- Phase 3 still has to add to DoltLiteInstance: query, execute, branch, checkout, currentBranch, add, commit, merge (throws when owned), status. Standalone code in instance.ts is not covered yet.
- `Workspace.getInstance(id).state.owner` is how tests reach internals (`state` is `@internal`, stripped from d.ts).
- Phase 1 built: `errors, types, adapter/*, internal/{registry,mutex,queue,busy,sql,guard,json,naming,paths,connection}`. `Conn` API: `open`, `enqueue`, `all/get/scalar/run/exec`, `beginImmediate`, `commit`, `rollback`, `prepareCaller` (guard), `rawStatement`, `restoreSettings`, `close`. Internal helpers are async (busy retry) and meant to run inside `enqueue`. `src/index.ts` does not exist yet (Phase 8).
- Serena may now be used for navigation (PROMPT 0).
- Gates: P01, P03, P04 pass. P02 (`setAuthorizer`) failed; the user chose option 2, and the guard is now designed on `EXPLAIN` bytecode inspection: `docs/GUARD_DESIGN.md`. Phase 1's `guard.ts` implements that design, not an authorizer.
- Adapter differences to hide: `inTransaction` -> `isTransaction`; errors use `errcode` (5, 517); no `setAuthorizer`, so `adapter/types.ts` drops `AuthorizerCallback` and `setAuthorizer` (DEVIATIONS 1).
- Probes: 38 tests, Node and Bun. Observations in `docs/probe-observations/`.
- Test helpers: `test/support/{t,tmp,wait,driver,fixtures,fixtures-stock,inspect,kit,observe,peer,peer-process.mjs}`. `fake-driver.ts` and `app-queries.ts` are built in Phases 1 and 7.
- Windows facts for later phases: P09 and P13 (branch-in-use detection absent), P14 (driver creates missing files).
- Open deviations: see `docs/DEVIATIONS.md` (12 entries; only #1 changes the design).
