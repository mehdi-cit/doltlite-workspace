// mergeBack on a database whose file was overwritten / is locked: is the error a documented one?
import fs from "node:fs"; import path from "node:path";
import { L, DatabaseSync, tempDir } from "./lib.mjs";
const show = async (label, p) => { try { await p; console.log(label, "ok"); } catch (e) { console.log(label, "->", e.name, e.code, "retryable:", e.retryable, "instanceId:", e.instanceId, "|", e.message.slice(0, 90)); } };
const dir = tempDir("busy"), a = path.join(dir, "a.db");
await L.createDatabase(a, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
const ws = new L.Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 200 });
await ws.attachInstance("a", a); await ws.executeInstance("a", "INSERT INTO t VALUES (1)"); await ws.saveWork("w");
const lock = new DatabaseSync(a); lock.exec("BEGIN EXCLUSIVE; INSERT INTO t VALUES (2)");
await show("mergeBack while another connection holds the write lock", ws.mergeBack());
lock.exec("ROLLBACK"); lock.close();
fs.writeFileSync(a, "not a database\n".repeat(100));
await show("saveWork after the file was overwritten", ws.saveWork("x"));
await show("mergeBack after the file was overwritten", ws.mergeBack());
await show("previewMerge after the file was overwritten", ws.previewMerge());
await show("syncFromSource after the file was overwritten", ws.syncFromSource());
process.exit(0);
