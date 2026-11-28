# Progress

## Current phase
Phase 3: Query, execute, saveWork, listInstances, status, describe. Status: in progress (Phase 2 done).

## Phase checklist
- [x] Phase 0: Setup, driver discovery and probes (commit: see `git log`, "phase 0: ...")
- [x] Phase 1: Foundations (212 tests; coverage stmts 99.8, branches 96.7, funcs 100, lines 100)
- [x] Phase 2: Branch model (241 tests; coverage stmts 96.8, branches 91.5, funcs 98.5, lines 97.8)
- [ ] Phase 3: Query, execute, saveWork, status
- [ ] Phase 4: Diff and log
- [ ] Phase 5: Merge engine
- [ ] Phase 6: Sync
- [ ] Phase 7: Scenarios
- [ ] Phase 8: Packaging and docs
- [ ] Phase 9: Hints

## Handoff notes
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
