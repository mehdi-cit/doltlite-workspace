import { L, commitOn, start, read, main } from "./b-repro-common.mjs";
// the same with extra INTEGER holding 9007199254740993: TypeError "Do not know how to serialize a BigInt"
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, extra BLOB)", "INSERT INTO p VALUES(1,10,x'01')");
await ws.executeInstance("d", "UPDATE p SET price=11"); await ws.saveWork("mine");
commitOn(f, "main", "UPDATE p SET price=12");
const c = await read(ws);
try { await L.resolveConflicts(ws, c, [{ conflictId: c[0].conflictId, take: "sandbox" }]); }
catch (e) { console.log("threw:", e.constructor.name, e.message.slice(0, 90)); }
await ws.mergeBack();
console.log("merged without error:", main(f));        // price 12: the decision "sandbox" and the edit are gone
