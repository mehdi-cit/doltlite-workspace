import { L, commitOn, start, read, main } from "./b-repro-common.mjs";
const { f, ws } = await start('CREATE TABLE p(id INTEGER PRIMARY KEY, "constructor" TEXT)', "INSERT INTO p VALUES(1,'o')");
await ws.executeInstance("d", "UPDATE p SET \"constructor\"='mine'"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET \"constructor\"='theirs'");
const c = await read(ws);
await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "columns", columns: {} }]);  // must be INVALID_ARGUMENT
console.log(main(f));                                  // accepted; 'theirs' chosen silently
