// A8 holders of one sandbox in separate processes.
import fs from "node:fs";
import { newWs, patient } from "./a-lib.mjs";
const [role, file, name, n = "0"] = process.argv.slice(2);
const ws = newWs({ sandboxBranchName: name });
const out = {};
if (role === "first") {
  await ws.attachInstance("d", file);
  await ws.executeInstance("d", "INSERT INTO t VALUES(1,'saved')"); await ws.saveWork("first");
  await ws.executeInstance("d", "INSERT INTO t VALUES(2,'unsaved')");
  if (n === "kill") { console.log("ready"); setInterval(() => {}, 1000); }
  else await ws.close();
} else if (role === "second") {
  await ws.attachInstance("d", file, { resume: true });
  out.seen = await ws.queryInstance("d", "SELECT * FROM t ORDER BY id");
  await ws.executeInstance("d", "INSERT INTO t VALUES(3,'second')"); await ws.saveWork("second");
  await ws.mergeBack(); await ws.destroy(); console.log(JSON.stringify(out));
} else if (role === "both") {
  await patient(() => ws.attachInstance("d", file, { resume: true }));
  let ok = 0; const errors = [];
  for (let i = 1; i <= 100; i++) {
    try {
      await patient(() => ws.executeBatch("d", [{ sql: "UPDATE c SET v=v+1" }, { sql: "INSERT INTO t VALUES(?,?)", params: [Number(n) * 1000 + i, "h" + n] }])); ok++;
      if (i % 5 === 0) await patient(() => ws.saveWork(`h${n} ${i}`).then((o) => { if (o[0].status === "failed") throw Object.assign(new Error(o[0].error.message), o[0].error); }));
    } catch (e) { errors.push(e.message.slice(0, 150)); }
  }
  await ws.close(); console.log(JSON.stringify({ ok, errors: [...new Set(errors)].slice(0, 5), errorCount: errors.length }));
} else if (role === "writer") {
  // writes rows while the other holder merges and destroys; every acknowledged id goes to stdout
  await patient(() => ws.attachInstance("d", file, { resume: true }));
  const acked = []; let error;
  for (let i = 1; i <= 1500; i++) {
    try { await patient(() => ws.executeInstance("d", "INSERT INTO t VALUES(?, 'w')", [i])); acked.push(i); }
    catch (e) { error = e.message.slice(0, 150); break; }
    await new Promise((r) => setImmediate(r));
  }
  await ws.close().catch(() => {}); console.log(JSON.stringify({ acked, error }));
}
