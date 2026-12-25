# TODO: remaining fixes and enhancements for doltlite-workspace

> **Status 2026-12-25: every item is finished; nothing is left to do here.** #5 (license, versioning, publishing) was skipped by the user. The text below is the original plan, kept as a record.
>
> - **#7** done: 499b21d.
> - **#8** done: 7a0dcf0.
> - **#9** done: e6a89f6.
> - **#10** done: 703dd41.
> - **#11** done: executeBatch results, plus the exact id in executeInstance (2b75702).
> - **#12** done: 28f1c6a. Decision of the user: no new call, because DoltLite has no read-only way to compute conflicts. The waits are measured and documented, and catching a busy preview is documented and tested.
> - **#13** done: b524526.
> - **#14** done: Bun removed; docs/BUN_CRASH.md and docs/repro/ stay as evidence for DoltLite #6632.
>
> What may come next: when DoltLite fixes one of the reported problems (`test-drive/DRIVER-CRASH.md`, `test-drive/upstream/`), follow `docs/DRIVER-UPGRADE.md`.

This file is a work plan for an AI assistant (or a developer) to finish the remaining items **one at a time**. Each item says what to change, where, how to test it, which docs to update, and when it is done. Do them in the order given unless told otherwise, and **stop after each item** to report and wait for approval before starting the next.

## 0. Before you start

### Current state of the repository

- Items **#1** to **#6** are finished, committed and pushed to `main`:
  - **#1** path-free error messages (`LibraryError.path`, commit `e5c5689`);
  - **#2** CI workflow `.github/workflows/ci.yml`, native busy slice 50 ms (ISSUE C-8), timing tests with relative limits;
  - **#3** the non-database check on every connection (ISSUE A-6);
  - **#4** conflict helpers `readConflicts`, `resolveConflicts`, `refusalOf`, `setFaultHook`, `findSandbox`, and constraint-violation rows in previews (ISSUE R-1);
  - **#5** (license, semantic versioning, changelog, publishing) was **skipped** by the user: do not do it;
  - **#6** `destroy()` after `close()` handles the closed sandboxes (ISSUE L-7).
- Work on `main` (the user's choice). Do not commit or push your own work unless the user asks.
- Pushing to `main` runs the CI workflow on Windows, Linux and macOS; check its result on GitHub (Actions tab) before starting, and fix any platform-specific failure first.

### How to work (rules for every item)

1. **Read first.** `GUIDE.md` is the complete reference of the library; `MINI-GUIDE.md` is the short one. Read the source files named in the item before changing them.
2. **Prove a bug before fixing it.** For a bug, write the test first, run it, and see it fail for the expected reason. Then fix the cause, not the symptom.
3. **Never weaken a test or a check to get green.** If a test pins a value you change on purpose, update it and say why in a comment. Timing tests use relative limits (a fraction of the timeout), never fixed milliseconds that a busy machine can break.
4. **No new dependencies** unless the item says so. Use Node's standard library.
5. **Security rules:** values in SQL are always parameters; identifiers only from an allowlist, quoted with `quoteIdent` (`src/internal/sql.ts`); error messages never contain absolute paths (use `fileLabel(path)` from `src/internal/paths.ts` and put the full path in `LibraryError`'s `path` option); never log or embed personal data; treat input from users or LLMs as untrusted and validate it strictly.
6. **Public API changes** need: the export in `src/index.ts`, the name in `EXPECTED_EXPORTS` (and method lists) in `test/unit/public-api.test.ts`, a mention in `GUIDE.md` (the test `test/examples/guide.test.ts` fails if an export is not named there), and a line in `README.md`'s API table. A new workspace method must also be named in `src/agent-guide.ts` if the agent view gets it.
7. **Windows editing traps:** source files use CRLF line endings. Do not write files with PowerShell `Set-Content`/`Out-File` (they add a byte-order mark); use the editor tools. After running tests, the files in `docs/probe-observations/` change by themselves (fresh random hashes): revert them with `git checkout -- docs/probe-observations` before you report.
8. **Verify the whole thing at the end of every item** (all of these must pass):

   ```powershell
   cd C:\Code\test
   npm run typecheck
   npx vitest run                    # about 650 tests
   npm run build; npx vitest run test/adversarial   # about 100 tests (needs a fresh dist/)
   npm run test:smoke
   npm run typecheck:examples
   npm run check                     # typecheck + tests with coverage thresholds (90/85/90/90)
   npm run pack                      # rebuilds doltlite-workspace-0.1.0.tgz
   git checkout -- docs/probe-observations
   ```

9. **Report** after each item: what changed (files), what the tests proved (counts), what was not verified, and any decision the user must make.

---

## #7. Ship MINI-GUIDE.md in the package, and keep it consistent (done)

**Goal.** `MINI-GUIDE.md` is part of the published package, and a test fails when it drifts from the code (as `test/examples/guide.test.ts` does for `GUIDE.md`).

**Why.** `package.json` `"files"` lists only `dist`, `README.md` and `GUIDE.md`, so the tarball does not contain the mini guide. Nothing checks that the names and codes it uses still exist.

**Steps**

1. `package.json`: add `"MINI-GUIDE.md"` to `"files"`.
2. `test/smoke/run-smoke.mjs`: it checks that the packed tarball contains `dist/index.js`, `README.md`, `GUIDE.md`, ...; add `MINI-GUIDE.md` to that list (search for `"GUIDE.md"` in the file).
3. New test `test/examples/mini-guide.test.ts` that reads `MINI-GUIDE.md` and asserts:
   - `package.json` `files` contains `MINI-GUIDE.md`;
   - every name imported in its main import block (the `import { ... } from "doltlite-workspace"` and `from "doltlite-workspace/mapper"` in section 2) exists in the real modules (`../../src/index.js`, `../../src/mapper/index.js`); types cannot be checked at run time, so strip `type ` names or check them with a list;
   - every error code in its error table (section 17, the rows that start with `` | `CODE` ``) is in `LIBRARY_ERROR_CODES` (`src/errors.ts`);
   - every in-page link `](#anchor)` points to a heading that exists (reuse the slug function of `guide.test.ts`, test "every in-page link points at a heading that exists");
   - every method name used as `ws.<name>(` exists on `Workspace.prototype`, and every function named in backticks with `(` that is exported (for example `resolveConflicts(`) exists.
4. Optional but valuable: typecheck the guide's code snippets. Extract the ```` ```ts ```` blocks of `MINI-GUIDE.md` into a generated file under the system temp folder (not in the repo), prepend shared `declare const ws: Workspace; ...` declarations, and run `tsc --noEmit` on it from the test (or a script `npm run check:mini-guide`). If whole-file extraction is too brittle (the snippets are fragments), keep a hand-written mirror `test/docs/mini-guide-snippets.ts` of the snippets that matter, compiled by the normal `npm run typecheck` (make sure `tsconfig.json` includes it), and a test that fails when a snippet in the guide no longer appears in the mirror (compare normalized text).

**Docs.** None besides the guide itself.

**Done when.** `npm pack --dry-run` lists `MINI-GUIDE.md`; the new test passes and fails if you rename an export used in the guide (try it, then undo); full verification passes.

---

## #8. Document and export the sandbox-name format (done)

**Goal.** Applications can validate a sandbox name exactly as the library generates and accepts it, without guessing.

**Why.** In the example app a record validator assumed `ws-` plus hex and rejected valid generated names. The real rules are in `src/internal/naming.ts`: generated names are the prefix (default `ws-`) plus **8 characters from `a-z0-9`** (`randomId`); a custom `sandboxBranchName` must start with the prefix (`INVALID_SANDBOX_NAME`) and must not break DoltLite's branch-name rules (`branchNameViolation`: no spaces or control characters, none of `:?[\^~*`, no `..`, no `@{`, no leading/trailing `/`, no trailing `.`, no component starting with `.` or ending in `.lock`, not 40 hex characters, not a reserved name).

**Steps**

1. In `src/internal/naming.ts` add and export a pure function `isValidSandboxName(name: string, prefix = DEFAULT_SANDBOX_PREFIX): boolean` (true when `name` starts with `prefix`, is longer than it, and `branchNameViolation(name) === undefined`). Also export `GENERATED_SANDBOX_NAME = /^ws-[a-z0-9]{8}$/` for the default prefix (document that it only describes generated names).
2. Make `resolveSandboxName` use the same rules: today a custom name that starts with the prefix but breaks a branch rule (for example `ws-a b`) passes and fails later with DoltLite's raw `invalid branch name` error. Refuse it up front with `INVALID_SANDBOX_NAME` and the reason from `branchNameViolation` (write the failing test first).
3. Export `isValidSandboxName` from `src/index.ts` (public API rules in section 0).
4. Tests in `test/unit/` (naming): generated names match `GENERATED_SANDBOX_NAME` (generate 1000); valid and invalid custom names, including each rule of `branchNameViolation`; `new Workspace({ sandboxBranchName: "ws-a b" })` throws `INVALID_SANDBOX_NAME`.

**Docs.** `GUIDE.md` section 4 (`sandboxBranchName` option row) and section 7.4 (where the fixed name is chosen): state the exact format and point to `isValidSandboxName`. `MINI-GUIDE.md` section 4 and section 14 step 1 (it currently says "`ws-` plus random hex": correct it to `a-z0-9`).

**Done when.** The new tests pass; the old behaviour (a raw DoltLite error for a bad custom name) is gone; docs state the format; full verification passes.

---

## #9. Write down the durability guarantees (done)

**Goal.** `GUIDE.md` states precisely what survives a process kill and what survives a power loss, and what that depends on.

**Why.** The library and the example prove that a **process kill** loses nothing acknowledged (SIGKILL tests, mid-write snapshots). Nothing documents **power loss** (data the OS acknowledged but had not flushed to the disk), which depends on how DoltLite and SQLite sync to disk.

**Steps**

1. Find out DoltLite's sync behaviour with `@dolthub/doltlite` 0.51.15 (no guessing):
   - read the driver package's own docs and README in `node_modules/@dolthub/doltlite` and DoltLite's documentation (https://github.com/dolthub/doltlite);
   - probe it: open a database with the driver and read `PRAGMA synchronous`, `PRAGMA journal_mode`, `PRAGMA fullfsync` (macOS) on a connection; record the values in a new probe test under `test/probes/` (the existing probes, for example `test/probes/p01-p04-gates.test.ts`, show the pattern) so a driver upgrade that changes them is noticed;
   - if DoltLite exposes how a commit and a branch-head move reach the disk (an fsync after the chunk write and after the manifest/root update), note it with the source.
2. Decide with the user (report first) whether the library should **set** a stricter sync mode on its connections (for example `PRAGMA synchronous = FULL`) if the default is weaker. Do not change it without approval: it costs write speed.
3. Optional, only if the user asks: a real power-loss test needs a virtual machine that is powered off hard during writes (or a fault-injecting filesystem such as a FUSE layer that drops unflushed writes). Describe the setup in `docs/POWER-LOSS-TEST.md` instead of building it.

**Docs.** A new subsection in `GUIDE.md` section 12 ("Operating it"), titled **Durability**: what is guaranteed after a process crash (every acknowledged `saveWork`, `mergeBack`, `executeInstance`/`executeBatch` result is in the file; unsaved edits of a killed process survive as uncommitted changes), what after a power loss (depends on the measured settings), and what an application should do (a fixed sandbox name and a record, section 7.4; backups by copying the file while no connection has it open, section 12). Add one line to `MINI-GUIDE.md` section 14.

**Done when.** The guide's statements each cite a probe test or a source; the probe test passes; nothing in the code changed without the user's approval.

---

## #10. A checklist for upgrading the driver (done)

**Goal.** A step-by-step document for moving to a new `@dolthub/doltlite` version, so that every assumption the library makes about the driver is re-checked.

**Why.** The guard and several fixes depend on driver behaviour: the guard's self-test (`evaluateGuardSelfTest` in `src/internal/guard.ts`, `VERIFIED_DRIVER_VERSION = "0.51.15"`), the 50 ms native busy slice (`src/internal/busy.ts`, ISSUE C-8: one `BEGIN IMMEDIATE` waits about twice the busy timeout), the `CTLD` file header used by the non-database check (`assertDatabaseFile` in `src/adapter/doltlite-adapter.ts`, ISSUES A-5/A-6), the stray `<file>@<branch>` file the driver creates for a non-database, and the probe observations in `docs/probe-observations/`.

**Steps**

1. Create `docs/DRIVER-UPGRADE.md` with a checklist:
   1. Read the DoltLite release notes between the current and the new version.
   2. Install the candidate: `npm install --save-exact --save-dev @dolthub/doltlite@<new>` (the `devDependencies` pin), and widen `peerDependencies` only after everything passes.
   3. Run `npx vitest run test/probes` and compare `docs/probe-observations/*.json` with git (`git diff docs/probe-observations`): every behaviour change must be understood.
   4. Run the full verification of section 0.
   5. Re-measure the busy freeze (ISSUE C-8) with the probe script described in the checklist (write it as `scripts/probe-busy-freeze.mjs`, no dependencies: it creates a database, makes another process hold `BEGIN IMMEDIATE` on main, times the worst event-loop gap of `mergeBack()` over 15 rounds, idle and under CPU load). Adjust `NATIVE_BUSY_SLICE_MS` only with measurements.
   6. Check the file header of a fresh database is still `CTLD` (`test/integration/not-a-database.test.ts` and the fast path in `assertDatabaseFile`); if it changed, the fallback (a read-only driver check) still works but costs an open per connection: update the fast path.
   7. Update `VERIFIED_DRIVER_VERSION` in `src/internal/guard.ts`, the smoke test and the docs (`GUIDE.md` section 2 and section 12 "Driver versions", `MINI-GUIDE.md` section 2).
2. Commit the probe script `scripts/probe-busy-freeze.mjs` (move the logic used during #2; it reads the built `dist/`).
3. Link the checklist from `README.md` (a short "Maintaining" section) and from `GUIDE.md` section 12.

**Done when.** The checklist exists, every step is runnable as written, and the probe script runs and prints the freeze numbers.

---

## #11. executeBatch: return the rows of `RETURNING` statements (done)

**Goal.** `executeBatch` returns per-statement results, so a batch can replace a sequence of `executeInstance` calls even when statements use `RETURNING`.

**Why.** `runExecuteBatch` in `src/ops/query.ts` runs every statement with `stmt.run(...)` and returns only the total `changes` and the last `lastInsertRowid`. Rows of `INSERT ... RETURNING id` are lost.

**Steps**

1. Write the failing test first in `test/integration/execute-batch.test.ts`: a batch with `INSERT ... RETURNING id` and an `UPDATE`, expecting per-statement results.
2. Extend the result type in `src/types.ts` without breaking callers: `BatchResult extends ExecuteResult { results: { changes: number; lastInsertRowid: number | string; rows?: unknown[] }[] }` (one entry per statement, in order; `rows` only when the statement returns columns). Keep `changes` (total) and `lastInsertRowid` (of the last statement) as today.
3. In `runExecuteBatch`: for a statement whose `stmt.columns().length > 0`, use `stmt.all(...)` with `setReadBigInts(true)` and `normalizeRow` (as `executeSingle` does in the same file), and measure its changes with `total_changes()` before and after; otherwise `stmt.run(...)`. Convert ids with `integerToResult`.
4. Update `Workspace.executeBatch`, `DoltLiteInstance.executeBatch` and `AgentWorkspace.executeBatch` signatures to return `BatchResult`; export the type.

**Docs.** `GUIDE.md` section 4 (the `executeBatch` row: returns `{ changes, lastInsertRowid, results }`) and section 5; `MINI-GUIDE.md` section 4.

**Done when.** The new test passes (rows of `RETURNING` are returned, in order, JSON-safe), all old `executeBatch` tests still pass unchanged, full verification passes.

---

## #12. A preview that does not block writers (done)

**Goal.** A review screen can ask "would this merge conflict?" without blocking other writers for the length of a full merge preparation.

**Why.** `previewMerge` / `previewSync` run the real merge preparation inside `BEGIN IMMEDIATE` on every file and roll it back (`src/ops/merge-engine.ts`, `runMerge` with `preview: true`), so they hold the write lock for their whole run. The docs warn not to call them in a loop, but review UIs naturally do.

**Steps (investigate before building)**

1. Find out whether DoltLite 0.51.15 offers a read-only way to compute merge conflicts. Candidates to probe (Dolt has some of these; DoltLite may not): table functions such as `dolt_preview_merge_conflicts_summary(base, other)`, `dolt_preview_merge_conflicts(base, other, table)`, or `dolt_merge_base` plus three-way `dolt_diff` between branches. Write a probe test under `test/probes/` that tries each and records what exists (`no such function` is an answer).
2. Report the findings to the user before implementing. Then, depending on what exists:
   - **If a read-only function exists:** add `previewMerge({ readOnly: true, includeRows?, rowLimit? })` that computes data conflicts with it, without any write lock. It cannot run `validate` and cannot see constraint violations or schema conflicts unless the function reports them: document exactly what it covers, and keep the locking preview as the authority before `mergeBack`.
   - **If nothing read-only exists:** implement a cheaper approximation that takes no write lock: compare the rows each side changed since the merge base (`dolt_merge_base(source, sandbox)` is allowed by the guard; `dolt_diff` table functions are readable) and report the keys changed on both sides as **potential** conflicts (`{ table, key, columns }`), clearly named, for example `ws.conflictRisk()`. Same-cell changes to the same value would be reported as potential conflicts too: document it. The `hints` module already detects overlaps (`src/hints/overlap.ts`): reuse its logic where possible.
3. Tests: the new call runs while another process holds `BEGIN IMMEDIATE` on main and returns without waiting (measure that it does not wait for the lock); its answer agrees with `previewMerge` on the scenarios of `test/integration/merge-back.test.ts` (same-cell conflict, different cells, delete versus modify, both added).

**Docs.** `GUIDE.md` sections 6 and 7.2 (review flows), and the README API table.

**Done when.** The user approved the approach after step 2; the call never takes a write lock (tested); its limits are documented; full verification passes.

---

## #13. Benchmarks and documented limits (done)

**Goal.** Measured numbers for realistic sizes, so users know the library's limits.

**Why.** Nobody has measured large tables, many sandboxes or several writing processes.

**Steps**

1. Create `scripts/bench/run-bench.mjs` (no dependencies; uses the built `dist/`; temp folders; removes them). Scenarios, each timed with `performance.now()` and repeated 3 times (report the median):
   - `createDatabase` and seeding 1 000, 10 000 and 100 000 rows (one table of 6 columns; seed with a recursive CTE in the schema, see `GUIDE.md` section 12);
   - `attachInstance`; `executeInstance` (single-row update) x 1 000; `executeBatch` of 1 000 statements;
   - `saveWork` after 1, 100 and 10 000 changed rows;
   - `diff({ includeRows: true, limit: 100 })`, `previewMerge` and `mergeBack` (clean) after 100 and 10 000 changed rows;
   - a conflicting merge with 10 and 1 000 conflicting rows: `previewMerge({ includeRows: true, rowLimit: 1000 })` plus `readConflicts` plus `resolveConflicts` (per column);
   - 10, 100 and 1 000 leftover sandboxes: `listSandboxes`, `deleteSandboxes`, `compactDatabase`, and the file size before and after;
   - 2 and 4 processes merging different rows into the same main at the same time (spawn workers as `test/adversarial/support-worker.mjs` does): total time, retries, failures.
2. Print a Markdown table, and with `--json` write the raw numbers. Add `"bench": "npm run build && node scripts/bench/run-bench.mjs"` to `package.json` scripts. Do not run it in CI (too slow).
3. Run it on this machine and record the machine (CPU, cores, RAM, disk type, OS, Node version) with the results.

**Docs.** New `docs/LIMITS.md` with the measured table, the machine, and plain statements ("a merge of 10 000 changed rows takes about N s here"; "file size grows by about N MB per 10 000 changed rows until compacted"). Link it from `README.md` and `GUIDE.md` section 12. Never present a number that was not measured.

**Done when.** `npm run bench` runs end to end and prints the table; `docs/LIMITS.md` holds real measurements with the machine description.

---

## #14. Remove the Bun leftovers (done)

**Goal.** No mixed message: Bun is unsupported (the driver can crash it), so the repository should not look like it supports Bun.

**Why.** `package.json` has a `test:bun` script (`node test/run-bun.mjs`) and a `@types/bun` dev dependency; `test/smoke/run-smoke.mjs` also runs the packed package under Bun when `bun` is installed; `README.md` and `GUIDE.md` mention Bun.

**Steps**

1. Decide with the user (one question): **remove** Bun entirely, or **keep one informational check** that proves the library refuses or fails clearly under Bun. Default if the user has no preference: remove.
2. To remove: delete `test/run-bun.mjs` and the `test:bun` script; remove `@types/bun` from `devDependencies` (`npm uninstall --save-dev @types/bun`, which updates `package-lock.json`); in `test/smoke/run-smoke.mjs` remove the Bun runtime (search `which("bun")`); search the repository for `bun` (case-insensitive, outside `node_modules`) and update every remaining mention so it says only "Bun is not supported" (`GUIDE.md` section 2 already says so: keep that sentence).
3. Make sure `npm ci` still works from a clean `node_modules` after the lockfile change (delete `node_modules` into a temporary rename is not needed: run `npm ci` in a fresh clone or a copy of the repo in a temp folder, never through a junction to the real `node_modules`).

**Docs.** `README.md` and `GUIDE.md`: one consistent sentence, Node only.

**Done when.** No `bun` reference remains except the "not supported" statement; `npm ci` and the full verification pass; the smoke test reports only Node runtimes.

---

## After all items

- Run the full verification of section 0 one last time.
- Give the user a summary per item (done, tests, what was not verified, decisions taken) and ask whether to commit (one commit per item is easiest to review) and push to `main`. Every push runs the CI workflow on Windows, Linux and macOS: watch it and fix any platform-specific failure.
