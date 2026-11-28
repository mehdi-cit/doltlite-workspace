# Progress

## Current phase
Phase 0: Setup, driver discovery and probes. Status: **stopped at GATE P02** (see `STOP_REPORT.md`). Waiting for the user's decision.

## Phase checklist
- [ ] Phase 0: Setup, driver discovery and probes (scaffold, driver docs and four gate probes done; P05 to P23 not written)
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
- Gate results: P01, P03, P04 pass on Node and Bun. P02 fails: driver 0.51.15 has no `setAuthorizer`.
- After the user decides how to handle the guard: write P05 to P23, `peer-process.mjs`, `createStockSqliteDb`, `TRACEABILITY.md`, then give the Phase 0 checkpoint report.
- Driver naming differences to hide in the adapter: `inTransaction`, error `errcode`.
