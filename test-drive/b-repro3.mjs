import { L, commitOn, start, read, main } from "./b-repro-common.mjs";
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, a INT, b INT, CHECK(a<=b))", "INSERT INTO p VALUES(1,0,10)");
await ws.executeInstance("d", "UPDATE p SET a=5, b=8"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET a=1, b=2");
const c = await read(ws);
try { await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "columns", columns: { a: "sandbox", b: "source" } }]); }
catch (e) { console.log("refused:", e.message); }
console.log("conflicts left:", (await read(ws)).length, "sandbox:", await ws.queryInstance("d", "SELECT * FROM p"));
await ws.mergeBack();
console.log("merged without error:", main(f));        // a=1,b=2: the edit a=5,b=8 is silently gone
