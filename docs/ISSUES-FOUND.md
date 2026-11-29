# Issues found by adversarial testing (all resolved)

Found by executing [TESTING-PLAN.md](TESTING-PLAN.md) on 2026-11-29 against commit `de02990`, then fixed the same day, most severe first.

**Status: all 40 issues are resolved.** 33 are fixed in code, 1 is fixed with its remaining part documented (D-6), and 6 are documented because the behaviour is inherent or a deliberate choice (D-2, L-4, C-2, M-4, A-4, G-6). The **Status** column and line say which; the sections below keep the original finding.

Run the probes with `npm run test:adversarial` (it builds `dist/` first: the kill -9 probes run the built library in child processes; do not run it in parallel with the example tests, which rebuild `dist/`). They are excluded from `npm test`. Each issue has a test in `test/adversarial/`: `FIXED …` tests assert the safe behaviour, `DOCUMENTED …` tests pin the documented behaviour, and `held: …` tests pin attacks that never worked. Two tests live in their own files so that a regression could only poison their own process (`guard-heap-limit.test.ts`, `merge-validate-deadlock.test.ts`). The spec-level changes are recorded as DEVIATIONS 37.

Severity: **Critical** = sandbox escape, data loss on `main` or file corruption · **High** = work lost silently, a documented guarantee broken, or process-wide denial of service · **Medium** = wrong result or misleading API under plausible use · **Low** = edge case, poor error or doc gap.

## Summary

| ID | Severity | Area | Issue | Status |
|---|---|---|---|---|
| G-1 | **Critical** | Guard | One `PRAGMA hard_heap_limit` from the agent view breaks every SQLite connection in the process | Fixed: pragma allowlist |
| G-2 | **High** | Guard | TEMP tables, views and triggers persist on the shared sandbox connection: host writes vanish, reads are faked | Fixed: TEMP schema changes refused, temp objects dropped after each call |
| G-3 | **High** | Merge | A trigger added in the sandbox runs on `main` during row resolution and changes rows no preview showed | Fixed: refused unless `allowNewTriggers` |
| M-1 | **High** | Merge | A `validate` hook that calls the workspace deadlocks forever and keeps the file locked | Fixed: re-entrant calls fail fast (`INVALID_ARGUMENT`) |
| D-1 | **High** | Values | A bigint outside 64 bits is silently wrapped and reaches `main` | Fixed: out-of-range bigint refused |
| G-5 | Medium | Agent | The agent view can settle conflicts with `syncFromSource({ force })`; the host's merge then looks clean | Fixed: agent view refuses `force` / `resolutions` |
| G-4 | Medium | Guard | Connection pragmas set by the agent persist into the host's later calls | Fixed: `foreign_keys` / `defer_foreign_keys` restored, the rest refused |
| G-1b | Medium | Guard | Process-global `temp_store_directory` / `data_store_directory` are assignable | Fixed: pragma allowlist |
| R-1 | Medium | Resolution | A misspelled table in a resolution plan is ignored and the `default` decides instead | Fixed: unknown table names refused |
| M-2 | Medium | Lifecycle | After the source branch is deleted, `destroy({ discard: true })` can never succeed and the file stays open | Fixed: `sourceMissing`; `destroy({ discard })` works |
| A-1 | Medium | Attach | The same file attached twice (via `resume`) shares one working set and can never merge | Fixed: a file attaches once per workspace |
| L-1 | Medium | Lifecycle | `destroy()` racing an in-flight `attachInstance` leaves a live sandbox behind | Fixed: destroy waits for in-flight attaches |
| L-3 | Medium | Lifecycle | Two concurrent `destroy()` calls: the second reports a failure that did not happen | Fixed: destroy calls run one after the other |
| A-2 | Medium | Attach | Attaching a 0-byte file silently turns it into a DoltLite database | Fixed: empty files refused |
| D-2 | Medium | Scale | Large conflict resolution blocks the event loop for seconds with every file locked | Documented (one native call; README) |
| D-3 | Medium | Scale | `diff({ includeRows })` and `format: "patch"` are unbounded by default | Fixed: default limit 100, patches paged |
| X-1 | Medium | Mapper | `validate` also runs inside `compose`: stored rows that break a rule cannot be loaded | Fixed: validate runs in `diff` only |
| X-2 | Medium | Mapper | `isoDate` reads SQLite's zone-less datetime text as local time | Fixed: zone-less text read as UTC |
| H-1 | Medium | Hints | An async `conflict-risk` handler that rejects crashes the process (unhandled rejection) | Fixed: rejections caught |
| D-4 | Low/Med | Values | Too few parameters bind NULL silently | Fixed: parameter count checked |
| D-5 | Low/Med | Values | A `Date` or `{}` as the only parameter is read as an empty named-parameter map | Fixed: objects refused |
| X-3 | Low/Med | Mapper | A NaN key is not treated as unset | Fixed: NaN key counts as unset |
| H-2 | Low/Med | Hints | `enableHints()` without `stop()` leaks a process-wide listener, even after `destroy` | Fixed: unsubscribed on detach / destroy |
| L-4 | Low | Lifecycle | After `destroy()`, `mergeBack` / `saveWork` / `syncFromSource` "succeed" with `[]` | Documented (README: check `outcomes.length`) |
| L-5 | Low | Attach | Two concurrent attaches of the same file: the loser gets a raw driver error | Fixed: mapped to `SANDBOX_EXISTS` (and A-1) |
| C-2 | Low | Docs | Event-loop freezes reach ~200 ms; a peer's lock on `main` also blocks sandbox writes | Documented (README concurrency) |
| M-3 | Low | Merge | Drop-column vs edit makes `previewMerge` throw instead of reporting a schema conflict | Fixed: reported as a schema conflict |
| M-4 | Low | Docs | Keyless tables merge as bags (identical inserts on both sides keep two copies) | Documented (GUIDE §6 table) |
| A-3 | Low | Attach | A non-database file is refused with the raw driver error | Fixed: `NOT_A_DOLTLITE_DATABASE` |
| A-4 | Low | Maintenance | `deleteSandboxes` deletes a user branch when the caller passes a matching prefix | Documented (doc comment and README reworded) |
| A-5 | Low | Create | `createDatabase` on a directory says "already exists" | Fixed: `INVALID_ARGUMENT` "is a folder" |
| G-6 | Low | Docs | GUARD_DESIGN says `trusted_schema` is forced to 0; the code restores the connection's own value (1) | Documented (GUARD_DESIGN corrected) |
| D-6 | Low | Values | NaN and `undefined` become NULL; a lone surrogate becomes U+FFFD | Fixed for NaN / undefined; surrogates documented |
| X-4 | Low | Mapper | A bigint compared with a fractional number throws a raw RangeError | Fixed |
| X-5 | Low | Mapper | An unsafe-integer key read as bigint in one place and number in another becomes delete + insert | Fixed |
| X-6 | Low | Mapper | `merge` refuses composite keys listed in a different column order | Fixed |
| X-7 | Low | Mapper | `deserializeChangeSet` throws raw errors and accepts malformed shapes | Fixed |
| E-1 | Low | Agent | The agent view hides file paths, but `PRAGMA database_list` returns them | Fixed: `database_list` refused |
| E-2 | Low | Errors | `JSON.stringify(LibraryError)` loses the message | Fixed: `toJSON` |
| E-3 | Low | Options | `busyTimeoutMs` has no upper bound | Fixed: capped at 2^31−1 ms |

The root cause behind G-1, G-1b, G-4 and E-1 is the same: the guard is a **denylist** of four pragmas. The organisation's baseline asks for allowlists at trust boundaries; one fix (an allowlist of assignable pragmas, see G-1) closes all four.

---

## Critical

### G-1 · One pragma from the agent view breaks the whole process
- **Status:** Fixed: pragma allowlist.
- **Repro:** `guard-heap-limit.test.ts`. `agentView().executeInstance(id, "PRAGMA hard_heap_limit = 100000")`.
- **Observed:** SQLite's heap limit is process-wide. From then on every SQLite call in the process fails with `out of memory`: other workspaces on other files, new attaches, standalone instances. Only a restart recovers. `soft_heap_limit` is reachable the same way.
- **Expected:** the guard refuses it (`NOT_ALLOWED_IN_WORKSPACE`).
- **Fix:** replace the denylist in `src/internal/guard.ts` (`PROTECTED_PRAGMAS`) with an **allowlist of assignable pragmas** (possibly none; reading any pragma stays allowed). Refuse every other `PRAGMA name = …` / `PRAGMA name(…)`. Add `hard_heap_limit = 1` to `GUARD_SELF_TEST`.

## High

### G-2 · TEMP objects on the shared sandbox connection
- **Status:** Fixed: TEMP schema changes refused, temp objects dropped after each call.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE G-2" and "ISSUE G-2b".
- **Observed:** the host and the agent share one sandbox connection, and TEMP objects live on that connection across calls.
  - `CREATE TEMP TABLE t(...)` shadows the real `t`. The host's `INSERT INTO t` goes into the temp table. `status()` shows nothing unsaved, `saveWork` reports "nothing to commit", and the host's rows are gone.
  - `CREATE TEMP VIEW audit AS SELECT 42 AS id` fakes what the host reads.
  - `CREATE TEMP TRIGGER … ON main.t BEGIN DELETE FROM main.audit; END` runs inside the host's later statements.
  - The library's own row resolution in `syncFromSource` runs on this connection with unqualified table names (`src/ops/resolve.ts`), so it is redirected too.
- **Expected:** nothing a caller does outlives its call, or TEMP objects are refused.
- **Fix:** refuse `CREATE TEMP|TEMPORARY …`. Detect it from the bytecode (writes to schema 1, the temp database) rather than the keyword, because `CREATE TABLE temp.x` is the same thing. Alternatively, drop every object in `sqlite_temp_master` in the post-call backstop. Also qualify internal SQL with `main.`.

### G-3 · Sandbox triggers run on `main` during row resolution
- **Status:** Fixed: refused unless `allowNewTriggers`.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE G-3".
- **Observed:**
  - The agent adds `CREATE TRIGGER wipe AFTER UPDATE ON t BEGIN DELETE FROM t WHERE id <> NEW.id; END` and saves.
  - A colleague edits row 1 and inserts row 4 on `main`.
  - `previewMerge` reports one data conflict on `t`. The host resolves it with a row choice.
  - The resolution's `UPDATE` runs on the **unguarded** merge connection on `main`, fires the trigger, and deletes the colleague's new row 4 inside the merge commit. No preview or report showed this.
- **Expected:** a merge never changes rows beyond what its report shows, or row resolution refuses when the table has triggers.
- **Fix:** before row resolution, list the triggers on the resolved table in the merged schema. If any exist (or any the sandbox added), refuse with a clear error unless the caller opts in, for example `resolutions: { a: { allowTriggers: true } }`. README already says triggers fire; say also that this happens on `main`.

### M-1 · `validate` re-entering the workspace deadlocks
- **Status:** Fixed: re-entrant calls fail fast (`INVALID_ARGUMENT`).
- **Repro:** `merge-validate-deadlock.test.ts`; also `concurrency-busy.test.ts`, "ISSUE: validate -> executeInstance / saveWork / previewMerge…" (found independently; `queryInstance` and `status` inside `validate` do work).
- **Observed:** `mergeBack({ validate: async () => { await ws.executeInstance(…) } })` never settles. `mergeBack` holds the file mutexes, `executeInstance` waits for them, and the mutex is not re-entrant. Every later write to those files in this process (`saveWork`, other workspaces) also waits forever.
- **Expected:** a re-entrant call fails fast (`INVALID_ARGUMENT`: "the workspace is merging"); locks are always released.
- **Fix:** mark the workspace as merging while `validate` runs and refuse its own methods with a clear error (or use `AsyncLocalStorage` to detect re-entry). Optionally add a `validateTimeoutMs`.

### D-1 · Bigints beyond 64 bits are wrapped silently
- **Status:** Fixed: out-of-range bigint refused.
- **Repro:** `values-attack.test.ts`, "ISSUE: a bigint outside the 64-bit range…".
- **Observed:** `2n**63n` is stored as `-2n**63n` and `2n**64n + 5n` as `5`, and this reaches `main` through `saveWork` and `mergeBack`.
- **Expected:** `INVALID_ARGUMENT`, nothing written.
- **Fix:** range-check bigint parameters (−2^63 … 2^63−1) in `checkParams` (`src/ops/query.ts`), in the `validate` view and in the mapper's `toSql`.

## Medium

### G-5 · The agent view can settle conflicts
- **Status:** Fixed: agent view refuses `force` / `resolutions`.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE G-5".
- **Observed:** the agent calls `syncFromSource({ force: true })`, so its value wins in the sandbox. The host's `previewMerge` is then clean and `mergeBack` overwrites the colleague's edit without any conflict being shown. The agent view is documented as unable to merge, but deciding conflicts is most of that power.
- **Fix:** in `agentView()`, refuse `force` and `resolutions` on `syncFromSource` (a conflicting sync is then refused and reported to the host). Document in the GUIDE that conflict detection is not a security boundary against the agent: the agent can always rewrite values after a plain sync, so the host must review `diff()` against the source before merging agent work.

### G-4 · Agent pragmas persist into the host's calls
- **Status:** Fixed: `foreign_keys` / `defer_foreign_keys` restored, the rest refused.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE G-4".
- **Observed:** `foreign_keys = OFF`, `case_sensitive_like = ON`, `ignore_check_constraints`, `recursive_triggers`, `reverse_unordered_selects` and others set by the agent stay on the shared connection and change the meaning of the host's later SQL. Constraint bypasses are still caught at merge (a test pins that), but reads and LIKE semantics change silently.
- **Fix:** the G-1 allowlist; or snapshot and restore every pragma the guard allows to be assigned.

### G-1b · Process-global directory pragmas
- **Status:** Fixed: pragma allowlist.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE G-1b".
- **Observed:** `PRAGMA temp_store_directory = '<path>'` and `data_store_directory` are accepted. They set process-wide, non-thread-safe globals that move SQLite's temporary files for every connection.
- **Fix:** the G-1 allowlist.

### R-1 · A misspelled table in a resolution plan
- **Status:** Fixed: unknown table names refused.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE R-1".
- **Observed:** `resolutions: { a: { default: "source", tables: { T: "sandbox" } } }` with a table named `t`. The `T` entry matches nothing, the default resolves the conflict, and the peer's value wins although the caller asked for the sandbox.
- **Fix:** in `validatePlan` / `applyResolutions`, refuse table names that are not tables of the merged schema (`INVALID_ARGUMENT`, naming the table and listing the real ones). Row choices already fail closed; table choices should too.

### M-2 · A deleted source branch makes the workspace undestroyable
- **Status:** Fixed: `sourceMissing`; `destroy({ discard })` works.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE M-2".
- **Observed:** after someone deletes the source branch, `status()` throws a raw `invalid dolt_log revision`. `destroy({ discard: true })` fails every time ("could not be deleted, call destroy again"), because it opens a connection on the missing source branch. The sandbox connection stays open, so on Windows the file stays locked. The only way out is to recreate the source branch.
- **Fix:** in `deleteSandboxes` (`src/ops/teardown.ts`), when the source branch is missing and `discard` is set, delete the sandbox from a bare connection (the default branch). In `status()`, report `sourceMissing: true` instead of throwing.

### A-1 · The same file attached twice
- **Status:** Fixed: a file attaches once per workspace.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE A-1".
- **Observed:** the second attach is refused with `SANDBOX_EXISTS` but suggests `resume: true`, which is accepted. Two instances then share one branch and one working set. `saveWork` commits both instances' rows under the first id, and `mergeBack` fails every time with "database is locked (retryable)", because two transactions on one file are prepared in turn. A crash-recovery loop that re-attaches its stored instances can hit this. Also reproduced in `lifecycle-misuse.test.ts`, "ISSUE: same file under two ids (resume: true)…".
- **Fix:** refuse attaching a canonical path that is already attached in the same workspace (`INVALID_ARGUMENT`, naming the other id).

### A-2 · A 0-byte file becomes a database
- **Status:** Fixed: empty files refused.
- **Repro:** `guard-merge-attach.test.ts`, "ISSUE A-2".
- **Observed:** an empty file (a failed copy, a placeholder) is opened, initialised as a DoltLite database with a `main` branch, and attached. README says the library only creates databases through `createDatabase`.
- **Fix:** in `canonicalizePath` or attach, refuse files of size 0 (`NOT_A_DOLTLITE_DATABASE`). Better still, check the file header before opening.

### L-1 · `destroy()` racing an attach
- **Status:** Fixed: destroy waits for in-flight attaches.
- **Repro:** `lifecycle-misuse.test.ts`, "ISSUE: an attachInstance in flight when destroy() starts survives the destroy".
- **Observed:** both calls resolve, but the instance being attached is still attached afterwards, with a live sandbox branch and an open connection. A caller that believes the workspace is gone leaks the branch and the file handle.
- **Fix:** `destroy` waits for in-flight attaches (track them in `attaching`) and then removes them too, or refuses to start while one is in flight.

### L-3 · Concurrent `destroy()` reports a false failure
- **Status:** Fixed: destroy calls run one after the other.
- **Repro:** `lifecycle-misuse.test.ts`, "ISSUE: two concurrent destroy(...)" (with and without `discard`).
- **Observed:** everything is deleted, yet the second call throws "1 of 1 sandbox branch(es) could not be deleted. Call destroy again to retry". Error handling that alerts or retries on that message acts on a failure that did not happen.
- **Fix:** serialise `destroy` per workspace (a second call awaits the first and returns its result), or skip instances already removed.

### D-2 · Large conflict resolution blocks the event loop
- **Status:** Documented (one native call; README).
- **Repro:** `values-attack.test.ts`, "ISSUE: resolving a large conflict blocks the event loop".
- **Observed:** resolving 30,001 conflicting rows took 4.6 s with no event-loop turn (a 5 ms timer never fired). 100k rows took 20.8 s with every file locked.
- **Fix:** document the cost in README; optionally resolve rows in chunks with `await` between them (the transaction stays open, so this is safe).

### D-3 · Unbounded `diff`
- **Status:** Fixed: default limit 100, patches paged.
- **Repro:** `values-attack.test.ts`, "ISSUE: diff… unbounded by default".
- **Observed:** `diff({ includeRows: true })` returned all 100,001 rows. `format: "patch"` ignores `limit` and is never paged (rss 78 → 294 MB). The agent view can call it.
- **Fix:** a default row limit like `previewMerge`'s 100, and a limit for patches.

### X-1 · Mapper `validate` runs inside `compose`
- **Status:** Fixed: validate runs in `diff` only.
- **Repro:** `mapper-attack.test.ts`, "ISSUE: validate also runs inside compose".
- **Observed:** a stored row that breaks a mapping's `validate` rule makes `compose` throw, so the data can never be loaded to be fixed. GUIDE 8.C says `validate` runs during `diff`.
- **Fix:** skip `validate` when taking the snapshot in `compose`, or document it and add an option.

### X-2 · `isoDate` and SQLite's datetime text
- **Status:** Fixed: zone-less text read as UTC.
- **Repro:** `mapper-attack.test.ts`, "ISSUE: isoDate reads SQLite's own datetime text…".
- **Observed:** `isoDate` reads `YYYY-MM-DD HH:MM:SS` (what SQLite's `datetime()` writes) as local time but date-only text as UTC. In Europe/Stockholm, 10:00 becomes 09:00Z, and the value changes on the next write.
- **Fix:** read zone-less text as UTC (SQLite's convention), or refuse it with `INVALID_VALUE`.

### H-1 · A rejecting async hints handler crashes the process
- **Status:** Fixed: rejections caught.
- **Repro:** `hints-errors-attack.test.ts`, "ISSUE: async conflict-risk handler that rejects".
- **Observed:** a synchronous throw is isolated, but an `async` handler that rejects becomes an unhandled rejection, which terminates a default Node process.
- **Fix:** call handlers as `Promise.resolve().then(() => h(hints)).catch(() => {})` in `src/hints/index.ts`.

## Low

### D-4 · Too few parameters
- **Status:** Fixed: parameter count checked.
- `values-attack.test.ts`. `executeInstance(id, "INSERT INTO t VALUES (?, ?)", [70])` writes NULL for the second column, and `[]` writes a row of NULLs. **Fix:** compare `params.length` with the statement's parameter count (`stmt` exposes it) and refuse a mismatch.

### D-5 · A Date or `{}` as the only parameter
- **Status:** Fixed: objects refused.
- `values-attack.test.ts`. The driver reads a single object as a named-parameter map, so `?` binds NULL and the row is written. **Fix:** refuse a lone non-plain object (Date, Map, class instance) and an empty object.

### X-3 · NaN keys
- **Status:** Fixed: NaN key counts as unset.
- `mapper-attack.test.ts`. A NaN key becomes an insert with `id = NaN`, stored as NULL (a fresh rowid). Two NaN keys give `DUPLICATE_ROW`. **Fix:** treat non-finite numbers as unset keys.

### H-2 · Leaked hints listeners
- **Status:** Fixed: unsubscribed on detach / destroy.
- `hints-errors-attack.test.ts`. Each `enableHints()` without `stop()` leaves a listener in the process-wide registry, even after `destroy`: 200 calls left 200 listeners. **Fix:** unsubscribe on `destroy`, or link the listener's lifetime to the workspace.

### L-4 · Operations on an empty workspace succeed silently
- **Status:** Documented (README: check `outcomes.length`).
- `lifecycle-misuse.test.ts`, "ISSUE: after destroy(), mergeBack / saveWork / syncFromSource succeed…". They return `[]`, and a zero-outcome `mergeBack` is easy to mistake for a successful publish. **Fix:** throw `INVALID_ARGUMENT` ("no instances attached") from `mergeBack`, `saveWork` and `syncFromSource` on an empty workspace, or document that callers must check the outcomes.

### L-5 · Concurrent attaches of one file
- **Status:** Fixed: mapped to `SANDBOX_EXISTS` (and A-1).
- `lifecycle-misuse.test.ts`, "ISSUE: two concurrent attaches of the same file…". The loser gets `ERR_SQLITE_ERROR` "branch already exists" instead of `SANDBOX_EXISTS`, because the existence check in `src/ops/attach.ts` runs before the file mutex is taken. **Fix:** check and create under the mutex, or map the error.

### C-2 · Event-loop freezes and file-wide locking
- **Status:** Documented (README concurrency).
- `concurrency-busy.test.ts` (C4 and C7 print the freeze times). Under contention the longest synchronous block measured about 200 ms, twice the 100 ms native busy slice. README only promises "never blocked for long", so this is a calibration note. Separately, while a peer holds a write lock on `main`, writes to the **sandboxes** of that file wait too (DoltLite has one writer per file, not per branch). **Fix:** README "Concurrency, locks and committer identity": state both.

### M-3 · Drop-column vs edit throws in preview
- **Status:** Fixed: reported as a schema conflict.
- `guard-merge-attach.test.ts`, "ISSUE M-3". DoltLite raises "column 'w' … was dropped on one branch and its value changed on the other" from `dolt_merge`. The engine treats it as a prepare failure, so `previewMerge` throws instead of returning a report, and GUIDE's `refusalOf` classifies it as "other". **Fix:** recognise this error and report it as a schema conflict on that table.

### M-4 · Keyless tables merge as bags
- **Status:** Documented (GUIDE §6 table).
- `guard-merge-attach.test.ts`, "documented: keyless tables…". Both sides inserting the identical row into a table without a primary key keeps two copies. This is correct for a bag, but GUIDE's line "identical inserts are clean" reads as if they collapse. **Fix:** say "on tables with a primary key" in GUIDE §6, and add the keyless case.

### A-3 · Raw error for non-database files
- **Status:** Fixed: `NOT_A_DOLTLITE_DATABASE`.
- `guard-merge-attach.test.ts`, "ISSUE A-3". Random bytes give `ERR_SQLITE_ERROR` "file is not a database" instead of `NOT_A_DOLTLITE_DATABASE`; a read-only file gives a raw "attempt to write a readonly database". **Fix:** map both in attach.

### A-4 · Maintenance can delete user branches
- **Status:** Documented (doc comment and README reworded).
- `guard-merge-attach.test.ts`, "ISSUE A-4". `deleteSandboxes(file, ["release-2026"], { prefix: "rel" })` deletes the user branch `release-2026`. The doc comment says "your own branches are never deleted by this function". Only the default branch is protected, by DoltLite. **Fix:** reword the promise ("only names that start with the prefix you pass"), or by default accept only names matching the generated form (prefix + 8 lowercase letters/digits) unless `customNames: true`.

### A-5 · `createDatabase` on a directory
- **Status:** Fixed: `INVALID_ARGUMENT` "is a folder".
- `guard-merge-attach.test.ts`, "ISSUE A-5". Refused safely, but with `FILE_EXISTS` "already exists". **Fix:** `INVALID_ARGUMENT` "is a directory".

### G-6 · `trusted_schema` doc mismatch
- **Status:** Documented (GUARD_DESIGN corrected).
- `docs/GUARD_DESIGN.md` says the backstop sets `trusted_schema=0`. `Conn.restoreSettings` restores the value read at open time, which is 1 on this driver. It is harmless today: DoltLite itself refuses `dolt_*` inside triggers and views ("unsafe use of …", pinned by a "held" test). **Fix:** force `trusted_schema = 0` (defence in depth) and make the doc match.

### D-6 · NaN, undefined, lone surrogates
- **Status:** Fixed for NaN / undefined; surrogates documented.
- `values-attack.test.ts`. NaN and `undefined` are stored as NULL without an error; a lone UTF-16 surrogate becomes U+FFFD. **Fix:** refuse NaN/undefined parameters, or document all three in README "Values and JSON".

### X-4 · RangeError comparing bigint and fraction
- **Status:** Fixed.
- `mapper-attack.test.ts`. `diff` and `merge` throw a raw `RangeError` when a bigint is compared with `1.5`. **Fix:** treat that as "not equal".

### X-5 · Unsafe-integer keys in two forms
- **Status:** Fixed.
- `mapper-attack.test.ts`. A key held as `9007199254740993n` in one place and as a number in another is treated as two rows (delete + insert). **Fix:** one canonical form for integer keys.

### X-6 · Composite keys in another order
- **Status:** Fixed.
- `mapper-attack.test.ts`. `merge` refuses two change sets whose composite keys list the same columns in a different order. **Fix:** compare key columns as sets.

### X-7 · `deserializeChangeSet` input checks
- **Status:** Fixed.
- `mapper-attack.test.ts`. Malformed input throws raw `TypeError`/`SyntaxError`; nested objects, stray tags and non-string `db`/`table` are accepted. There is no prototype pollution. **Fix:** validate the shape and throw `MapperError` `INVALID_VALUE`.

### E-1 · File paths reachable from the agent view
- **Status:** Fixed: `database_list` refused.
- `hints-errors-attack.test.ts`. `describe()`/`status()` in the agent view hide `filePath`, but `PRAGMA database_list` returns it. **Fix:** part of the G-1 allowlist (refuse `database_list` in the agent view), or drop the claim.

### E-2 · `JSON.stringify(LibraryError)`
- **Status:** Fixed: `toJSON`.
- `hints-errors-attack.test.ts`. Only `code` and `retryable` survive; the message is lost in structured logs. **Fix:** add `toJSON()` returning `{ name, code, message, instanceId, retryable }`.

### E-3 · Unbounded `busyTimeoutMs`
- **Status:** Fixed: capped at 2^31−1 ms.
- `hints-errors-attack.test.ts`. `1e12` is accepted, and `COMMIT` waits up to that long synchronously in the driver under contention. **Fix:** cap it (for example 10 minutes) or document it.

---

## What held up

These attacks were tried and the library behaved safely; the "held" tests in `test/adversarial/` keep it that way.

- **Guard:** the pragma lexer survives comments, quoting, schema qualifiers, `EXPLAIN [QUERY PLAN]` prefixes and whitespace tricks (it skips a superset of SQLite's whitespace, so it fails safe). `dolt_*` calls hidden in triggers, temp triggers and views are refused by DoltLite ("unsafe use of …"). Writes to `dolt_branches`, `dolt_tags` and `dolt_remotes` are refused by DoltLite. `load_extension` is not authorised; `readfile`/`writefile`/`sqlite_dbpage` do not exist; `dolt_*` names are reserved for TEMP views too. `schema_version` and `locking_mode = EXCLUSIVE` have no lasting effect. CHECK/FK bypasses through pragmas are caught at merge as constraint violations.
- **Merge:** schema conflicts (drop vs edit, the same table added twice with different columns), UNIQUE/CHECK/FK violations across sides and primary-key changes are reported, and `main`'s HEAD does not move. Renames keep the peer's edits. Row resolution handles generated columns. A deleted source branch makes `mergeBack` refuse cleanly without creating files.
- **Paths:** `@` in folders, file names, source branches and sandbox names opens the right file and branch. A differently cased path shares the mutex key. Maintenance cannot delete the default branch.
- **Values and mapper:** 64-bit bounds, `-0`, Infinity, NUL in text, emoji, empty and 10 MB blobs round-trip through save and merge. Object, Symbol and function parameters are refused. `previewMerge` caps rows at 100 (100k rows previewed in 0.9 s). `toSql` quotes hostile identifiers and binds every value. There is no prototype pollution through `deserializeChangeSet`. Change-set contradictions raise `ChangeSetConflictError` with db, table and key.
- **Crash and concurrency:** kill -9 at exact `mergeBack` points (after prepare, before the second commit, after the first commit), during a 3-million-row multi-statement execute, and during `saveWork`: files reopen, one resume finishes the merge with exactly one merge commit per file, outcomes are right, and an interrupted execute is all or nothing. Six processes calling `createDatabase` on one path give one winner and `FILE_EXISTS` for the rest. Fifty interleaved executes, queries and saves lose nothing and `query_only` never leaks. Two workspaces (one process) and two processes merging into one `main` both land; the same row lets exactly one through. Overlapping files attached in opposite orders do not deadlock. A peer holding the write lock past `busyTimeoutMs` makes calls fail retryably with nothing changed. A leaked workspace does not keep the process alive.
- **Errors and hints:** a synchronously throwing hints handler is isolated; `WorkspaceOperationError` and previews with blob or 64-bit rows serialise to JSON; an incompatible registry copy gives a clear error; wrong argument types give `INVALID_ARGUMENT`.
