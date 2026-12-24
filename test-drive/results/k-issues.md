# Section K issues (tester T3)

Run: `node test-drive/k.mjs` (all four scenarios of K, commit 4b9960a). Result file: `results/k.json`.
Status: K1 PASS (with control). K2, K3, K4 FAIL on the checks listed below; each failing check is a reproduced issue. Scripts `test-drive/k-repro-*.mjs` are the reductions (each under 40 lines); the K-scenario itself never crashed (K3-1 is intermittent in the reduced script).

### k-1: a misspelled key in a resolution plan is ignored; the default decides, and the sandbox's edit is silently discarded
- Scenario: K1 (found while testing the resolution path)   Severity: high (could be critical: the sandbox's intended choice is replaced without any error)
- Expected: README line 222: "a table name that does not exist is INVALID_ARGUMENT (a typo would otherwise let the default decide)". The same reasoning covers other keys: `{ default: "source", tabels: { ... } }` should be rejected with INVALID_ARGUMENT.
- Actual: no error. The merge commits; row 3 takes `source` (`peer-3`) although the plan asked for `sandbox` (`sandbox-3`). A misspelled table name, by contrast, is refused (control in the same reduction: `tables: { pairz: ... }` gives a LibraryError).
- Reproduce: `test-drive/k-repro-k1-1.mjs` (21 lines). Result of 5 of 5 runs: `{"result":{"ok":["succeeded"]},"mainAfter":[{"id":1,"v":"a"},{"id":2,"v":"peer-2"},{"id":3,"v":"peer-3"}]}`.
- Likely cause: `src/ops/resolve.ts:24-31` validates `default` and `tables` inside an instance entry but does not reject other keys.

### k-2: a sandbox that only synced cannot be destroyed without a merge; `ws.diff()` without `includeUncommitted` shows no uncommitted tables
- Scenario: K1   Severity: remark
- Expected: the guide says a sync "can add a commit ... so unmergedCommits may rise by one" (MINI-GUIDE section 10) but not that `destroy()` then refuses. The `includeUncommitted` option is in the `diff` signature (GUIDE section 4) with no description of its default.
- Actual: after `saveWork` (nothing of mine) and `syncFromSource`, `status()` reports `unmergedCommits: 1`, and `destroy()` throws `UNMERGED_WORK` although the sandbox has no work of its own. The only ways out are a `mergeBack` (which adds an empty merge commit to main, "Merge ws into main") or `discard: true`. Separately, `ws.diff({ includeRows: true })` lists no tables while the uncommitted inserts exist; it does with `includeUncommitted: true`.
- Reproduce: `test-drive/k-repro-k1-2.mjs` (20 lines). Result of 5 of 5 runs: `{"unmergedAfterSync":1,"destroyWithoutMerge":"UNMERGED_WORK"}` and `{"defaultDiffTables":[[]]}`.
- Likely cause: `src/ops/teardown.ts:44` (`assertNothingUnmerged` counts the sync's merge commit as unmerged work).

### k-3: AUTOINCREMENT counter of one sandbox is affected by another sandbox of the same file (isolation)
- Scenario: K2   Severity: high (sandboxes are not isolated in one process: the id a sandbox assigns depends on what another sandbox did)
- Expected: both sandboxes start from main's counter (0), so both inserts get id 1; the two sandboxes then conflict on id 1 (`both-added`).
- Actual: the second sandbox gets id 2 (its `sqlite_sequence` is 2), so the merge is clean. Main's counter stays 0 until a merge.
- Reproduce: `test-drive/k-repro-k2-1.mjs` (21 lines). Result of 5 of 5 runs: `{"expectedH":1,"actualH":2,"hSequence":2,"gId":1,"mainSequence":0}`. Not yet tried with the sandboxes in separate processes.
- Likely cause: unknown. The counter appears to be shared between branches of one file within one process (driver state or the library's connection handling). Owner should look at how `sqlite_sequence` is read per branch.

### k-4: a segmentation fault when `ws.diff({ includeRows: true, includeUncommitted: true })` runs on a table named `stat` (or `summary`) and the sandbox is then ended
- Scenario: K3   Severity: high (native crash of the process; a hang or crash is listed as high in PLAN)
- Expected: the diff lists the row changes of `stat` and the sandbox is destroyed; the process exits 0.
- Actual: the process dies with a native fault (exit 139, or 127 from the Git Bash wrapper) during `destroy`, after the diff returned. Only the combination of both options crashes; `includeRows` alone or `includeUncommitted` alone does not, and a table named `items` does not crash. The same sequence crashed once with `summary` in a probe (not kept as a repro). In the K3 scenario itself (3 runs) it did not crash, so the crash is intermittent in the full scenario.
- Reproduce: `test-drive/k-repro-k3-1.mjs` (16 lines; argument `stat`). Result of 7 of 7 runs for `stat` (exit 127 or 139), and 2 of 2 runs for the control table `items` (exit 0).
- Likely cause: `src/ops/diff.ts:58` (`workingSource`: `rowsFrom` queries `"dolt_diff_" + table`). For a table named `stat` that is the name of the table function `dolt_diff_stat` (also used at `src/ops/diff.ts:69`). The driver then runs a table function as a table, which is undefined behaviour in the driver.

### k-5: `ws.diff({ includeRows: true })` after `saveWork` returns the output of the table function for a table named `stat` or `summary`, silently
- Scenario: K3   Severity: medium (wrong answer, no error, no data written; it is the documented row diff)
- Expected: after `saveWork`, the committed diff lists the same row changes as before the save: for `stat` a modified row 2 (`a2` to `a2x`), a removed row 3 and an added row 4; for `summary` a modified row 1 and an added row 4.
- Actual: `rows` holds the stat record (`table_name`, `rows_unmodified`, `rows_added`, ...) for `stat`, and the summary record (`from_table_name`, `to_table_name`, `diff_type`, `data_change`, `schema_change`) for `summary`. Tables with other names return the right rows (control `items`).
- Reproduce: `test-drive/k-repro-k3-2.mjs` (17 lines; argument `stat` or `summary`). Result: stat 5 of 5 runs (keys `table_name`, `rows_unmodified`, ...), summary 5 of 5 runs (keys `from_table_name`, `to_table_name`, `data_change`, ...), items control 3 of 3 correct.
- Likely cause: `src/ops/diff.ts:49` (`committedSource.rowsFrom` builds `dolt_diff_<table>(?)`, which for `stat` and `summary` calls the table functions `dolt_diff_stat` and `dolt_diff_summary`). The uncommitted path has the same naming at `src/ops/diff.ts:58` (see k-4).
- Note on the suspicion: in K3 (every run), `compareRevisions` counts, `previewMerge({ includeRows: true })` rows, `readConflicts` and the uncommitted `ws.diff` rows were correct for `stat` and `summary`. The separate script `test-drive/k-k3-suspicion.mjs` (single-table changes) segfaulted on its first run (see k-4), so its checks did not complete and the single-table case is NOT confirmed or refuted.

### k-6: a primary-key change refusal is classified as "other" by `refusalOf`
- Scenario: K4   Severity: medium (the documented classification is wrong; a caller following the guide's `switch (refusalOf(error))` rethrows instead of showing "undo your schema change")
- Expected: GUIDE section 8: `"schema"` is "undo your schema change"; `"other"` is "not a WorkspaceOperationError". A refused merge of a changed primary key is a `WorkspaceOperationError` and a schema problem.
- Actual: `refusalOf(error)` returns `"other"`. The error has no `reports` entries, so no branch of the classifier matches (`src/conflicts.ts:126-135`).
- Reproduce: `test-drive/k-repro-k4-1.mjs` (23 lines). Result of 5 of 5 runs: `{"errorClass":"WorkspaceOperationError","refusalOf":"other","mainPk":[["id",1],["name",0],["qty",0]]}`.
- Likely cause: `src/conflicts.ts:126-135` (`refusalOf` only looks at `reports`, `problems` and `timedOut`).

### k-7: a table rebuilt with a new primary key cannot be merged, even when nobody else changed the table (remark)
- Scenario: K4   Severity: remark (documented limitation, but surprising)
- Expected: a table that only one side changed should merge. README line 225 says `force` "cannot fix ... a changed primary key", so a refusal is documented. The guide's merge table does not list a primary-key change.
- Actual: `mergeBack` refuses with "cannot merge because table 'items' has different primary keys. Nothing was committed." Main keeps its old key; the sandbox must be discarded. The scenario accepts this as "a refusal that changes nothing".
- Reproduce: `test-drive/k-repro-k4-1.mjs` (same script as k-6). Result of 5 of 5 runs: `mainPk` unchanged, refusal raised.
- Likely cause: the refusal text comes from DoltLite itself (no "different primary keys" text exists in `src/`); the library wraps it in `failureError` (`src/ops/merge-engine.ts`, compiled at `dist/ops/merge-engine.js:328`). Whether DoltLite can merge a key change is for the driver owners.

### k-8: a database whose table name starts with `dolt_` is refused by the driver (remark)
- Scenario: K3   Severity: remark
- Expected: the guide does not say whether `dolt_` table names are reserved; it says `dolt_docs`, `dolt_ignore`, `dolt_tests` are writable.
- Actual: `CREATE TABLE dolt_x` in a sandbox fails with a native `ERR_SQLITE_ERROR`: "table names beginning with dolt_ are reserved for internal use". The message is clear, but the error is not a `LibraryError`.
- Reproduce: `test-drive/k-repro-k3-3.mjs` (11 lines). Result of 5 of 5 runs: `{"refused":true,"code":"ERR_SQLITE_ERROR","library":false,...}`.
- Likely cause: the driver (DoltLite) reserves the prefix; the library passes the native error through (documented in GUIDE section 17).

### Notes that are not issues

- Harness: `raw()` in `lib.mjs` reads integers outside 2^53 as doubles. K1 uses `exact()` from `f-helpers.mjs` (same driver, `setReadBigInts(true)`) for byte-exact reads. The coordinator may want `raw()` to read bigints.
- The library returns integers inside the safe range as numbers and only outside it as bigint (GUIDE section 5). K1 checks that encoding explicitly.
- K1 `compareRevisions` rows return a big integer as a decimal string (checked in K1).
- K2 passed the NOCASE unique constraint refusal (`refusalOf` = `constraints`), the cascade, the CHECK, the STRICT error shape (`instanceId`, `retryable`), the generated column, the partial and expression index counts and the view.
- K4 passed the compatible add-column merge, the rename-column merge (when it went clean), and the table rename with a colleague's change (merged clean in this run; the refusal branch was not exercised).

Numbers: 9 scenarios in F and K together; 4 of them fail on issues (F4, K2, K3, K4). Issues: 2 high (k-3, k-4) and 1 high-or-critical (k-1), 2 medium (k-5, k-6), 5 remarks (f-1, f-2, k-2, k-7, k-8).
