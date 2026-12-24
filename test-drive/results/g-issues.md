# Section G: issues (tester T2)

### G-1: after syncFromSource a workspace without any change of its own cannot be destroyed
- Scenario: G4 (found by its script)   Severity: low
- Expected: `destroy()` "refuses with UNMERGED_WORK if work would be lost". Nothing would be lost here.
- Actual: the sync adds a merge commit to the sandbox, `unmergedCommits` is 1, `destroy()` throws `UNMERGED_WORK`; only `discard: true` (or a needless mergeBack) ends it. The guide mentions that unmergedCommits may rise, not that destroy then refuses. An application that discards on this error learns to discard real work too.
- Reproduce: `node test-drive/g-repro-1.mjs`; every run.
- Likely cause: syncFromSource always merges with --no-ff (src/ops/merge-engine.ts); the check counts commits, not differences.

### G-2: across processes, write locks are taken in attach order, so opposite orders block each other until the busy timeout
- Scenario: G4   Severity: medium
- Expected: README 3 "`mergeBack` locks every file (in sorted path order)"; G4: no deadlock.
- Actual: the in-process mutexes are sorted, the database write locks (BEGIN IMMEDIATE) follow the order of attachInstance. Two processes attaching {1,2} and {2,1} each hold one file and wait for the other until busyTimeoutMs (5 s), then fail as retryable. Nothing is lost.
- Reproduce: `node test-drive/g-repro-2.mjs`; same order: 0 busy failures, 15 merges in 1.1 s; opposite order: 5 and 6 failures, 32 s. Every run tried.
- Likely cause: src/ops/merge-engine.ts prepareDecideCommit loops over the instances in attach order; sort the slots by canonical path.

## Remarks
- Two orders that reduce the same stock by the same amount merge cleanly (documented: the same value is not a conflict), so one decrement is lost unless a validate rule recomputes the stock. In G1 the cross-file rule refused these (more than 100 refusals per run); without such a rule the loss is silent. Worth a pitfall entry in the guide.
- A held read transaction does not block mergeBack.
