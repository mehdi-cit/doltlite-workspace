import { L, commitOn, start, read, raw } from "./b-repro-common.mjs";
const { f, ws } = await start("CREATE TABLE p(k NOT NULL PRIMARY KEY, v INT) WITHOUT ROWID", "INSERT INTO p VALUES(9007199254740993,0)");
await ws.executeInstance("d", "UPDATE p SET v=1"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET v=2");
const c = await read(ws);
await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "sandbox" }]);
console.log(raw(f, "SELECT typeof(k), quote(k), v FROM p"));  // two rows: integer key v=2 and a new TEXT key v=1
