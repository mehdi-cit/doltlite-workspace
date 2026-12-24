# Section C: issues found by T7

Version 4b9960a (dist as built before src/ was changed). Windows 11, Node 24.22.3, @dolthub/doltlite as installed. Section wrapped up early on the coordinator's request: **C7 and C8 were not run** (scripts c-c7.mjs, c-c7r.mjs, c-c8.mjs are written but never executed).

### C-1: the Node process dies with a segmentation fault during a plain sequential request loop
- Scenario: C4 (found while measuring file growth)   Severity: high
- Expected: rule I5 (never a crash).
- Actual: exit code 139 in Git Bash (access violation), nothing on stderr. One process, one file, no concurrency: attach, insert one row, saveWork, mergeBack, destroy, repeated.
- Reproduce: `node test-drive/c-grow.mjs </dev/null` (kept copy: c-crash-cycles.mjs; 3000 cycles) or `node test-drive/c-crash-step.mjs 3000 step.txt </dev/null` (writes the step in progress).
- Rate: 3 of 12 runs. c-grow.mjs 2 of 4 (crash after cycle 300 and before 1000 once, after 1000 and before 2000 once); c-crash-step.mjs with 2000 cycles 0 of 3; with 3000 cycles 1 of 5, at cycle 1531 in attachInstance (one of the other four was stopped by my 560 s limit at cycle 2940, the machine being busier then).
- Likely cause: unknown. NOT established whether the bare driver alone crashes: c-crash-bare.mjs (same branch, tag, merge cycle without the library) was written but never run. NOT established whether the version before the source tags crashes. C4 (2902 mixed iterations in one process) and c-grow run 1 and 3 did not crash.

### C-2: the file grows in proportion to (number of live sandboxes) with every request; total size is quadratic in the number of sandboxes
- Scenario: C2   Severity: medium (disk filling; nothing lost; compactDatabase recovers but needs the file to itself)
- Expected: a reasonable user expects a leftover or waiting sandbox to cost about its own edits.
- Actual: 10,000-row table, one row changed per sandbox: 100 sandboxes 5.3 MB, 300: 37 MB, 900: 303 MB, 2000: 1.46 GB; deleteSandboxes of all 2000 made the file 2.1 GB and took 24 s (1.5 s at 300, 6.5 s at 900); compact then gave 0.3 MB. One request cycle (attach, edit, save, merge, destroy) with N other sandboxes alive grows the file by 5 KB (N=0), 122 KB (100), 354 KB (300), 1053 KB (900).
- Reproduce: `node test-drive/c-cycle.mjs` (every run), `node test-drive/c-c2.mjs 300,900,2000`.
- Likely cause: each branch or tag change writes the whole list of refs again. Bare driver, 2000 refs (c-refs.mjs): branches only 98 MB, branch plus one tag each 522 MB. So the per-sandbox source tag (new in 4b9960a, src/internal/sandbox-source.ts) multiplies the growth about 5 times.

### C-3: conflicts of a table with 665 or more non-key columns cannot be listed; diff and compare rows fail from 997
- Scenario: C5   Severity: medium
- Expected: rows, or a documented "unavailable" answer (as for tables named stat/summary).
- Actual: `previewMerge({ includeRows: true })` on a conflicting table with 665+ columns besides the key throws WorkspaceOperationError "too many columns" (664 works), so readConflicts and resolveConflicts cannot be used; a whole-row plan still works. `ws.diff({ includeRows: true })` and `compareRevisions({ includeRows: true })` throw a bare ERR_SQLITE_ERROR "too many columns in result set" from 997 columns (996 works). Counts, save, merge and destroy work up to 1990.
- Reproduce: `node test-drive/c-cols.mjs 665` and `... 997` (every run).
- Likely cause: the row queries select our/their/base (from/to) of every column and exceed SQLite's 2000 result columns (src/ops/diff.ts, src/ops/report.ts).

## Remarks
- C-4: heavy values. Two rows with a 5 / 20 / 60 MB blob: peak memory 0.32 / 0.73 / 1.76 GB (diff, preview with rows and compare return them as base64 JSON); file 60 / 240 / 720 MB before compaction for 10 / 40 / 120 MB of current data; changing only a short text column of a 20 MB row grew the file by 40 MB.
- C-5: many writers on one file all succeed, but waiting grows fast: longest single call 0.6 s (3 processes), 1.4 s (6), 4.4 s (12), 5.4 s (24, beyond busyTimeoutMs: 63 busy errors, all succeeded on retry); longest round 1.0 / 2.2 / 7.0 / 17.7 s; throughput 9.7 / 8.9 / 7.8 / 5.8 merges per second.
- C-6: history is never free: about 10 KB of file per request cycle (8.7 MB at 1000, 29 MB at 3000; compacted 8.5 MB) and the cycle slows from 75 to 180 ms over 3000 cycles.

## Held
No wrong or lost row in any scale run (C1 to 3 million rows, C3 to 10,000 commits, C4 2902 iterations, C5 at the stated sizes, C6 1,800 merges). No handle, connection or memory leak seen in C4.
