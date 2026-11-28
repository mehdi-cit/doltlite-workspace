# Execution guard without `setAuthorizer` (replaces the authorizer in spec 3.5, D26, D39)

Why: `@dolthub/doltlite` 0.51.15 has no `setAuthorizer` (DEVIATIONS 1, `PROBE_RESULTS.md` P02). The user chose option 2 of the stop report ("redesign the guard around what the driver can do"). The first variant I recommended, shadowing the commands with `createFunction`, does not work (P02e). The guard below inspects SQLite's own compiled bytecode instead of text. Same behavior as spec 3.5 and the same error codes. Implemented in `src/internal/guard.ts` (pure decision functions) and used by `Conn` when it runs caller SQL.

## Rules, applied to each caller statement before it runs

1. **Lexical pragma check, before anything is prepared** (P02c: assignments apply at prepare time). Skip whitespace, `;`, `--` and `/* */` comments at the start of the statement. If the first keyword is `PRAGMA`, or `EXPLAIN [QUERY PLAN]` followed by `PRAGMA`: read the optional schema qualifier and the pragma name (quoted forms `"x"`, `[x]`, `` `x` ``, `'x'` unquoted). If the name (case-insensitive) is `query_only`, `busy_timeout`, `trusted_schema` or `writable_schema` and the statement is anything other than the bare read `PRAGMA name` (no `=`, no `(`), refuse with `NOT_ALLOWED_IN_WORKSPACE`. Anything the lexer cannot classify is refused (fail closed). Reading any pragma is allowed.
2. **Bytecode check** on `EXPLAIN <statement>` (never executes, P02a):
   - a `Function`/`PureFunc` opcode whose name starts with `dolt_` and is not in `WORKSPACE_ALLOWED_DOLT_FUNCTIONS` -> `NOT_ALLOWED_IN_WORKSPACE` naming the function (so future `dolt_*` functions are refused by default);
   - `sqlite_attach` or `sqlite_detach` -> `NOT_ALLOWED_IN_WORKSPACE`;
   - an `AutoCommit` or `Savepoint` opcode (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT, RELEASE, ROLLBACK TO) -> `TRANSACTION_CONTROL_NOT_ALLOWED`. No keyword matching, so `CREATE TRIGGER ... BEGIN ... END` is fine.
3. **Guarded tables** (`dolt_nonlocal_tables`, `dolt_workspace_<t>`, `dolt_conflicts_<t>`, `dolt_constraint_violations_<t>`). Virtual-table writes do not name the table in the bytecode (P02d), so: if the ASCII-lowercased statement text contains `dolt_nonlocal_tables`, `dolt_workspace_`, `dolt_conflicts_` or `dolt_constraint_violations_` **and** the bytecode contains `VUpdate`, `ParseSchema` or `Program`, refuse with `NOT_ALLOWED_IN_WORKSPACE`. This is a deny rule that cannot be bypassed by quoting or case: an identifier naming such a table must contain the contiguous text. `ParseSchema` covers creating a view or trigger over them. Plain reads of these tables stay allowed. `dolt_docs`, `dolt_ignore`, `dolt_tests` are not in the list and stay writable.
4. **Multi-statement `execute`:** each statement is vetted (rules 1 to 3) immediately before it runs, inside the `BEGIN IMMEDIATE` transaction. A refusal rolls back the whole call. (Vetting all statements up front is impossible: a later statement may need a table an earlier one creates.)
5. **`query`/`queryInstance`:** exactly one statement (remainder check through `sourceSQL`, P10) plus `query_only=1`, as before.

## Backstops after every caller job (in `finally`, guard stays on)
- Re-assert the library's pragmas: `query_only` (to the value the job type requires), `busy_timeout` (the native slice), `trusted_schema=0`, `writable_schema=0`.
- `active_branch()` must still be the sandbox (spec 6.1); otherwise reconnect and throw.
- `SELECT count(*) FROM dolt_nonlocal_tables` must be 0 for `execute`; otherwise `ROLLBACK` (the call is still inside its transaction) and throw `NOT_ALLOWED_IN_WORKSPACE`.

## Driver capability check (replaces `UNSUPPORTED_DRIVER` on missing `setAuthorizer`)
On the first attach the adapter runs `EXPLAIN SELECT dolt_hashof('HEAD')` and requires a `Function` opcode whose `p4` starts with `dolt_hashof`. If not, `UNSUPPORTED_DRIVER` (so a driver that changes its bytecode or EXPLAIN output cannot silently disable the guard). Spec 2 wording "new Workspace(...) throws" becomes "the first attach throws", because a connection is needed to check.

## Known limits (documented)
- A pragma assignment that somehow passes the lexer is undone by the backstop after a single-statement call; inside a multi-statement call it could affect later statements of that same call. The lexer is conservative to make this unreachable in practice.
- `VACUUM INTO '<path>'` writes another file. The authorizer design did not cover it either (SQLite has no authorizer action for VACUUM); not addressed in v1.
- Statements are prepared twice (EXPLAIN, then the real statement). Cost is small.
- Tests: unit tests for rules 1 to 3 on recorded EXPLAIN rows and lexer cases (Phase 1), integration tests on a real connection (Phase 1/3), scenario S07 (Phase 7), traceability for spec test 28.
