# GUIDE-GAPS: what `GUIDE.md` did not say (or said differently) while building this example

Sources used: `GUIDE.md` and `sophisticated-example-plan.md` (the plan, since removed; `git show 754bbdf:sophisticated-example-plan.md`) only. Nothing in `src/`, `dist/`, `node_modules/`, other tests or examples, `README.md`, `docs/`, `design/` was opened. Everything below was found by a compiler error, a test, or a printed result.

**Verdict:** no gap blocked the work, and no claim of the guide turned out to be wrong in behavior. Both milestones were built from the guide alone. The gaps are small (types, one plan inconsistency, a few "the guide is silent, my guess held" items). They are ordered by how much time they cost or could cost someone else.

## Gaps

### G1. Callback-style mappings: may I call a converter's `read`/`write` myself? (plan 14.4, GUIDE 8.C "Converters")
- **Needed:** graph A is callback style (`fromRow`/`toRows`), yet plan 14.4 wants `enumOf`, `isoDate`, `nullable(isoDate)`, `nullable(exactInteger)` there. The guide shows converters only through `field(column, converter)`; it says "each is `{ read(columnValue), write(propertyValue) }`" but never says to call them by hand inside `fromRow`/`toRows`.
- **Expected in:** 8.C, "Callback style" or "Converters".
- **Assumed:** `conv.read(row.x)` and `conv.write(obj.x)` can be called directly, including `nullable(c).write(null)` (returns `null`).
- **Held:** yes. Round trips and the exact-bigint / BLOB checks pass.

### G2. Reaching a *reference* object that no parent holds (plan 5 "Graph A's lines point at graph A's own reference `Item` objects")
- **Needed:** a new line in order 1 for item 25, a re-point of order 2's line to item 30. `compose` returns roots only and a `reference: true` entity is reachable only through the objects that hold it; item 25/30 were held by no line.
- **Expected in:** 8.C ("`compose` returns only root objects ... build your own index"). The guide says to index "from the objects or rows you have", but a reference object that nobody holds cannot be indexed from objects.
- **Assumed:** use graph B's owned `Item` object (the mapper compares rows, not identity: GUIDE 8.C "an object may appear in several graphs"). For the one new line plan 5 *requires* B's object anyway.
- **Held:** yes, no difference in the written rows. The plan wording "graph A's own reference Item objects" cannot be followed literally for items no line holds.

### G3. `ChangeSetConflictError.table` content (plan 14.5, GUIDE 8.C "Errors")
- **Needed:** "the app prints the table and key".
- **Guide says:** the error has `table` and `key`. It does not say whether `table` is a name or `{ db, table }`.
- **Observed:** `table` is the plain table name (`"items"`), without the database. Printed as `"items" {"id":10}`.
- **Assumed / impact:** I print the value as it comes. Two databases with a same-named table would be ambiguous in that message.

### G4. Typing of results (GUIDE 4 "Result shapes")
- `InstanceStatus` identifies the instance with `id` (inherits `InstanceInfo`), while `InstanceDiff` and `InstanceLog` use `instanceId`. The guide lists both field names but never points out the difference. I first wrote `status.instanceId` (compiler error TS2339), then used `id`.
- `InstanceLog.commits` is typed `unknown[]` although the guide documents `{ commit_hash, committer, email, date, message }`. I cast to `{ message: string }[]`.
- **Impact:** two compile errors, no runtime impact.

### G5. After a hard kill, can the same sandbox be resumed, and how do I know a step half-finished? (plan 14.1, GUIDE 7.4)
- **Needed:** `process.exit(3)` right after a state, then a restart in a new process.
- **Guide:** says sandboxes live in the file and survive a crash, and that `attachInstance(..., { resume: true })` follows `SANDBOX_EXISTS`. It says nothing about stale `.<name>.db-lock` sidecars after a kill, and nothing about how to detect that a crash happened *inside* a step (after `syncFromSource`, before `saveWork`).
- **Assumed:** (a) a restart is fine after a kill (observed on Windows: yes, the restart attached, resumed and merged; I did not check whether a sidecar file was left behind). (b) `status()` shows `behindSource === 0` once a sync happened and the sandbox is not saved, so "decisions stored in the job record, step state not reached, `behindSource === 0`" identifies the in-step crash; if `behindSource > 0` the step starts again from the sync.
- **Held:** yes (3 crash/resume tests pass, including the in-step crash). Worth adding to 7.4: a step-recovery hint and the lock-file note.

### G6. Hints: when is `sandbox-overlap` observable? (plan 14.2, GUIDE 13)
- **Needed:** a test that records a `sandbox-overlap` hint for `inventory`.
- **Guide:** says events are asynchronous and a hint exists only while the other sandbox exists; a colleague that saves and merges immediately can come and go between two events.
- **Assumed:** call `await hints.conflictHints()` explicitly between the colleague's `saveWork` and `mergeBack` (a seam in `colleague.ts`). The `source-moved` hints come from the standalone colleague's commits (burst 1) and show up in `conflictHints()` without `watch`, as the guide says.
- **Held:** yes. Only table-level `sandbox-overlap` appears for `inventory.items` (the app never touches item 17's row), which is what the guide predicts.

### G7. Plan 14.3 vs. PRIMARY KEY of `schema_version` (**plan issue**, see below)

### G8. Small things I had to guess and that held
- `previewSync({ includeRows: true })` can be called while a source is dirty and while constraint violations exist; it returns `clean: false` and counts (no throw). The guide says a dirty source does not stop a sync; it does not say the preview also works with a violation.
- `mergeBack({ resolutions: { inventory: { tables: { items: { rows: [...] } } } } })` works without `default` (the guide's example has one).
- `ctx.ref("item", ...)` works for an entity that is an *owned root of the same mapping* (graph B's `level` reads `item`), not only for `reference: true` entities.
- A `link` entity needs neither `fields` nor `create`.
- `order()` accepts mappings whose tables are not in the change set, and a mapping used only for an import is a legitimate member of the `mappings` list.
- `SELECT dolt_hashof_table(?)` takes a bound parameter (the guide shows a literal).
- `refusalOf` order (constraints before conflicts) is right: the merge that had both a UNIQUE clash and data conflicts was refused as `constraints`; the conflicts were reported only after the clash was fixed.
- The guide's `const [{ v }] = ... as { v: number }[]` migration snippet does not compile with `noUncheckedIndexedAccess` (this repository's setting; the guide's own `tsconfig` does not enable it). I wrote `?.v ?? 1`.

## Plan issues

### P1. Plan 14.3, schema conflict variant: "recording `(2, 'note taken by another definition; using line_note')`"
- The migration already inserted `(2, 'v2')` into `schema_version` in the same string and merged it (together with the undo of `note`). Inserting another `(2, ...)` violates the primary key.
- **Proof:** `v INTEGER PRIMARY KEY` per plan 14.3.
- **What I did:** `UPDATE schema_version SET note = 'note taken by another definition; using line_note' WHERE v = 2`. The test checks the final row `(2, 'note taken by another definition; using line_note')`.

### P2. Plan 14.1: crash states have no point *inside* a step
- The plan's `--crash-after <state>` values are the job states; the in-step crash ("after `syncFromSource` but before its `saveWork`") cannot be provoked with them.
- **What I did:** added the extra value `after-sync` (a checkpoint inside the conflict step). It is accepted only as `--crash-after after-sync`; unknown values exit with code 2.

### P3. Plan 10 test 3 / plan 9 "no `ws-` branch": migration merge commit
- With milestone 2 the migration workspace itself leaves a `Merge ws-… into main` commit on every `main`. A check "no merge commit of the app landed" must name the job's sandbox (`Merge ws-soph-0001%`), not any `ws-` merge. Also `inventory` always has `staging` besides `main`.
- No expected value was changed; the assertions say what they check.

## Things I could not verify
- `--interactive` (the console resolver) was written but never run: it needs a terminal.
- `WorkspaceOperationError.partial === true` cannot be provoked through the public API (as the plan says): the loop code path (stop, keep sandboxes, print "run again") was reviewed, not executed.
- Node 22.12 with `--experimental-strip-types`: no Node 22 binary is installed on this machine (only Node 24.x, found through `where node` and the `nvm` folder). The run with `--experimental-strip-types` on Node 24 works; that is not the same evidence.

## Reading rules
Followed. One command, `ls test/examples 2>/dev/null | head -0`, listed a directory outside the allowed list but its output was discarded by `head -0` and I saw nothing from it (no file name entered the session). Nothing else outside the allowed list was opened, listed, searched or grepped. The harness's own context message showed `git status` names (`design/`, `.serena/`, `PROMPT.md`); none of those were opened.

## Resolved since
- G2: `compose` now returns `lookup(entity, key)` and `objectsOf(entity)`; the example reaches items 25 and 30 with `g.a.lookup("item", { id })`.
- G3: `ChangeSetConflictError` now has `db` besides `table` and `key`; the example prints `db.table`.
- G4: `InstanceInfo` has `instanceId` (same value as `id`) and `InstanceLog.commits` is typed `LogCommit[]`.
- G5, G6, G8: addressed in `GUIDE.md`.
- P1, P2, P3: addressed in the plan (commit 5f3ae1e).
