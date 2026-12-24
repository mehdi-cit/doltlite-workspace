import { commitOn, start, raw } from "./b-repro-common.mjs";
const { f, ws } = await start("CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE)", "INSERT INTO p VALUES(1,'x')");
await ws.executeInstance("d", "INSERT INTO p VALUES(2,'mine')"); await ws.saveWork("mine");
commitOn(f, "main", "INSERT INTO p VALUES(2,'theirs'); INSERT INTO p VALUES(3,'mine')");
await ws.mergeBack({ force: true });                  // also with resolutions: { d: { default: "sandbox" } }
console.log(raw(f, "SELECT * FROM p"), raw(f, "PRAGMA integrity_check"));
// two rows have sku 'mine' in a UNIQUE column; integrity_check: non-unique entry in index
