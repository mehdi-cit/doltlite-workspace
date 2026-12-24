# Section F issues (tester T3)

Run: `node test-drive/f.mjs` (all nine scenarios of F, commit 4b9960a). Result file: `results/f.json`.
Status: F1, F2, F3, F5 PASS (each with a control); F4 FAIL because of one remark (F4-1). Two more remarks (F5-1 and the lib raw() note below) are recorded; neither fails a check.

### f-1: a half-size copy of a database is listed as healthy, and its last commits are silently gone
- Scenario: F4   Severity: remark
- Expected: GUIDE 7.10 (`listDatabases`): "A damaged database or an unreadable file is in `problems` and hides nothing." A file cut in half is damaged, so it should be in `problems`, not in `databases`.
- Actual: the half-size copy is listed in `databases` (healthy), attaches, and reads an older state of the data: the rows and commits written after the cut point are missing. `PRAGMA integrity_check` on that file says `ok`, so the driver itself cannot see the damage. Only a 100-byte copy (header damage) is put in `problems` (NOT_A_DOLTLITE_DATABASE), as it should be.
- Reproduce: `test-drive/f-repro-f4-1.mjs` (22 lines). Result of 5 of 5 runs: `{"listed":true,"problem":false,"integrity":"ok","originalRows":2,"cutRows":0}`.
- Likely cause: unknown for the silent case. The listing decides by the 16-byte header and a driver open (`src/list-databases.ts:61-64`, `src/adapter/doltlite-adapter.ts` readHeader); the driver accepts the truncated file. A remark, not a library defect: detection of truncation is the driver's job. Worth knowing when files are copied while in use (D6 territory).

### f-2: a branch named `doltlite-workspace/source/abc` is accepted (remark)
- Scenario: F5   Severity: remark
- Expected: names are checked against the documented rules only (ASCII, length, no spaces, no sandbox prefix). The guide does not say whether the source-tag namespace is reserved.
- Actual: `createBranch` accepts the name; `listBranches`, `attachInstance({ sourceBranch })`, queries and `deleteBranch` all work; no tag is left behind. Source tags are `refs/tags/doltlite-workspace/source/<sandbox>`, so there is no clash today, but the names look alike.
- Reproduce: `test-drive/f-repro-f5-1.mjs` (17 lines). Result of 5 of 5 runs: `created`, `listed: true`, `tagsLeft: []`, `rowsSeen: 1`.
- Likely cause: `src/branches.ts` name validation (only the documented rules).

### Notes that are not issues

- Harness: `raw()` in `lib.mjs` reads integers outside 2^53 as doubles (`9223372036854775807` comes back as `9223372036854776000`). Section F only uses integers inside the safe range. Section K uses `f-helpers.mjs` `exact()` (same driver with `setReadBigInts(true)`) for exact reads. The coordinator may want `raw()` changed; I did not change `lib.mjs`.
- F1 and F2 checks were verified with controls (`note("control", ...)`); F3, F4 and F5 too.
- F4 created 61 files, not 60: one extra damaged copy (100 bytes) was added to test the damage path.

No critical or high issue was found in section F.
