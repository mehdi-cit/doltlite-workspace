# Deviations from the specification, decision log and DoltLite docs

| # | Where | Observed | Handling |
|---|---|---|---|
| 1 | Spec 2 and 5; D26; test 28 | `@dolthub/doltlite` 0.51.15 has no `setAuthorizer` and no authorizer constants. | **Blocking.** Phase 0 stopped. See `STOP_REPORT.md`. |
| 2 | Spec 5 (`IDatabaseConnection.isTransaction`) | The driver names it `inTransaction`. | The adapter maps it. No behavior change. |
| 3 | Spec 3.4 and 7 (retry detection by "the driver's error code") | Errors carry `errcode` (number) and `errstr`; `code` is always `ERR_SQLITE_ERROR`. Busy is `errcode 5`. | Classification uses `errcode`, then message text. |
| 4 | Driver typings (`DoltCommit.parents`) | `dolt_log` has no `parents` column; parentage is in `dolt_commit_ancestors`. | The library uses SQL only. Probes use `dolt_commit_ancestors`. |
| 5 | PROMPT 5.2 versions | `@types/node` is pinned to 24.19.4 (matches the Node 24 dev runtime) instead of the newest 26.x. `typescript` 7.0.2 and `vitest` 5.1.2 are the current stable versions. | Pinned exactly, no `^` or `~`. |
