// Child process that uses the raw driver. Commands arrive as JSON lines on stdin, answers leave on stdout.
// Commands: open {file, branch?, readOnly?, busyMs?} | beginImmediate | exec {sql} | get {sql, params?} | commit | rollback | hold {ms} | close | exit
import { createRequire } from "node:module";
import readline from "node:readline";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("@dolthub/doltlite");
let db = null;

const reply = (id, ok, value) => process.stdout.write(JSON.stringify({ id, ok, value }) + "\n");

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  try {
    switch (msg.cmd) {
      case "open": {
        const target = msg.branch ? `${msg.file}@${msg.branch}` : msg.file;
        db = new DatabaseSync(target, msg.readOnly ? { readOnly: true } : undefined);
        db.exec(`PRAGMA busy_timeout = ${msg.busyMs ?? 100}`);
        return reply(msg.id, true, null);
      }
      case "beginImmediate": db.exec("BEGIN IMMEDIATE"); return reply(msg.id, true, null);
      case "exec": db.exec(msg.sql); return reply(msg.id, true, null);
      case "get": return reply(msg.id, true, db.prepare(msg.sql).get(...(msg.params ?? [])) ?? null);
      case "commit": db.exec("COMMIT"); return reply(msg.id, true, null);
      case "rollback": db.exec("ROLLBACK"); return reply(msg.id, true, null);
      case "hold": await new Promise((r) => setTimeout(r, msg.ms)); return reply(msg.id, true, null);
      case "close": if (db) db.close(); db = null; return reply(msg.id, true, null);
      case "exit": if (db) db.close(); reply(msg.id, true, null); process.exit(0);
      default: return reply(msg.id, false, `unknown command ${msg.cmd}`);
    }
  } catch (e) {
    reply(msg.id, false, { message: e.message, errcode: e.errcode });
  }
});
