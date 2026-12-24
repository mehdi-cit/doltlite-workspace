import { L, commitOn, start, read, main } from "./b-repro-common.mjs";
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, name TEXT)", "INSERT INTO p VALUES(1,10,'a'),(2,20,'b')");
await ws.executeInstance("d", "UPDATE p SET price=price+1"); await ws.saveWork("mine");   // 11 and 21
commitOn(f, "main", "UPDATE p SET price=12 WHERE id=1");
const conflicts = await read(ws);                                                         // decided on this: row 1 only
commitOn(f, "main", "UPDATE p SET price=99, name='renamed' WHERE id=1; UPDATE p SET price=88 WHERE id=2");
await L.resolveConflicts(ws, conflicts, [{ conflictId: conflicts[0].conflictId, take: "columns", columns: { price: "sandbox" } }]);
console.log(main(f));
// prints id 1: price 11, name 'a' (the newer 99 and the rename are gone); id 2: price 88 (our 21 is gone). No error.
