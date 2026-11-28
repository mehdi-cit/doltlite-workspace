# Probe results

Environment: Windows 11 x64, Node 24.22.1, Bun 1.4.5, `@dolthub/doltlite` 0.51.15. Phase 0 stopped after the four GATE probes because P02 failed (see `STOP_REPORT.md`). P05 to P23 are not written yet.

| Probe | Node | Bun | Matches docs |
|---|---|---|---|
| P01 GATE | pass | pass | yes |
| P02 GATE | **FAIL** | **FAIL** | no |
| P03 GATE | pass | pass | yes |
| P04 GATE | pass | pass | yes |

## P01 GATE: `dolt_merge('--no-ff','--no-commit', ?)` inside `BEGIN IMMEDIATE`
- Ran (`test/probes/p01-p04-gates.test.ts`): source `main`, branch `ws-a`. Case 1 (fast-forwardable): `ws-a` has one extra commit, `main` unchanged. Case 2 (diverged): both have a commit on different rows. On `main`: read `dolt_hashof('HEAD')`, `BEGIN IMMEDIATE`, `SELECT dolt_merge('--no-ff','--no-commit',?)` with `'ws-a'` bound.
- Observed: no error; `inTransaction` still true; `dolt_hashof('HEAD')` unchanged in both cases (HEAD does not move even when a fast-forward is possible); the merged row is visible inside the transaction. `dolt_add('-A')` then `dolt_commit('-m', ?)` returned a 40-hex hash equal to the new `HEAD`; the follow-up `COMMIT` succeeded; `dolt_commit_ancestors` shows two parents for that commit.
- Matches docs: yes. dolt_merge.md says `--no-commit` alone lets a fast-forward advance HEAD; with `--no-ff` HEAD stays put, which resolves the open question of D27.

## P02 GATE: `setAuthorizer`
- Ran: `typeof db.setAuthorizer` on a `DatabaseSync`; also a full prototype listing and a source grep (see `DRIVER_API.md`).
- Observed: `undefined` on Node and Bun. The probe asserts `"function"` and fails. The remaining P02 checks (authorizer called for `SQLITE_FUNCTION`, deny at prepare, ATTACH/BEGIN/SAVEPOINT/PRAGMA/nonlocal writes) cannot run.
- Matches docs: no. `sqlite-compatibility.md` describes `sqlite3_set_authorizer` at the C level only. `bindings.md` calls the Node package "a drop-in for `node:sqlite`" and names `setAuthorizer` only as unimplemented in PHP.

## P03 GATE: `BEGIN IMMEDIATE` takes the write lock at once
- Ran: connection A on `main` runs `BEGIN IMMEDIATE`; connection B on `<file>@ws-a` (busy_timeout 20 ms) runs an `INSERT`.
- Observed: B fails with `errcode 5` ("database is locked") in well under 1 s; after A's `ROLLBACK`, B's insert succeeds.
- Matches docs: yes.

## P04 GATE: rollback of a prepared conflicting merge
- Ran: both branches edit row 1 differently. On `main`: `BEGIN IMMEDIATE`; the merge (`--no-ff --no-commit`) throws a message containing "conflict" with the transaction still open and `dolt_conflicts` holding 1 row; then `ROLLBACK`.
- Observed after `ROLLBACK`: `dolt_hashof('HEAD')` and `dolt_hashof_db('WORKING')` unchanged; `dolt_conflicts` and `dolt_constraint_violations` empty; `dolt_branches.dirty = 0`; the row keeps the `main` value.
- Matches docs: yes. This also covers the first half of P05.
