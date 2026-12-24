# Section D: issues (crash and recovery)

### d-1: listDatabases shows the temporary file of compactDatabase (`<name>.db-gc-tmp`), as a damaged database and sometimes as a healthy one
- Scenario: D4   Severity: medium
- Expected: D4, "listDatabases does not show half-built files as healthy"; MINI-GUIDE 15, the lists hold databases and damaged databases.
- Actual: after a hard kill inside compactDatabase, `h.db-gc-tmp` stays in the folder and is listed in `problems` or in `databases` (opens, 30000 rows). The next compaction removes it, so anything written to it (if an application picked it) would be lost. It also shows up without any kill, while another process is compacting (3 of 99 listings).
- Reproduce: `node test-drive/d-repro-gc.mjs 80` with MAX=400 (seed 7): healthy 16 of 80, problems 27 of 80. Live: `node test-drive/d-repro-live.mjs`. D4: 18 of 52 kills inside compaction (1 healthy, 17 problems).
- Likely cause: src/list-databases.ts, only `.creating-<hex>` names are skipped (HALF_BUILT).

### d-2: mergeBack, previewMerge and syncFromSource can throw a bare native error without `retryable` and `instanceId`
- Scenario: D6   Severity: low
- Expected: GUIDE 14: multi-instance calls throw WorkspaceOperationError; native errors get `instanceId` and `retryable`.
- Actual: with the file overwritten or truncated while attached: `Error ERR_SQLITE_ERROR` (disk I/O error / image is malformed), `retryable` and `instanceId` undefined. Only seen with a damaged file.
- Reproduce: `node test-drive/d-repro-busy.mjs`, 3 of 3.
- Likely cause: src/ops/merge-engine.ts, preChecks() runs outside any annotate or try.

### d-3: a kill during attach or destroy leaves a source tag that no API removes
- Scenario: D3   Severity: low
- Expected: rule I2; D3, leftovers can be cleaned with listSandboxes and deleteSandboxes.
- Actual: 10 `doltlite-workspace/source/ws-...` tags left after 60 kills, with 0 sandboxes. deleteSandboxes skips them ("no such sandbox"); the guide says not to delete them by hand. They block nothing tested (rename of the source works), but they accumulate and keep their commit referenced.
- Reproduce: `node test-drive/d-repro-tag.mjs` (seed 11).
- Likely cause: src/ops/attach.ts (tag written before the branch), src/ops/teardown.ts (tag removed after the branch).

### d-4: a retry after a partial merge that fails again reports `partial: false`
- Scenario: D5   Severity: remark
- Actual: first mergeBack commits `a` only (partial true). If the retry fails on the remaining files (commit failure, or a new peer conflict), `partial` is false and refusalOf says "other" or "conflicts", while the files stay half merged. destroy() still refuses (UNMERGED_WORK). An application must keep its own partial flag, as MINI-GUIDE 14 suggests; the docs should say that a later error does not repeat it.
- Reproduce: `node test-drive/d.mjs D5`, note `secondAttempt`.

### d-5: further remarks
- `createDatabase` killed leaves `<name>.db.creating-<hex>` files (19 of 23 kills). listDatabases hides them; nothing removes them.
- On Windows an attached file cannot be deleted or renamed, but it can be overwritten. The workspace then keeps acknowledging writes and the replacement file ends up unreadable. The docs do not say that a file must not be replaced while attached.
- A read-only or folder-shaped lock sidecar gives "disk I/O error" or "unable to open database file", which does not name the sidecar.
