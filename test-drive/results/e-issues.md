# Section E: issues (tester T2)

Each reproduction is a complete script in `test-drive/`; all of them failed the same way on every run tried.

### E-1: ws.diff kills the process for uncommitted changes of a table named `stat` or `summary`
- Scenario: E2   Severity: high (crash)
- Expected: rows, or a documented error (rule I5: never a crash).
- Actual: `ws.diff({ includeRows: true, includeUncommitted: true })` returns, then the process segfaults on a later call, close or exit (exit 139 or 127). Also through `agentView()`, so an agent that creates a table `stat` can end the host process. Case does not matter (`STAT`, `Summary`).
- Reproduce: `node test-drive/e-repro-1.mjs`; 20 of 20 runs for each of the two names (same script shape).
- Likely cause: src/ops/diff.ts workingSource(): `"dolt_diff_" + table` names the driver's table functions `dolt_diff_stat` / `dolt_diff_summary`. compare.ts has a SHADOWED guard; diff.ts has none.

### E-2: resolveConflicts silently corrupts big integers (TEXT instead of integer, duplicated row, lost delete)
- Scenario: E1 (Path B)   Severity: critical
- Expected: the chosen side's row, byte for byte.
- Actual: in a column or key without INTEGER affinity, a value outside the safe range is written back as TEXT; with such a key the merged table holds two rows; with "sandbox" on a delete, the row stays. No error.
- Reproduce: `node test-drive/e-repro-2.mjs`; 3 of 3 cases, every run.
- Likely cause: src/conflicts.ts resolveConflicts writes the JSON-encoded values of the RowConflict (big integer = decimal string) straight back as SQL parameters.

### E-3: resolveConflicts cannot resolve a row holding a BLOB or a big integer
- Scenario: E1 (Path B)   Severity: high
- Expected: resolved, as `mergeBack({ resolutions })` does. Failures are documented errors (I5).
- Actual: BLOB: `INVALID_ARGUMENT ... params[1] is a Object`. Big integer in an INTEGER column: a bare `TypeError: Do not know how to serialize a BigInt`. It also happens when only an unchanged column of the conflicting row holds such a value.
- Reproduce: `node test-drive/e-repro-3.mjs`; every run.
- Likely cause: same as E-2; sameValue() also calls JSON.stringify on a native bigint from queryInstance.

### E-4: a resolveConflicts that fails in its write step leaves the sandbox with main's version, saved
- Scenario: E1 (Path B)   Severity: high
- Expected: GUIDE / source comment: decisions are checked first, "before step 1 nothing is changed"; a failure should not drop the user's side without a trace in status().
- Actual: after E-3 (or a transient UNIQUE clash, e.g. my version swaps two unique values between two conflicting rows), the sandbox already holds main's rows, committed and clean. A following `mergeBack()` succeeds without the user's edits. (The old values remain only in the sandbox's history.)
- Reproduce: `node test-drive/e-repro-3.mjs` (second and third output lines); every run.
- Likely cause: src/conflicts.ts: syncFromSource with "source" is committed before the writes are tried. The row-by-row UNIQUE order problem also makes a valid resolution fail ("UNIQUE constraint failed").

### E-5: ws.diff returns another table's rows for a table named `stat` or `summary`
- Scenario: E2   Severity: medium (wrong answer)
- Expected: the table's rows, or `rowsUnavailable` as compareRevisions reports it.
- Actual: `rows` holds the output of `dolt_diff_stat` / `dolt_diff_summary` (rows describing other tables), sometimes `[]`.
- Reproduce: `node test-drive/e-repro-4.mjs` (first output).
- Likely cause: as E-1, committedSource().rowsFrom.

### E-6: ws.diff rows leave out columns that the current schema no longer has
- Scenario: E2   Severity: medium
- Expected: GUIDE 4: "each row has from_<col> and to_<col> per column".
- Actual: rows take their columns from the sandbox's present (uncommitted included) schema, for a dropped table from the default branch. A dropped column is not shown, so a row is "modified" with identical from and to; an uncommitted DROP COLUMN hides a committed change of its value. For a dropped table on a source other than main the rows can lack columns, even the primary key (from_k and to_k null). A review step (GUIDE 7.2) does not show the data about to be lost.
- Reproduce: `node test-drive/e-repro-4.mjs` (second and third output). Dropped-table form: create main `t(id, a)`, branch dev adds column `extra` with a value, workspace on dev drops `t`: the diff row has no `from_extra`.
- Likely cause: dolt_diff_<table> resolves columns on the connection's schema; compare.ts works around it with openAt(commit), diff.ts does not.

### E-7: compareRevisions throws a plain Error for a renamed table `summary` (or `stat`)
- Scenario: E2   Severity: medium
- Expected: counts, or `rowsUnavailable`; documented errors only (I5).
- Actual: `Error: The rows of table "m" could not be matched between the two sides.` with includeRows (25 comparisons in 800 cases).
- Reproduce: `node test-drive/e-repro-5.mjs` (line E-7).
- Likely cause: src/compare.ts: SHADOWED is tested on the new name only, not on previousName.

### E-8: differently named columns are compared by position, so changed rows are not reported
- Scenario: E2   Severity: medium (wrong answer; driver behaviour passed through)
- Expected: "added ... the columns of both sides are there": p has price=100, q has stock=100 instead, so the row differs.
- Actual: rowsModified 0, rows [] (schemaChanged is true, identical false). Also in ws.diff. mergeBack itself merged such columns correctly by name.
- Reproduce: `node test-drive/e-repro-5.mjs` (line E-8).
- Likely cause: DoltLite's row diff; compare.ts trusts it.

### E-9: rows are counted and listed as modified although no value differs, after a column was dropped
- Scenario: E2   Severity: low
- Actual: dropping a column that is NULL in a row, before a non-null column, marks the row "modified" (from equals to).
- Reproduce: `node test-drive/e-repro-5.mjs` (line E-9).
- Likely cause: DoltLite compares stored records.

### E-10: ws.diff lists the internal table `dolt_schemas`
- Scenario: E2   Severity: low
- Expected: as compareRevisions, which reports views and triggers under `schema` and hides that table.
- Reproduce: `node test-drive/e-repro-5.mjs` (line E-10).
- Likely cause: src/ops/diff.ts has no SCHEMAS_TABLE filter.

## Remarks
- A refused sync/merge for a deleted source branch is a `WorkspaceOperationError` with the driver's text ("invalid dolt_log revision: ws-..staging" for syncFromSource): unclear for a user.

## Tried without finding anything
- E1/E4: 2,100 sequences of 30 operations plus 600 with few keys; three-way merge, conflicts, plans, force, resolveConflicts (small values), UNIQUE clashes, branches, discard, resume, one and two files, status() after every step.
- E3: 2,500 concurrent groups in one process.
