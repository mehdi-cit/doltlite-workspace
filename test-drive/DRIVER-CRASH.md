# Rare native crash in `@dolthub/doltlite` (issue C-1): cause and evidence

Reported to the DoltLite team on 2026-12-24 (both defects are in the engine, not in the Node package):

- [dolthub/doltlite#6630](https://github.com/dolthub/doltlite/issues/6630): the rare crash when a file is opened on Windows (text: `upstream/issue-1-file-names.md`).
- [dolthub/doltlite#6631](https://github.com/dolthub/doltlite/issues/6631): the crash with tables named `stat` or `summary` (text: `upstream/issue-2-diff-stat.md`).
- [dolthub/doltlite#6632](https://github.com/dolthub/doltlite/issues/6632): the crashes under Bun on Windows (details: `docs/BUN_CRASH.md`).

Reported on 2026-12-25, about power loss, not about this crash:

- [dolthub/doltlite#6633](https://github.com/dolthub/doltlite/issues/6633): after a torn last commit every write says "database is locked" until `dolt_gc()` (text: `upstream/issue-4-torn-commit-blocks-writes.md`).
- [dolthub/doltlite#6634](https://github.com/dolthub/doltlite/issues/6634): the durability of commits on macOS without `fullfsync`, a request to document it (text: `upstream/issue-3-macos-fullfsync.md`).

**Summary.** On Windows, `doltlite.node` 0.51.15 sometimes dies with an access violation (0xC0000005) when it opens or locks a file. DoltLite opens the database file and its lock file through the SQLite VFS with a file name that it allocated itself. The VFS asks `sqlite3_uri_parameter()` / `sqlite3_uri_boolean()` for `exclusive` and `psow` on that name. Those functions walk **backwards** from the name until they find four zero bytes, which only names made by SQLite (`sqlite3_create_filename`, or the name SQLite passes to `xOpen`) have in front of them. With any other name the walk reads whatever lies before the allocation, and now and then reaches an unmapped page.

**Rate.** About one crash in several thousand open/commit cycles in one process: 5 crashes in 18 runs of up to 3,000 cycles through the library, and one in a replay of the same calls with the driver alone.

**Evidence** (Windows 11, Node 24.22.3)

1. `v-replay.mjs` replays the driver calls of one library cycle (`results/c1-trace.json`, recorded by `v-trace.mjs`) without loading the library. It crashed at cycle 97 in `exec("BEGIN IMMEDIATE")`:
   `code=c0000005 at doltlite.node+0xee197`, reading `0x1a7fe87efff`, the last byte before a page, with the name's block at the start of the next page. The instruction is `cmp byte ptr [rbx-1], 0`, the first test of that backward walk (`v-debugger.py`).
2. `v-uri-calls.py` puts a breakpoint on the function and checks the four bytes before each name. In 10 cycles, all 205 + 205 calls for the database file and 144 + 144 for the lock file had no zero bytes in front (parameters `exclusive` and `psow`). The calls for names that came from SQLite itself (`immutable`, `lazy_origin`) were all correct.
3. 0.51.20, the newest version on 2026-12-24, makes the same unsafe calls.

Linux and macOS: not affected according to the source. SQLite's Unix VFS makes these calls only for names opened with `SQLITE_OPEN_URI`. Not tested.

**Suggested fix.** Give the VFS a name built with `sqlite3_create_filename()` (free it with `sqlite3_free_filename()`), or put at least four zero bytes in front of the copy.

**Consequence for `doltlite-workspace`.** The library cannot avoid it: every open and every lock goes through this code. No crash was seen to lose data: a crash is the same event as a killed process, and 390 hard kills at random moments left every file healthy (D1 to D4). `doltlite-workspace/isolated` runs the work in a child process, so that an application survives the crash and can repeat the job: `README.md`, "When the driver crashes".

## A second driver crash (issue k-4)

Reading `dolt_diff_stat(...)` as a table function, and then the per-table view `dolt_diff_stat` of a table called `stat` (the same for `summary`), makes the driver free an invalid pointer when the connection closes (0xC0000374, `doltlite.node+0x3dca4c`). 0.51.20 crashes too, in every run. The library refuses these reads, so its users cannot reach it.
