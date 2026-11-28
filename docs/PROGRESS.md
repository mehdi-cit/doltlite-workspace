# Progress

## Current phase
Phase 0: Setup, driver discovery and probes. Status: **done, waiting for the user's go-ahead for Phase 1** (the checkpoint report is given).

## Phase checklist
- [x] Phase 0: Setup, driver discovery and probes (commit: see `git log`, "phase 0: ...")
- [ ] Phase 1: Foundations
- [ ] Phase 2: Branch model
- [ ] Phase 3: Query, execute, saveWork, status
- [ ] Phase 4: Diff and log
- [ ] Phase 5: Merge engine
- [ ] Phase 6: Sync
- [ ] Phase 7: Scenarios
- [ ] Phase 8: Packaging and docs
- [ ] Phase 9: Hints

## Handoff notes
- Gates: P01, P03, P04 pass. P02 (`setAuthorizer`) failed; the user chose option 2, and the guard is now designed on `EXPLAIN` bytecode inspection: `docs/GUARD_DESIGN.md`. Phase 1's `guard.ts` implements that design, not an authorizer.
- Adapter differences to hide: `inTransaction` -> `isTransaction`; errors use `errcode` (5, 517); no `setAuthorizer`, so `adapter/types.ts` drops `AuthorizerCallback` and `setAuthorizer` (DEVIATIONS 1).
- Probes: 38 tests, Node and Bun. Observations in `docs/probe-observations/`.
- Test helpers: `test/support/{t,tmp,wait,driver,fixtures,fixtures-stock,inspect,kit,observe,peer,peer-process.mjs}`. `fake-driver.ts` and `app-queries.ts` are built in Phases 1 and 7.
- Windows facts for later phases: P09 and P13 (branch-in-use detection absent), P14 (driver creates missing files).
- Open deviations: see `docs/DEVIATIONS.md` (12 entries; only #1 changes the design).
