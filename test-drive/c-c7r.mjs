// C7 slow reader: holds a read open with the bare driver. args: file holdMs mode(tx|iterate)
import { DatabaseSync, sleep } from "./lib.mjs";
const [file, hold, mode] = process.argv.slice(2);
const d = new DatabaseSync(file);
let first, again, it;
if (mode === "tx") { d.exec("BEGIN"); first = d.prepare("SELECT sum(n) s, count(*) c FROM r").get(); }
else { it = d.prepare("SELECT id, n FROM r ORDER BY id").iterate(); first = it.next().value; }
console.log("READY");
await sleep(Number(hold));
if (mode === "tx") { again = d.prepare("SELECT sum(n) s, count(*) c FROM r").get(); d.exec("COMMIT"); }
else { let c = 1, s = first.n; for (const row of it) { c++; s += row.n; } again = { s, c }; }
d.close();
console.log("RESULT " + JSON.stringify({ first, again, released: Date.now() }));
