# Measured times, sizes and limits

Measured on 2026-12-25 with `scripts/bench/run-bench.mjs` on **one** machine:

| | |
|---|---|
| Machine | Windows 11 Enterprise laptop, on mains power |
| CPU | Intel Core i7-1185G7, 4 cores, 8 logical processors |
| Memory and disk | 32 GB, NVMe SSD |
| Node and driver | Node 24.22.3, `@dolthub/doltlite` 0.51.15 |

Run it yourself: `npm run bench` (about half a minute), or `npm run build` and then `node scripts/bench/run-bench.mjs --full` (about two and a half minutes; the largest sizes below need it). `--json` prints the raw times.

**What these numbers do not show.** Linux and macOS were not measured. The tables have six small columns and synthetic data, and every file is local. Each number is the median of 3 runs on an idle machine; single runs varied by up to a factor of three for times of a few tens of milliseconds. Your rows, disk and load will give other numbers. Use them for the order of magnitude, not as a promise.

## In plain words

- A merge of 10,000 changed rows takes about 0.05 s here, and of 100,000 about 0.1 s. Writing those changes with one statement took 0.03 s and 0.2 s.
- One `executeInstance` call costs about 2 ms. For many writes use one statement over many rows, or `executeBatch`: 1,000 one-row updates took 2.1 s as single calls and 0.15 s as one batch.
- The file grows by about 0.8 MB per 10,000 changed rows. `compactDatabase` takes little of that back, because it is the new data and the history.
- Leftover sandboxes are what grows fastest. 100 of them are harmless (2 MB); 1,000 made a database of 0.07 MB grow to 180 MB, and deleting them made it 360 MB until it was compacted. Delete leftovers early and compact after deleting.
- Up to 12 writing processes on one file finished without a single busy error reaching the application, with short writes. With 24, some do (see below).
- The driver is synchronous: while a call runs, the event loop of its process waits.

## Creating a database

`createDatabase` with a seed of one recursive `INSERT`:

| Rows | Time | File size |
|---|---|---|
| 1,000 | 17 ms | 0.07 MB |
| 10,000 | 29 ms | 0.7 MB |
| 100,000 | 0.14 s | 7.3 MB |
| 1,000,000 | 1.8 s | 76 MB |

All tables below use a database of 100,000 rows, except the one on leftover sandboxes.

## Calls

| Call | Time |
|---|---|
| `attachInstance` | 0.1 s |
| 1,000 `executeInstance` calls, one row each | 2.1 s |
| one `executeBatch` of 1,000 one-row updates | 0.15 s |

## Save, review, merge

No conflicts, one file.

| Changed rows | 100 | 10,000 | 100,000 |
|---|---|---|---|
| one `executeInstance` that changes them | 14 ms | 29 ms | 0.21 s |
| `saveWork` | 5 ms | 2 ms | 2 ms |
| `diff({ includeRows: true, limit: 100 })` | 32 ms | 31 ms | 0.15 s |
| `previewMerge()` | 12 ms | 48 ms | 0.11 s |
| `mergeBack()` | 17 ms | 53 ms | 0.12 s |
| file growth after merge and `destroy` | 0.08 MB | 0.8 MB | 7.5 MB |
| the same after `compactDatabase` | 0.03 MB | 0.74 MB | 7.4 MB |

How long a preview blocks other writers: `GUIDE.md` section 6.

## Conflicts

Both sides changed the same column of the same rows. Every row is decided per column.

| Conflicting rows | 10 | 1,000 | 10,000 |
|---|---|---|---|
| `previewMerge({ includeRows: true, rowLimit })` | 9 ms | 53 ms | 0.5 s |
| `readConflicts` | 1 ms | 15 ms | 0.13 s |
| `resolveConflicts`, which also merges | 73 ms | 0.32 s | 3.2 s |

The preview here reads the conflicting rows. A preview without them is much shorter (`GUIDE.md` section 6). Larger resolutions: `README.md`, "Concurrency, locks and committer identity".

## Leftover sandboxes

A database of 1,000 rows (0.07 MB). The leftovers are sandboxes without changes.

| Leftovers | 10 | 100 | 1,000 |
|---|---|---|---|
| file size with them | 0.1 MB | 2 MB | 180 MB |
| `listSandboxes` | 6 ms | 20 ms | 89 ms |
| one request (attach, write, save, merge, destroy) | 84 ms | 0.12 s | 0.53 s |
| file growth of that request | 0.02 MB | 0.14 MB | 1.3 MB |
| `deleteSandboxes`, all of them | 49 ms | 0.44 s | 7.6 s |
| file size after deleting them | 0.12 MB | 3.8 MB | 360 MB |
| `compactDatabase` | 16 ms | 31 ms | 49 ms |
| file size after compaction | 0.07 MB | 0.07 MB | 0.07 MB |

Every change to a branch or tag writes the list of all of them again. So the space grows much faster than the number of sandboxes, and deleting many of them needs free disk space first.

## Several writing processes

Each process has its own sandbox, changes 10 rows of its own, saves and merges, 5 times, all at the same time on one file.

| Processes | 2 | 4 | 8 | 12 |
|---|---|---|---|---|
| until all were done | 0.3 s | 0.55 s | 1.4 s | 2.7 s |
| busy errors the application had to repeat | 0 | 0 | 0 | 0 |

The library waits and retries by itself up to `busyTimeoutMs`. `GUIDE.md` section 12 has the measurement with 24 processes, where calls passed it.

## Limits measured elsewhere

Columns per table, large values and the rare driver crash: `GUIDE.md` section 12, "Limits to plan for".
