**Docs: say that on macOS an acknowledged commit can be lost in a power cut unless `PRAGMA fullfsync=ON`**

### Summary

This is a documentation request, not a bug report. `doc/doltlite/pragmas.md` lists `fullfsync` among the pragmas that behave as in SQLite. It does not say what the default (off) means for durability on macOS.

From reading the code: commits sync with `SQLITE_SYNC_NORMAL` unless `fullfsync` is on, and on macOS that ends in a plain `fsync()` instead of `F_FULLFSYNC` (`src/os_unix.c`). As #3744 says, a plain `fsync()` on macOS does not flush the drive cache. So commits that were already acknowledged can be lost in a power cut. An application crash or a killed process is not affected.

I understand that this matches stock SQLite. I have not tested it with a real power cut, and I have no Mac to measure the cost of turning it on.

### Suggestion

1. Add a sentence on this to `pragmas.md`, or a short durability section: what survives an application crash, and what survives a power cut, on each platform.
2. Is the default a deliberate choice for DoltLite too? If so, saying so in the docs would be enough.

### Versions

Read in the source of v0.51.15.
