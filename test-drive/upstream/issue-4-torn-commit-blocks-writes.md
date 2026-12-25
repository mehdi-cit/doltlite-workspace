**After a torn last commit (root record on disk, chunk body not), every write fails with SQLITE_BUSY_SNAPSHOT until `dolt_gc()`**

### Summary

If a power cut leaves the last, unacknowledged commit with its root record on disk but one of its chunk bodies missing, the file opens and reads correctly at the previous commit. But every write then fails with "database is locked" (errcode 517), on every connection and after every reopen, although nobody else uses the file. `PRAGMA integrity_check` says `ok`. `dolt_gc()` repairs it, but nothing points the user there: the error says "busy", so applications retry forever.

### Steps to reproduce

The script simulates the torn write by zeroing one chunk body of the last commit. I have not produced this state with a real power cut; it assumes that the parts of an unsynced append can reach the disk in any order.

```js
// npm install @dolthub/doltlite && node repro.cjs
const { DatabaseSync } = require("@dolthub/doltlite");
const fs = require("fs"), os = require("os"), path = require("path");
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "torn-")), "a.db");

let db = new DatabaseSync(file);
db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v)");
db.exec("INSERT INTO t VALUES (1, hex(randomblob(2000)))");
const before = fs.readFileSync(file);
db.exec("INSERT INTO t VALUES (2, hex(randomblob(2000)))"); // the "last commit" before the power cut
const after = fs.readFileSync(file);
db.close();

// Simulate: the root record of the last commit reached the disk, the body of its first chunk did not.
const ROOT = 169; // tag byte + 168-byte manifest; "CTLD" is the manifest's magic
const lastRootEnd = (b) => b.lastIndexOf("CTLD") + ROOT - 1;
const chunk = lastRootEnd(before);                 // first record of the last commit
if (after[chunk] !== 1) throw new Error("expected a chunk record");
const length = after.readUInt32LE(chunk + 21);     // chunk header: 25 bytes, length at 21
after.fill(0, chunk + 25, chunk + 25 + length);
fs.writeFileSync(file, after);

const attempt = (label, f) => { try { console.log(label, "->", f()); } catch (e) { console.log(label, "-> ERROR", e.errcode, e.message); } };
for (const round of [1, 2]) {                      // 2 = after reopening
  db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 300");
  attempt(`round ${round}: read `, () => JSON.stringify(db.prepare("SELECT id FROM t").all()));
  attempt(`round ${round}: check`, () => JSON.stringify(db.prepare("PRAGMA integrity_check").all()));
  attempt(`round ${round}: write`, () => { db.exec("INSERT INTO t VALUES (3, 'x')"); return "ok"; });
  db.close();
}
db = new DatabaseSync(file);
attempt("dolt_gc", () => JSON.stringify(db.prepare("SELECT dolt_gc()").get()));
attempt("write after gc", () => { db.exec("INSERT INTO t VALUES (3, 'x')"); return "ok"; });
db.close();
```

### Actual

```
round 1: read  -> [{"id":1}]
round 1: check -> [{"integrity_check":"ok"}]
round 1: write -> ERROR 517 database is locked
round 2: read  -> [{"id":1}]
round 2: check -> [{"integrity_check":"ok"}]
round 2: write -> ERROR 517 database is locked
dolt_gc -> {"dolt_gc()":"7 chunks removed, 6 chunks kept"}
write after gc -> ok
```

### Expected

The torn tail is recovered as other torn tails are, and the write succeeds. If refusing is intended here (the same bytes could also be a damaged acknowledged commit), then an error other than "busy" would help, because retrying can never succeed.

### Likely cause (from reading the code)

When a commit finds records past its logical end, `csTailHasSealedRoot` (`src/chunk_store.c`) looks for a sealed root there. It steps over chunk records by their length and checks only the root's own hash, not the chunk bodies. So it takes the torn commit for a peer's newer commit, and the commit path (`src/chunk_store_commit.c`) returns `SQLITE_BUSY_SNAPSHOT`. Replay on open does reject that commit, so the handle never catches up with it.

### Versions

Windows 11 x64, Node 24.22.3, `@dolthub/doltlite` 0.51.15 and 0.51.20: same result. Linux and macOS not tested.
