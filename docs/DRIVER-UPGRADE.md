# Upgrading `@dolthub/doltlite`

The library accepts exactly one driver version. Its guard, its busy handling, its non-database check and its crash warnings depend on how that version behaves. Go through every step for a new version. Commands run from the repository root. `<old>` is the pinned version (0.51.15 when this was written), `<new>` the candidate.

Keep the upgrade only if every step passes. Otherwise undo it: `git checkout -- package.json package-lock.json`, then `npm install`.

## 1. Before installing

- [ ] Start from a clean working tree.
- [ ] Read the release notes from `<old>` to `<new>`: <https://github.com/dolthub/doltlite/releases>. Look for changes to `EXPLAIN` output, locking and busy handling, merge and conflicts, the file format, and durability.
- [ ] Measure the busy freeze with `<old>` on the machine you will use for `<new>` (step 4), so that the two can be compared.

## 2. Install the candidate

- [ ] `npm install --save-exact --save-dev @dolthub/doltlite@<new>`

This changes `devDependencies` and `package-lock.json`. Leave `peerDependencies` until step 7. Until then two checks fail for that reason alone: the version pin test in `test/unit/public-api.test.ts`, and `npm run test:smoke` (npm refuses the peer conflict).

## 3. Behaviour probes and tests

- [ ] `npx vitest run test/probes`
- [ ] `git diff docs/probe-observations`. Commit hashes and timings differ in every run. Understand every other difference.
- [ ] `git checkout -- docs/probe-observations`
- [ ] `npm run typecheck` and `npx vitest run`. Expected failure: the pin test of step 2, nothing else. Then `git checkout -- docs/probe-observations` again.

## 4. Busy freeze (ISSUE C-8)

- [ ] `npm run build`
- [ ] `node scripts/probe-busy-freeze.mjs`

The script holds the write lock in a second process and times the longest event-loop gap during `mergeBack()`: 15 rounds idle, then 15 rounds with half of the cores busy. It takes about a minute.

Measured with 0.51.15 and `NATIVE_BUSY_SLICE_MS` 50 (Windows 11, Node 24.22.3, 8 cores, busy timeout 1500 ms, two runs):

| | worst gap | median of the worst gaps |
|---|---|---|
| idle | 147 and 156 ms | 145 and 146 ms |
| 4 busy threads | 143 and 168 ms | 135 ms in both |

- [ ] Change `NATIVE_BUSY_SLICE_MS` in `src/internal/busy.ts` only with measurements, and update its comment with them.

## 5. File header and non-database files

`assertDatabaseFile` (`src/adapter/doltlite-adapter.ts`) accepts a file that starts with `CTLD` without opening it.

- [ ] Print the header of a new database. Expected: `CTLD`.

  ```sh
  node -e "const fs=require('fs'),os=require('os'),p=require('path');const d=fs.mkdtempSync(p.join(os.tmpdir(),'hdr-'));const f=p.join(d,'a.db');const {DatabaseSync}=require('@dolthub/doltlite');const db=new DatabaseSync(f);db.exec('CREATE TABLE t(a)');db.close();console.log(fs.readFileSync(f).subarray(0,4).toString('latin1'));fs.rmSync(d,{recursive:true,force:true})"
  ```

  If it differs, the library still works, because it then checks the file with a read-only open. That costs one more open per connection: update the fast path.
- [ ] `npx vitest run test/integration/not-a-database.test.ts`

## 6. The two known crashes

Background: `test-drive/DRIVER-CRASH.md`. Record the result for `<new>` there.

### 6.1 Rare crash when a file is opened on Windows ([dolthub/doltlite#6630](https://github.com/dolthub/doltlite/issues/6630))

The crash is rare (about one in several thousand cycles), so a run without a crash proves nothing.

- [ ] Compare the source at the tag of `<new>`: `chunkStoreDupFilenameDoubleNul` in `src/chunk_store.c`, and the `sqlite3_uri_boolean(zName` calls in `src/os_win.c`. It is fixed if the VFS no longer makes such calls on a name without four zero bytes in front (for example, the name is built with `sqlite3_create_filename()`).
- [ ] Optional, Windows only, needs Python and a built `dist/`: check the calls in the running driver.

  ```powershell
  python test-drive/v-uri-calls.py 1 (Get-Command node).Source test-drive/v-loop.mjs
  ```

  Each output line is a call count, a file name, a parameter, `safe` or `UNSAFE`, and a return address. With 0.51.15 the `exclusive` and `psow` calls are `UNSAFE`. The constants `RVA` and the expected bytes in the script belong to the 0.51.15 build. With another build the script stops with an `AssertionError`: find the new address of `sqlite3_uri_parameter`'s backward walk in the new `doltlite.node` and update both, or rely on the source comparison.

### 6.2 Tables named `stat` or `summary` ([dolthub/doltlite#6631](https://github.com/dolthub/doltlite/issues/6631))

- [ ] Run the script from the report, taken from `test-drive/upstream/issue-2-diff-stat.md`:

  ```powershell
  $d = Join-Path $env:TEMP ("dlw-6631-" + [guid]::NewGuid()); New-Item -ItemType Directory $d | Out-Null
  node -e "const fs=require('fs');fs.writeFileSync(process.argv[1],/\x60{3}js\r?\n([\s\S]*?)\x60{3}/.exec(fs.readFileSync('test-drive/upstream/issue-2-diff-stat.md','utf8'))[1])" "$d\repro.cjs"
  $env:NODE_PATH = "$PWD\node_modules"
  foreach ($t in "stat", "summary", "other") { node "$d\repro.cjs" $t; "$t exit=$LASTEXITCODE" }
  Remove-Item Env:NODE_PATH; Remove-Item -Recurse -Force $d
  ```

  With 0.51.15, `other` prints `survived`; `stat` and `summary` crash before that line. Fixed means that all three print `survived`. The script leaves small `stat-*` folders in the temp folder.

If it is fixed, the win32 test "a real crash of the driver" in `test/adversarial/isolated-crash.test.ts` fails from now on: see step 9.

## 7. Replace the pin

Only after steps 3 to 6 are understood. Replace the version, do not widen it to a range.

- [ ] `peerDependencies` in `package.json`: `<new>` (`devDependencies` already has it).
- [ ] `npm install`, so that `package-lock.json` has `<new>` in both places.
- [ ] `VERIFIED_DRIVER_VERSION` in `src/internal/guard.ts`.
- [ ] Documents that name the version:
  - `README.md`: Caveats, Install, Driver versions, and a new entry in "What's new" (keep older entries as history);
  - `GUIDE.md`: section 2, section 12 "Driver versions";
  - `MINI-GUIDE.md`: section 2 and the `UNSUPPORTED_DRIVER` row of the error table;
  - `HANDOVER.md`;
  - `docs/DRIVER_API.md`: check its statements against `<new>` first.
- [ ] `git grep -n "<old>" -- . ":!package-lock.json"` to find the rest. Leave historical measurements and records as they are unless you measured again: the comment in `src/internal/busy.ts`, the limits and crash statements in `GUIDE.md` section 12, the Bun notes (Bun is not supported), `docs/` and `test-drive/`.
- [ ] The comment on `assertDatabaseFile` names the `0.51.x` series: update it if the series or the header changed.

## 8. Full verification

- [ ] All of these pass:

  ```powershell
  npm run typecheck
  npx vitest run
  npm run build; npx vitest run test/adversarial
  npm run test:smoke
  npm run typecheck:examples
  npm run check
  npm run pack
  git checkout -- docs/probe-observations
  ```

- [ ] Push and check that CI passes on Windows, Linux and macOS.

## 9. What may be removed once the crashes are fixed

Do this as a separate change, with tests that fail before it and pass after it.

### After #6631 is fixed

A fix of the crash does not remove the name collision: `dolt_diff_stat(...)` with arguments is always the table function, also when a table is called `stat` (`test-drive/results/k-issues.md`, k-5).

- [ ] The guard rule `NEEDS_ARGUMENTS` in `src/internal/guard.ts` (and its mention in `docs/GUARD_DESIGN.md`), once reading `dolt_diff_stat` and `dolt_diff_summary` without arguments gives the right rows and no crash.
- [ ] The `rowsUnavailable` limit, only for the reads that then give the right rows. `hasNoRowDiff` is in `src/internal/sql.ts`; its users are `src/ops/diff.ts`, `src/compare.ts` and `src/hints/overlap.ts`. Committed changes are read as `dolt_diff_<table>(...)`, which the fix of the crash does not change. `rowsUnavailable` is part of the public types (`src/types.ts`, `src/compare.ts`): removing the field breaks callers.
- [ ] Their tests in `test/integration/test-drive.test.ts` and `test/integration/compare.test.ts`: replace them with tests of the right rows.
- [ ] The warnings: `README.md` ("What's new": tables named `stat` or `summary`, and SQL that crashes the driver), `GUIDE.md` (section 5, list of refused statements; 7.10, `rowsUnavailable`; section 15 pitfalls), `MINI-GUIDE.md` (`rowsUnavailable`).
- [ ] The win32 crash test in `test/adversarial/isolated-crash.test.ts` needs another way to crash (`driverCrash` in `test/support/isolated-jobs.mjs`). `process.abort()` is one: `JobProcess` counts it as a native crash (`isNativeCrash` in `src/isolated/index.ts`).

### After #6630 is fixed

`doltlite-workspace/isolated` stays: it protects against any native crash. Only the warnings change.

- [ ] `README.md`: Caveats (first item), the Install note "Node can crash too", the introduction of "When the driver crashes".
- [ ] `GUIDE.md`: the introduction of 7.11, "The driver can crash" in section 12 "Limits to plan for".
- [ ] `MINI-GUIDE.md`: the `PROCESS_CRASHED` row of the error table.
- [ ] `test-drive/DRIVER-CRASH.md`: say which version fixed it.

### After #6633 is fixed ([dolthub/doltlite#6633](https://github.com/dolthub/doltlite/issues/6633))

- [ ] `test/integration/durability.test.ts`, "content lost but the end of the commit kept": it pins the refused writes and will fail. Change it to expect that the write succeeds.
- [ ] `GUIDE.md`: "One rare state" and the advice on it in section 12 "Durability", and the matching row of the section 15 pitfalls. Check `README.md` and `MINI-GUIDE.md` for the same statement.

### After an answer to #6634 ([dolthub/doltlite#6634](https://github.com/dolthub/doltlite/issues/6634))

- [ ] If the default of `fullfsync` changes: the pin in `test/probes/p24-durability.test.ts`, and the settings and the macOS row in `GUIDE.md` section 12 "Durability".
