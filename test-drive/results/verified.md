# Coordinator's verification of reported issues (input for REPORT.md)

| Issue | Tester's severity | Verified | Final severity | Note |
|---|---|---|---|---|
| ci-1 lock files created by listDatabases on Linux | - | CI, 2 of 2 jobs | medium | breaks requirement R1 |
| k-4 process crash after `diff({ includeRows, includeUncommitted })` on a table `stat`/`summary` | high | 3 of 3 (repro), 8 of 8 through agentView (`v-crash.mjs`) | **high** | worse than reported: an untrusted agent can create such a table and kill the host process |
| k-5 `diff({ includeRows })` returns statistics records as rows for `stat`/`summary` | medium | 3 of 3 | medium | the suspicion known since the plan; src/ops/diff.ts:49 |
| k-1 misspelled key in a resolution plan ignored, `default` decides | high | 3 of 3 | medium | needs a caller's typo and TypeScript catches it, but plans can come from JSON or an LLM; the docs promise the same protection for table names |
| k-6 `refusalOf` says "other" for a changed primary key | medium | 3 of 3 | medium | GUIDE section 12 says it "is refused the same way" as a schema conflict |
| k-3 AUTOINCREMENT ids differ between sandboxes | high | 3 of 3, but the bare driver does the same, also across processes (`v-auto.mjs`) | remark | DoltLite keeps one counter per file; document it |
| f-1 a database cut in half is listed as healthy | remark | 3 of 3 | remark | driver opens an older state and integrity_check says ok; warn about copying files in use |
| k-2, k-7, k-8, f-2 | remark | accepted as described, not rerun | remark | |

## Sections A and B (reported by T1, all reproduced by the coordinator 2 of 2 times, by the tester 5 of 5)

| Issue | Tester's severity | Final severity | Note |
|---|---|---|---|
| B-1 `resolveConflicts` applies old decisions over newer commits on `main` | critical | **critical** | the docs promise the opposite: "If main moved again in between, it throws". The sync in step 2 of `resolveConflicts` hides the move (src/conflicts.ts) |
| B-2 a conflict that appears after `readConflicts` is settled as "source" without a decision | critical | **critical** | same cause; the loop printed in GUIDE 7.9 has it too |
| A-1 lost decisions with 6 processes | critical | **critical** (B-1 and B-2 in practice) | 0 wrong rows when merge, read and resolve run under one lock |
| B-3 `force`, `default: "sandbox"` or a table plan commits duplicates into a UNIQUE column | critical | **critical** | main fails `integrity_check`; see `v-unique.mjs` for what the driver reports |
| B-4 a refused resolution leaves the sandbox without the user's edit; the next `mergeBack` "succeeds" | critical | **critical** | the sync is committed before the decisions are written |
| B-5 rows with a BLOB or an integer above 2^53 make `resolveConflicts` throw, then as B-4 | critical | **critical** | JSON-encoded values are used as SQL parameters without decoding |
| B-6 untyped key above 2^53: the decision is written to a new TEXT row | high | high | same missing decoding |
| B-7 columns named like Object.prototype members skip the required choice | medium | medium | `d.columns[...]` without an own-property check |

One redesign of `resolveConflicts` answers B-1, B-2, B-4, B-5, B-6 and B-7: do everything in one locked step, compare the current versions with the ones the decision was made on, and undo everything on failure.

## Section D (reported by T5, reproduced by the coordinator)

| Issue | Tester's severity | Verified | Final severity | Note |
|---|---|---|---|---|
| d-1 `listDatabases` shows compaction's temporary `<name>.db-gc-tmp` | medium | 10 of 24 kills (5 of them listed as healthy); also seen live without a kill | medium | an application could write into a file that the next compaction deletes |
| d-2 bare `ERR_SQLITE_ERROR` from mergeBack, previewMerge, syncFromSource after the file was overwritten | low | 3 of 3 calls | low | breaks rule I5; pre-checks of the merge engine are not wrapped |
| d-3 a kill during attach or destroy leaves source tags that no call removes | low | 4 tags after 60 kills | low | harmless today; breaks rule I2 |
| d-4 a failed retry after a partial merge says `partial: false` | remark | read, not rerun | remark | |
| d-5 leftovers of a killed createDatabase; overwriting an attached file; damaged lock sidecar | remark | read, not rerun | remark | |

Held: 150 random kills over two files (17 of them with exactly one file merged), 120 kills in attach/destroy, 120 in housekeeping: no loss, nothing applied twice, no native crash.

## Sections I and J (reported by T4)

| Issue | Tester's severity | Verified | Final severity | Note |
|---|---|---|---|---|
| i-1 a server stalls while several requests write | high | cause found (`v-loop.mjs`): 1 unit blocks 52 ms, 30 started together block 2,779 ms without one turn of the event loop | **high** | locks and job queues hand over in microtasks (src/internal/mutex.ts, queue.ts), so queued work never lets timers or sockets run. The docs only announce the length of a single call |
| i-2 keep-alive clients get ECONNRESET | medium | not rerun; explained by i-1 (idle sockets time out during the block) | with i-1 | retest after the fix |
| i-3 the old version's destroy leaves the new version's tag | medium | explained by the code: the old version does not know the tag | low | mixed versions only; same clean-up as d-3 |
| i-4 UNSUPPORTED_DRIVER does not name the version | low | **false report**: the message does name it (src/internal/connection.ts:132); the tester quoted it cut off | none | |
| i-5, i-6, i-7 MINI-GUIDE samples 18, 10 and 15 do not run as written | low | read, not rerun | low (docs) | |

## Section H (reported by T6, reproduced by the coordinator 2 of 2)

| Issue | Tester's severity | Final severity | Note |
|---|---|---|---|
| h-1 an agent can create a trigger that calls `dolt_checkout`; after the merge every INSERT into that table on `main` fails | high | **high** | through `agentView()`; the guard does not look into trigger bodies |
| h-2 `mergeBack({ validat })`: a misspelled `validate` is ignored and the rule-breaking row lands on `main` | high | **high** | TypeScript catches it; plain JavaScript does not. Same family as k-1 and h-5 |
| h-5 misspelled options are ignored in most calls | medium | medium | one fix for the family: refuse unknown option names |
| h-3 wrong argument types give a bare TypeError | medium | low | no state change; breaks rule I5 |
| h-4 `diff({ tables: "products" })` returns no tables | medium | medium | looks like "nothing changed" |
| h-6 paths over 260 characters: SOURCE_BRANCH_MISSING | medium | low | wrong message, nothing lost |
| h-7 invalid sandbox names give a raw driver error | low | low | not caused by the source tags: the previous version refused the same 16 names with a raw error (`v-names.mjs`) |
| h-8 standalone instance: wrong parameter types | low | low | |
| **h-9** (found by the coordinator) `createDatabase("a\0b")` leaves a database named `a` and then fails with a TypeError | - | medium | `v-nul.mjs`; the other calls refuse such a path. A NUL in a path taken from user input writes a file under another name |

Held: 188 forbidden statements refused, no SQL injection through 29 hostile names, no path or stack in error messages, all 26 error codes as documented, killed endless queries left healthy files.

## Sections E and G (reported by T2, reproduced by the coordinator 2 of 2; g-repro-2 once)

| Issue | Tester's severity | Final severity | Note |
|---|---|---|---|
| E-2, E-3, E-4 | critical, high, high | same defects as B-6, B-5, B-4 | found independently by a second tester. E-2 widens B-6: values too, and a "sandbox" delete is lost. B-6 is raised to **critical** |
| E-1, E-5 | high, medium | same defects as k-4, k-5 | |
| E-6 `ws.diff` rows use the current columns: a dropped column's values vanish | medium | medium | the same weakness that was fixed in `compareRevisions` for this release |
| E-7 `compareRevisions` throws a plain Error after `stat` or `summary` was renamed | medium | medium | **in the new code of 4b9960a** |
| E-8 `compareRevisions` reports 0 changed rows when the two sides have differently named columns at the same position with equal values | medium | medium | **in the new code**; the driver compares by position. The schema difference is still reported |
| E-9 rows without a difference listed as modified after a dropped column | low | low | driver behaviour |
| E-10 `ws.diff` lists the internal table `dolt_schemas` | low | low | |
| G-2 across processes, multi-file write locks are taken in attach order | medium | medium | contradicts README ("in sorted path order"). Order 1,2 against 2,1: 15 failed calls and 47 s, against 0 and 1.2 s with one order. Nothing lost |
| G-1 a sandbox that only synced cannot be destroyed without `discard` | low | low | same as k-2 |

Held: 2,700 random sequences (E1), 206,057 status checks (E4), 2,500 concurrent groups (E3), 120 orders over three files (G1), 28 one-bad-file cases (G2), 1,000 slow-rule cases (G3): no difference from the independent model.

## Section C (reported by T7)

| Issue | Tester's severity | Verified | Final severity | Note |
|---|---|---|---|---|
| C-1 the process dies natively in a plain sequential loop | high | 2 of 6 loops by the coordinator (both on the build of 4b9960a; 0 of 3 on the fixed build, too few to mean anything), and once in a replay with the driver alone | **high**, driver bug | cause in `DRIVER-CRASH.md` |
| C-2 the file grows with (live sandboxes) x (requests) | medium | by the tester only (`c-cycle.mjs`, `c-refs.mjs`) | medium | the driver rewrites its whole list of branches and tags on each change; the source tags add to it. `compactDatabase` recovers the space. Documented in GUIDE "Limits to plan for" |
| C-3 very wide tables: conflict rows from 665 columns, diff rows from 997 | medium | 2 of 2 (`c-cols.mjs 665` and `997`) | medium | SQLite's limit of 2000 result columns. Refused with an error, nothing wrong is written; a whole-row plan still merges. Documented |

Held: C1 to C6. C7 and C8 were not run by the tester; the coordinator ran C7 on the fixed build (3 of 3 variants: readers keep a consistent snapshot for up to 40 s, merges are not blocked).

## Found by the coordinator while running the scenarios again

| Issue | Final severity | Note |
|---|---|---|
| C8: `resolveConflicts` with a choice for every row is slow and makes the file grow | medium | 10,000 rows: 182 s and 3.7 GB; after the fix 0.27 s and 2 MB |
| `diff` with a `Symbol` as instance id: bare TypeError | low | found by H5, fixed |
| E-6, second part: `ws.diff` left out columns of a dropped table when the source is not `main`, and hid a committed change of a column with an uncommitted `DROP COLUMN` | medium | the first fix missed these two forms; now both sides are read at their own commits, as `compareRevisions` does |
| `hints.watch` accepts an interval too long for a timer | low | fixed |
