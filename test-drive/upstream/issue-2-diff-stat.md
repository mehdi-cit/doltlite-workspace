**Crash after reading both `dolt_diff_stat(...)` and the diff table of a user table named `stat` (same for `summary`)**

### Summary

If a database has a table named `stat`, reading the function `dolt_diff_stat('HEAD', 'WORKING')` and then the table's own diff `dolt_diff_stat` (without arguments) on the same connection crashes the process. The same happens with a table named `summary` and `dolt_diff_summary`. Both queries return the right rows; the process dies afterwards, before the script's last line.

This may be related to #4238 / #4268, which made tables with these names readable.

### Steps to reproduce

```js
// npm install @dolthub/doltlite && node repro.cjs stat
const { DatabaseSync } = require("@dolthub/doltlite");
const fs = require("fs"), os = require("os"), path = require("path");
const table = process.argv[2] ?? "stat"; // "stat" and "summary" crash, "other" does not
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "stat-")), "a.db");

const db = new DatabaseSync(file);
db.exec(`CREATE TABLE ${table}(id INTEGER PRIMARY KEY)`);
db.exec(`INSERT INTO ${table} VALUES (1)`);
db.prepare(`SELECT * FROM dolt_diff_${table}('HEAD', 'WORKING')`).all();
db.prepare(`SELECT * FROM dolt_diff_${table}`).all();
db.close();
console.log("survived");
```

### Expected

`survived` is printed.

### Actual

The process ends without printing it, with exit code 0xC0000374 (heap corruption) or 0xC0000005 (access violation).

### Versions

Windows 11 x64, Node 24.22.3, `@dolthub/doltlite` 0.51.15 and 0.51.20: every run crashed. Linux and macOS not tested.
