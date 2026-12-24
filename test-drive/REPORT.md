# Test drive report

Version tested: commit `4b9960a` (testers), then the fixes on top of it (coordinator). Windows 11, 8 cores, Node 24.22.3, `@dolthub/doltlite` 0.51.15. Date: 2026-12-24.

## Verdict

**Ready for production use, with one reservation: the application must handle a rare crash of the DoltLite driver.**

- No critical issue is open. All known cases of wrong or lost data without an error are fixed.
- One high issue is open: C-1, the driver crash. The library cannot prevent it. In the tests no crash or kill lost data. An application that has to stay up runs its database work through `doltlite-workspace/isolated`.
- By the rule in `PLAN.md` ("no critical or high issue open") this is therefore not an unconditional pass. Whoever puts it into production has to accept C-1.

## What was done

- 61 scenarios in 11 sections (`SCENARIOS.md`), run by seven testers (`PLAN.md`). Original results: `results/before/*.json`. Results after the fixes: `results/*.json` (only the scenarios that had failed were run again, plus C7 and C8).
- Every critical, high and medium issue was reproduced by the coordinator, except C-2 (tester's measurements only). Verdicts: `results/verified.md`. One report (i-4) was wrong and is not counted.
- Each fix has a test in `test/integration/test-drive.test.ts` or in the existing suites, except where the table says otherwise.

## Issues and their state

### Critical: wrong or lost data without an error

| Issue | State |
|---|---|
| B-1, A-1: `resolveConflicts` applied old decisions over newer commits on `main` | Fixed. It refuses (`conflictsChanged`) when the conflicts differ from the ones that were read. |
| B-2: a conflict that appeared after reading was settled without a decision | Fixed, same check. The loop printed in GUIDE 7.9 had the flaw too and is corrected. |
| B-3: a resolution could commit duplicates into a UNIQUE column | Fixed. Constraints are verified again after every resolution, also with `force`. |
| B-4: a refused resolution lost the sandbox's own edit | Fixed. The resolution is one transaction: all or nothing. |
| B-5: rows with binary data or integers above 2^53 failed half-way | Fixed. |
| B-6, E-2, E-3, E-4: such values became text, a row was duplicated, a chosen delete was ignored | Fixed. |

### High

| Issue | State |
|---|---|
| k-4, E-1: the process crashed after reading rows of a table named `stat` or `summary`; an agent could trigger it, also with plain SQL | Fixed by not reading them: the result says `rowsUnavailable`, and the SQL is refused in a workspace. The defect itself is in the driver. |
| h-1: an agent could create a trigger that broke `main` after the merge | Fixed. Refused at creation. |
| h-2: a misspelled `validate` was ignored and the check skipped | Fixed. Unknown option names are refused everywhere. |
| i-1, i-2: a server stalled for up to 18 s while requests wrote | Fixed. Waiting work gives the event loop a turn at least every 10 ms between statements. One statement or commit still blocks, as the README says. |
| C-1: rare native crash in a long sequential loop | **Open, a DoltLite bug the library cannot avoid.** Replaying the same driver calls without the library crashes too. About one crash in several thousand request cycles per process; files stay healthy. 0.51.20 has it as well. Cause, evidence and a text for the DoltLite team: `DRIVER-CRASH.md`. It cannot be caught inside the process. `doltlite-workspace/isolated` (`JobProcess`) runs the database work in a child process, reports the crash as `PROCESS_CRASHED` and can repeat the job: README "When the driver crashes", GUIDE 7.11. |

### Medium

| Issue | State |
|---|---|
| k-1, h-5, h-4: misspelled keys and options ignored; `tables: "x"` returned nothing | Fixed (refused). |
| k-5, E-5, E-6, E-7: wrong or missing values in `ws.diff` and `compareRevisions` for special table names and dropped columns | Fixed. |
| k-6: a changed primary key was not reported as a schema conflict | Fixed. |
| B-7: columns named like `constructor` skipped the required choice | Fixed. |
| d-1: `listDatabases` showed the temporary file of a compaction | Fixed. |
| G-2: processes locked several files in different orders and blocked each other | Fixed. Always in path order. |
| h-9: a path with a NUL character created a file under another name | Fixed (refused). |
| ci-1: on Linux, `listDatabases` left lock files | Changed; only CI on Linux can confirm it. |
| E-8: `compareRevisions` shows no changed rows when a column is replaced by another with equal values | **Open, documented.** The driver compares by position. The schema change is reported. |
| C-2: with many live sandboxes, every request makes the file grow by the size of the whole branch list | **Open, documented.** `compactDatabase` recovers the space. |
| C-3: conflict rows of tables with 665 or more columns, and diff rows from 997, are refused by the driver | **Open, documented.** Merging with a whole-row plan works. |

| C8 (found by the coordinator): `resolveConflicts` with a separate choice for each of 10,000 rows took 182 s and added 3.7 GB to the file | Fixed: 0.27 s and 2 MB. |

### Low and remarks

- Fixed: d-2 (for merge calls that fail in a pre-check the instance is named), d-3 and i-3 (`compactDatabase` removes leftover records), h-3, h-7, h-8, h-6 (clearer message), i-5 to i-7 (samples).
- Fixed, found by the coordinator: a `Symbol` as instance id gave a bare TypeError; `hints.watch` accepted an interval too long for a timer.
- Open: E-9, E-10, G-1 = k-2, d-4, d-5, k-7, k-8, f-2; f-1 (the driver opens a database cut in half as an older state: never copy a file in use); k-3 (DoltLite keeps one AUTOINCREMENT counter per file, so numbers skip).

## What held without a problem

- 2,700 random sequences of edits, saves, syncs, merges and conflicts equal to an independent model; 206,057 status checks; 2,500 groups of overlapping calls.
- 390 hard kills at random moments: nothing lost, nothing applied twice.
- 188 forbidden statements refused; no injection through 29 hostile names.
- 1,000 slow, endless or failing `validate` rules: files left unlocked and unchanged.
- Readers in another process are not disturbed by merges and keep their snapshot (C7).

## Runs after the fixes

| Result | Scenarios |
|---|---|
| Pass | A2, B1, B3, B4, B6, C7, C8, D4, D6, G4, H1, H2, H5, I2b, I3, K3, K4 |
| Differs only by an open remark listed above | E2 (E-8, E-9, E-10), F4 (f-1), K2 (k-3) |
| Differs for another reason | I5: a build from before the source tags leaves a tag behind when it ends a sandbox (i-3); `compactDatabase` removes it. I6: the check expects text that the harness itself had cut off (i-4, not a defect) |

- C8: 10,000 and 30,000 conflicts, with one choice for all rows and with a choice for each row.
- I3 first failed while other heavy tests ran on the same machine (2 of 6,699 health checks took over 5 s). Alone it passed: 2,000 requests, slowest health check 0.3 s.
- Scripts were corrected where they were wrong or expected the old behaviour: `a-worker` (used the flawed loop of the old guide), `b` B3, `k` K3, `h-h2-scenario`, `h-h5-scenario` (its own insert was counted as a change made by the library) and `e-cmp` (tested a value it had just overwritten; now also checks that committed columns are present).
- The other scenarios passed before the fixes and were not run again; the test suite covers the changed code.

## What this does not prove

- One machine, Windows, one driver version, hours and not months of use. Linux is covered by the test suite in CI, not by these scenarios; macOS has had no CI machine so far.
- No database file really written by an older released version was available; an older build was used instead (I5).
- Power loss was not simulated, only killed processes.
- Many writers on one file queue up: 24 processes gave a longest call of 17.7 s and 63 busy errors that succeeded on retry. Up to 12 were fine.
