**Windows: rare access violation when a file is opened, because VFS file names lack the four leading zero bytes that `sqlite3_uri_boolean()` needs**

### Summary

On Windows, a process that opens and commits many times occasionally dies with an access violation (0xC0000005) inside `doltlite.node`. DoltLite passes the VFS file names from `chunkStoreDupFilenameDoubleNul()`. `winOpen()` calls `sqlite3_uri_boolean()` on them, which walks **backwards** from the name until it finds four zero bytes. There are none in front of these names, so it reads whatever lies before the heap block. Now and then it reaches an unmapped page first.

### Cause in the source (v0.51.20)

- `src/chunk_store.c`, `chunkStoreDupFilenameDoubleNul()` allocates `n + 2` bytes and adds two zero bytes **after** the name. Nothing is put in front of it.
- That name goes to `sqlite3OsOpenMalloc()` with `SQLITE_OPEN_MAIN_DB`, for example in `csGuardOpen()` and `csFileLockOpen()` (`src/chunk_store_lock.c`).
- `src/os_win.c:4493` and `:4565` then call `sqlite3_uri_boolean(zName, "exclusive", 0)` and `sqlite3_uri_boolean(zName, "psow", ...)`, also when `SQLITE_OPEN_URI` is not set.
- `databaseName()` in `src/main.c:5030` does the walk: `while( zName[-1]!=0 || zName[-2]!=0 || zName[-3]!=0 || zName[-4]!=0 ) zName--;`

`src/doltlite_dump.c` already does it correctly, with `sqlite3_create_filename(tmp,"","",0,0)`.

From reading `src/os_unix.c`, Unix should not be affected: it makes these calls only when `SQLITE_OPEN_URI` is set. I have not tested that.

### Evidence

Windows 11 x64, Node 24.22.3, `@dolthub/doltlite` 0.51.15:

- Crash under a debugger: `code=c0000005 at doltlite.node+0xee197`, instruction `cmp byte ptr [rbx-1], 0`, reading `0x1a7fe87efff`. That is the last byte before a page boundary; the file name's block starts at the next page. The JavaScript call was `exec("BEGIN IMMEDIATE")`.
- With a breakpoint on that function over 10 open/commit cycles, none of the names of the database file (410 calls) and of the lock file (288 calls) had four zero bytes in front.
- 0.51.20 makes the same calls without the zero bytes. I have not seen 0.51.20 crash; I only checked the calls.

### How often, and how to reproduce

It depends on the heap layout, so there is no short script that always crashes. In 18 runs of up to 3,000 open/commit cycles each, 5 crashed. Those runs used a library on top of the driver. A replay of the same calls with only `@dolthub/doltlite` crashed too (once, at cycle 97):

https://github.com/mehdi-cit/doltlite-workspace/blob/c5f2a0b3040be4a62fcb13b6e0e97407310b8f24/test-drive/v-replay.mjs
(needs `results/c1-trace.json` from the same folder; run `node v-replay.mjs 3000 step.txt`)

AddressSanitizer should report the read on the first open on Windows. I have not tried that.

### Suggested fix

Build these names with `sqlite3_create_filename()` and free them with `sqlite3_free_filename()`, as `doltlite_dump.c` does.

I have not seen a crash damage a database file.
