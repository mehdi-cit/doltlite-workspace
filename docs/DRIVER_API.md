# Driver API: `@dolthub/doltlite` 0.51.15

Evidence: `node_modules/@dolthub/doltlite/{package.json,index.d.ts,index.js,src/database.cpp}`, and runtime inspection of the prototypes on Node 24.22.1 and Bun 1.4.5 (identical on both). 0.51.15 is the latest published version (`npm view`); no published version has `setAuthorizer`.

## Package
- CommonJS (`"type": "commonjs"`), `main: index.js`, `types: index.d.ts`. Exports exactly: `DatabaseSync`, `StatementSync`, `binPath` (`index.js:53`).
- `engines.node >= 18.0.0` (package.json). No `engines.bun` declared.
- The `win32-x64` prebuilt addon and CLI ship in the tarball (`prebuilds/win32-x64/doltlite.node`, `doltlite.exe`). `npm install` needed no compiler. npm warned that the install script is not yet in an allowScripts list; the script only reports "using prebuilt addon", so this is harmless.
- Importing from ESM works with `createRequire` (used in `test/support/driver.ts`).

## Opening a database
- `new DatabaseSync(path, options?)`; `options` = `{ open?: boolean, readOnly?: boolean }` (`index.d.ts:84-89`). No timeout option, no big-int option, no URI option in the typings.
- `<file>@<branch>` as `path` opens that branch (observed; documented in cli.md and refs.md).
- Also `open(path)`, `close()`, `location()`, `isOpen`.

## Statement API (`StatementSync`)
- `run(...params)` returns `{ changes, lastInsertRowid }` (typed `number`, big-int mode off).
- `get(...params)`, `all(...params)`, `iterate(...params)`.
- `columns()` returns `{ name, column, table, database, type }[]`. Empty list for non-row statements still to confirm (P10/P16).
- `setReadBigInts(bool)`, `setReturnArrays(bool)`, `setAllowBareNamedParameters`, `setAllowUnknownNamedParameters`.
- `sourceSQL` exists (`index.d.ts:111`). Observed: `prepare("select 1 a; select 2").sourceSQL === "select 1 a;"`, so the remainder-based statement counting of D34 is possible. `expandedSQL` also exists.
- Parameters: positional `?` from rest arguments; named parameters via an object (node:sqlite style).

## Connection API (`DatabaseSync`)
- `exec(sql)`, `prepare(sql)`, `close()`, `createFunction(name, fn)`.
- **The transaction flag is `inTransaction`** (getter), not `isTransaction`. The adapter will map it. Observed `true` after `BEGIN IMMEDIATE`.
- Convenience methods `doltCommit`, `doltBranch`, `doltCheckout`, `doltMerge`, and so on exist. The library does not use them (spec: SQL functions only).
- **`setAuthorizer` does NOT exist.** `typeof db.setAuthorizer` is `"undefined"` on Node and Bun, and no authorizer constants (`SQLITE_OK`, `SQLITE_DENY`, `SQLITE_FUNCTION`, ...) are exported. Complete prototype member list: exec, prepare, close, open, location, createFunction, isOpen, inTransaction, doltCommit, doltBranch, doltCheckout, doltMerge, doltReset, doltStatus, doltLog, doltBranches, doltActiveBranch, doltAdd, doltDiff, doltHashOf, doltVersion, doltTag, doltTags, doltHistoryOf, doltBlameOf, doltCherryPick, doltRevert. `src/database.cpp:420-447` registers exactly these, and `grep -i authoriz` over `src/`, `index.d.ts` and the README finds nothing. Resolution: `GUARD_DESIGN.md` (bytecode guard).
- **Extra facts used by the guard:** `EXPLAIN <sql>` returns rows `{addr, opcode, p1..p5, p4, comment}`; function calls are `Function` opcodes with `p4 = "name(argc)"`. PRAGMA assignments run at prepare time. See `PROBE_RESULTS.md` P02a to P02f.

## Error shape
- Errors are `Error` objects with own properties `code` (always `"ERR_SQLITE_ERROR"`), `errcode` (SQLite result code, number), `errstr` (SQLite's text for the code), `operation` (for example `"prepare"`), plus `message` (the engine text).
- Busy snapshot (same-branch peer commit): `errcode: 517`, message `database is locked` (P12).
- Busy: `errcode: 5`, `errstr: "database is locked"`, `message: "database is locked"`. Observed with a peer holding `BEGIN IMMEDIATE`.
- Retry classification must therefore use `errcode` (5 = BUSY), not `code`. The extended code IS exposed through `errcode` (517 for busy-snapshot).
- Generic error example: `errcode: 1`, `errstr: "SQL logic error"`, `message: "no such function: nosuchfn"`, `operation: "prepare"`.

## `binPath()`
Returns the absolute path of the bundled CLI (`doltlite.exe` on Windows). Not yet used (needed only for `createStockSqliteDb`).

## Typings vs reality
- `DoltCommit` in `index.d.ts` declares a `parents` field. The SQL table `dolt_log` has only `commit_hash, committer, email, date, message`; parentage is in `dolt_commit_ancestors` (dolt_log.md). The library uses SQL only, so this does not matter.
- `RunResult.lastInsertRowid` is typed `number` only.

## Engine floors (provisional)
- Node `>=22.12.0` (PROMPT 5.3). The driver itself allows `>=18`.
- Bun is not supported, because the driver can crash it ([BUN_CRASH.md](BUN_CRASH.md)).
- Peer dependency pinned to `0.51.15`, the only version tested.
