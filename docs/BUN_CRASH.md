# Bun crashes inside `@dolthub/doltlite` (0.51.15, Windows x64)

Status: Bun is not supported. The `test:bun` script and `test/run-bun.mjs` named below have been removed; this document records what was measured with them. The reproduction in `docs/repro/` still uses the driver alone.

**Status: open, outside this library. Found in Phase 6. Node is not affected.**

## What happens
Under Bun 1.4.5 on Windows 11 x64, the native addon `doltlite.node` segfaults at random after a number of connection open/close cycles:

```
panic(main thread): Segmentation fault at address 0x...
oh no: Bun has crashed. This indicates a bug in Bun, not your code.
```

Every stack frame in the report is inside `doltlite.node`.

## Reproduction without this library
`docs/repro/bun-open-close-crash.cjs` uses only `@dolthub/doltlite`: it opens a connection to a small DoltLite file, runs one `SELECT`, closes it, and yields to the event loop, 3000 times.

```
bun docs/repro/bun-open-close-crash.cjs 0 3000
```

Observed (6 runs each, `tick` = yield to the event loop between cycles):

| Variant | Bun | Node 24 |
|---|---|---|
| open, one SELECT, close, `tick` | crashed 2 of 6 and 5 of 5 in two batches | 0 crashes in 24 000 cycles (other script, same pattern) |
| open and close only, no statement | crashed 1 of 5 | not crashed |
| open and never close (connections kept referenced) | crashed 1 of 5 | not tested |
| bare path, no `@branch` | crashed 3 of 4 | not crashed |
| `Bun.gc(true)` every cycle / every 10 / every 50 cycles | crashed 6/6, 1/6, 6/6 | n/a |

Forcing garbage collection does not cure it, closing connections is not required to trigger it, and the branch syntax is not involved. The crash is probabilistic and its odds grow with the number of connections opened in one process.

## Effect on this project
- The library only opens and closes connections the way any user would (attach, merge connections, hints readers). Nothing in it is unusual for the driver.
- The test suite opens thousands of connections. `bun test` runs all files in one process, and crashed in about one run of three. `test/run-bun.mjs` (the `test:bun` script) runs one `bun test` process per file, the same isolation Vitest gives with `pool: "forks"`. That lowers the odds but does not remove them. Measured at the end of Phase 9 (25 test files, about 430 tests): of 5 full `npm run test:bun` runs only 1 completed without a crash; the others lost 1, 2, 1 and 3 files (the heaviest integration files). Not one assertion failed in any run: every file that did not crash passed, with the same results as Node.
- Every test file passes on Bun when it does not crash (384 tests), and all results are identical to Node.
- No test is retried or skipped to hide this.

## What would fix it
A fix in `@dolthub/doltlite` (or Bun). `src/database.cpp` and `src/statement.cpp` handle connection and statement lifetimes with finalizers and `sqlite3_close_v2`; the crash may be in that lifecycle under Bun's N-API implementation. This is for the driver authors. Until then, treat Bun support as unreliable for long-running processes that open many connections.

## Decision for the owner
Listed in the final report: whether to keep Bun as a supported runtime, wait for a driver fix, or restrict the documented Bun support. The library code needs no change either way.
