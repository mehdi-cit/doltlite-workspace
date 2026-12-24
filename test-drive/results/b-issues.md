# Section B: issues found by T1

All reproductions import the built package through `test-drive/b-repro-common.mjs` (run with `node test-drive/b-reproN.mjs`). Each was run 5 times: 5 of 5 identical failures.

```js
// b-repro-common.mjs
import { L, raw, commitOn, tempDir } from "./lib.mjs";
import path from "node:path";
export { L, raw, commitOn };
export async function start(schema, seed) {
  const f = path.join(tempDir(), "m.db");
  await L.createDatabase(f, { schema: schema + ";" + seed });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("d", f);
  return { f, ws };
}
export const read = async (ws) => L.readConflicts(ws, await ws.previewMerge({ includeRows: true }));
export const main = (f) => JSON.stringify(raw(f, "SELECT * FROM p"));
```

### B-1: resolveConflicts applies decisions taken on old data over newer committed edits, without a new conflict or a refusal
- Scenario: B3 (also A2)   Severity: critical
- Expected: "No silent overwrite of the newer edit: a new conflict or a refusal" (B3); conflicts.d.ts: "Throws like mergeBack when the merge is refused again (for example the source moved in between)" and "a change the other side made to another column of the same row is kept".
- Actual: a source change committed after `readConflicts` and before `resolveConflicts` is overwritten (same column, and other columns of the row, because the row is rebuilt from the OLD `source` record); a row the source deleted is re-inserted; a key reused for another record is overwritten. Only a move between the internal sync and the merge is refused. A2 (6 processes, 90 merges, 3 runs): 8, 32 and 13 wrong rows with resolveConflicts, 55, 55 and 1 with the GUIDE 7.9 loop; with a cross-process lock around merge+read+resolve (`A2_LOCK=1`): 0 and 0.
- Reproduce (`b-repro1.mjs`, 5 of 5; also shows B-2):
```js
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, name TEXT)", "INSERT INTO p VALUES(1,10,'a'),(2,20,'b')");
await ws.executeInstance("d", "UPDATE p SET price=price+1"); await ws.saveWork("mine");   // 11 and 21
commitOn(f, "main", "UPDATE p SET price=12 WHERE id=1");
const conflicts = await read(ws);                                                         // decided on this: row 1 only
commitOn(f, "main", "UPDATE p SET price=99, name='renamed' WHERE id=1; UPDATE p SET price=88 WHERE id=2");
await L.resolveConflicts(ws, conflicts, [{ conflictId: conflicts[0].conflictId, take: "columns", columns: { price: "sandbox" } }]);
console.log(main(f));   // [{id:1,price:11,name:'a'},{id:2,price:88,name:'b'}] and no error
```
- Likely cause: src/conflicts.ts `resolveConflicts`: syncs the newer source in, then writes rows built from the records passed in; never compares them with the current source.

### B-2: a conflict that appears after readConflicts is settled as "source" and the sandbox's edit is dropped without a decision
- Scenario: B3 (also A2)   Severity: critical
- Expected: "a choice for every column changed on both sides" is required; a new conflict must be reported.
- Actual: row 2 above had no decision; our price 21 is replaced by 88 and the call succeeds. The loop of GUIDE 7.9 (step 3, `default: "source"`) has the same hazard (A2 counter mode, which follows that loop: wrong rows unlocked, none with the lock).
- Reproduce: `b-repro1.mjs` (5 of 5).
- Likely cause: src/conflicts.ts: `syncFromSource({ resolutions: { id: { default: "source" } } })` covers every conflict of the instance, not only the decided ones.

### B-3: mergeBack with force or a resolution plan commits duplicate values into a UNIQUE column (corrupt index)
- Scenario: B4   Severity: critical
- Expected: refused, main unchanged (B4; GUIDE 6 "Any conflict, schema conflict, constraint violation or validation problem rolls back all of them"; `force` "cannot fix ... constraint violations").
- Actual: `force: true` and `resolutions: {default:"sandbox"}` succeed; main has two rows with the same UNIQUE value and `PRAGMA integrity_check` fails (breaks I1). Also with a partial unique index, and with a whole-table plan `tables: {p:"sandbox"}`. A row-level plan and `syncFromSource({force:true})` are refused, so only the whole-table/whole-side path of mergeBack is affected. previewMerge shows only the data conflict.
- Reproduce (`b-repro2.mjs`, 5 of 5):
```js
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE)", "INSERT INTO p VALUES(1,'x')");
await ws.executeInstance("d", "INSERT INTO p VALUES(2,'mine')"); await ws.saveWork("mine");
commitOn(f, "main", "INSERT INTO p VALUES(2,'theirs'); INSERT INTO p VALUES(3,'mine')");
await ws.mergeBack({ force: true });
console.log(raw(f, "SELECT * FROM p"), raw(f, "PRAGMA integrity_check"));  // two 'mine'; non-unique entry in index
```
- Likely cause: unknown (constraints not re-checked after DoltLite's table-level conflict resolution).

### B-4: a resolveConflicts call that is refused (CHECK, UNIQUE, FK) has already removed the sandbox's edits; the next mergeBack lands without them
- Scenario: B4   Severity: critical
- Expected: refused, main unchanged, "workspace still usable, and a correct second resolution lands"; docs: decisions are checked first, "Before step 1 nothing is changed" (implies a refusal is safe).
- Actual: step 1 (sync with "source") is committed, then the write fails. The sandbox now holds the source's rows, previewMerge is clean, readConflicts returns [], and a plain mergeBack succeeds without the edit. main itself is unchanged at the moment of refusal. A retry with the OLD conflict records still works.
- Reproduce (`b-repro3.mjs`, 5 of 5):
```js
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, a INT, b INT, CHECK(a<=b))", "INSERT INTO p VALUES(1,0,10)");
await ws.executeInstance("d", "UPDATE p SET a=5, b=8"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET a=1, b=2");
const c = await read(ws);
try { await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "columns", columns: { a: "sandbox", b: "source" } }]); } catch {}
await ws.mergeBack();           // succeeds
console.log(main(f));           // a=1,b=2: a=5,b=8 is gone
```
- Likely cause: src/conflicts.ts: sync and writes are not atomic and nothing restores the sandbox.

### B-5: resolveConflicts fails on any table whose row holds a BLOB or an integer above 2^53, and loses the sandbox edit on the way
- Scenario: B1   Severity: critical (the common BLOB column is enough; the column need not be changed)
- Expected: the decision is applied; at least a documented error with nothing changed (I5).
- Actual: take "sandbox"/"columns": BLOB -> `LibraryError INVALID_ARGUMENT` "params[1] is a Object"; big integer -> raw `TypeError: Do not know how to serialize a BigInt`. Both after the sync, so then as B-4: preview clean, mergeBack lands the source value. take "source" works.
- Reproduce (`b-repro4.mjs`, 5 of 5):
```js
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, extra BLOB)", "INSERT INTO p VALUES(1,10,x'01')");
await ws.executeInstance("d", "UPDATE p SET price=11"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET price=12");
const c = await read(ws);
try { await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "sandbox" }]); } catch (e) { console.log(e.message); }
await ws.mergeBack();
console.log(main(f));           // price 12
```
- Likely cause: src/conflicts.ts writes JSON-encoded preview values ({$base64}, strings) back and compares them with `JSON.stringify` of native values (`sameValue`).

### B-6: with an untyped primary key holding an integer above 2^53, take "sandbox" inserts a second row and leaves the real one unchanged
- Scenario: B1   Severity: high (silent wrong data; needs an untyped key column)
- Expected: the conflicting row gets the sandbox values.
- Actual: the decimal-string key does not match the integer row, so a TEXT-key row is inserted; main has two rows, the original with the source value.
- Reproduce (`b-repro5.mjs`, 5 of 5):
```js
const { f, ws } = await start("CREATE TABLE p(k NOT NULL PRIMARY KEY, v INT) WITHOUT ROWID", "INSERT INTO p VALUES(9007199254740993,0)");
await ws.executeInstance("d", "UPDATE p SET v=1"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET v=2");
const c = await read(ws);
await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "sandbox" }]);
console.log(raw(f, "SELECT typeof(k), quote(k), v FROM p"));  // integer v=2 and text v=1
```
- Likely cause: as B-5.

### B-7: a column named like an Object.prototype member (constructor, toString) does not need a choice; "source" is taken silently
- Scenario: B6   Severity: medium
- Expected: INVALID_ARGUMENT "changed on both sides and needs a choice".
- Actual: `columns: {}` is accepted and the sandbox value is dropped.
- Reproduce (`b-repro6.mjs`, 5 of 5).
- Likely cause: src/conflicts.ts `d.columns[col.column] === undefined` (no own-property check).

### Remarks (not counted as defects)
- take "sandbox"/"source" is whole-row and reverts the other side's independent column edits; documented and announced in `wholeRowLoses` (B2).
- A resolution plan for a BLOB primary key needs a Buffer in `pk`; the `key` that readConflicts returns ({$base64}) is refused (loudly).
