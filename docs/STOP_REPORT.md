# STOP REPORT: Probe P02 (GATE) failed: the driver has no `setAuthorizer`

> **RESOLVED.** The user chose option 2 (redesign the guard). Probing showed the `createFunction` variant 2(b) does not work (the built-in still runs, P02e), so the guard was built on `EXPLAIN` bytecode inspection instead of a text scan: see `docs/GUARD_DESIGN.md`, `docs/PROBE_RESULTS.md` (P02a to P02f) and `docs/DEVIATIONS.md` item 1. This file is kept as history.

PROMPT.md section 4: "Probe P2 fails: the driver has no `setAuthorizer`, or the authorizer is not called for `dolt_*` functions. The execution guard depends on it (spec test 28, D26)."

## What I ran
- `npm install --save-dev --save-exact @dolthub/doltlite@0.51.15`. This is the latest release: `npm view @dolthub/doltlite versions` lists 0.51.2 to 0.51.15 and the `latest` dist-tag is 0.51.15.
- A Node script listing `Object.getOwnPropertyNames(DatabaseSync.prototype)` (output in `docs/DRIVER_API.md`), and the same script under Bun 1.4.5.
- `grep -rn -i authoriz` over `node_modules/@dolthub/doltlite/src`, `index.d.ts` and `README.md`: no matches. `src/database.cpp:420-447` lists every registered method.
- Probe `[P02]` in `test/probes/p01-p04-gates.test.ts`: `expect(typeof db.setAuthorizer).toBe("function")`.

## What I expected
Spec section 2 ("The driver must provide `setAuthorizer`"), D26, test 28, and `sqlite-compatibility.md` line 44 (an authorizer sees `dolt_*` calls as `SQLITE_FUNCTION`). D26 says: "If test 28 fails for the current driver release, this decision goes back to the owner before the build continues."

## What happened
`typeof db.setAuthorizer` is `"undefined"` on Node 24.22.1 and on Bun 1.4.5, so the probe fails on both. No authorizer constants are exported either. The other three gates (P01, P03, P04) pass on both runtimes (see `PROBE_RESULTS.md`).

## Options
1. **Get `setAuthorizer` added to `@dolthub/doltlite`.** The addon source is small (`src/database.cpp`, N-API), and wrapping `sqlite3_set_authorizer` plus exporting the constants is a small patch. Building it needs a C++ toolchain and `node-gyp`, which PROMPT 5.5 says not to install here, and the library would then depend on a driver version that is not released yet. This is the cleanest for the guard and the slowest.
2. **Redesign the guard (D26/D39) around what the current driver can do.** Every variant is weaker than an authorizer:
   - (a) Scan the prepared statement's `sourceSQL` for `dolt_` identifiers and refuse by text. This has the comment, quoting and string-literal bypass risks that D26 was written to avoid.
   - (b) Shadow the `dolt_*` command functions with `createFunction` overrides on guarded connections. I have not probed whether `createFunction` can override built-in native commands, and the library's own internal use would need a per-connection toggle.
   - (c) Do not offer arbitrary caller SQL for writes; offer structured writes only. This is a large API change.
3. **Ship without the execution guard** and document that `execute` on a workspace is unrestricted. This breaks D26, D39, scenario S07, spec test 28 and PROMPT rule 3.1, so I do not recommend it.

My recommendation is option 1 if the driver authors can add it, or if you approve a locally patched driver build for development. Otherwise option 2(b), after a probe of whether `createFunction` can shadow the built-ins, because it keeps an enforcement point inside SQLite instead of a text filter. Both change the design, so the decision is yours.

## State of the work
Done: project scaffold, exactly pinned dev dependencies, `test/support/{t,tmp,wait,driver,fixtures,inspect}.ts` (`t.ts` verified on Node and Bun), `docs/DRIVER_API.md`, the four gate probes (P01, P03, P04 pass; P02 fails), `docs/PROBE_RESULTS.md`, `docs/DEVIATIONS.md`.
Not done: P05 to P23, `peer-process.mjs`, `createStockSqliteDb`, `TRACEABILITY.md`, and everything from Phase 1 on.
