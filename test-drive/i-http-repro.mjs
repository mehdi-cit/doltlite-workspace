// Reduction of I3 (tester T4): N clients, M sequential POSTs each, optional aborts; keep-alive or one connection per request.
// Usage: node i-http-repro.mjs <clients> <perClient> <keepAlive:0|1> <aborts:0|1>. Prints one JSON line.
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as L from "../dist/index.js";
const [clients, per, keep, aborts] = process.argv.slice(2).map(Number);
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.TEMP ?? "/tmp", "i3r-")));
const file = path.join(dir, "items.db");
await L.createDatabase(file, { schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: { name: "S", email: "s@example.invalid" } });
const srv = spawn(process.execPath, [path.join(import.meta.dirname, "i-http-server.mjs"), file], { stdio: ["ignore", "pipe", "pipe"] });
const port = await new Promise((ok) => srv.stdout.on("data", (d) => { const m = /PORT (\d+)/.exec(String(d)); if (m) ok(Number(m[1])); }));
const agent = keep ? new http.Agent({ keepAlive: true, maxSockets: clients }) : false;
const codes = {}; let health = { n: 0, bad: 0, max: 0 }, stop = false;
const req = (key, abort) => new Promise((ok) => {
  const body = JSON.stringify({ name: `item-${key}` });
  const r = http.request({ host: "127.0.0.1", port, method: "POST", path: `/item/${key}`, agent, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => ok(String(res.statusCode))); });
  r.on("error", (e) => ok(e.code ?? "error"));
  r.end(body);
  if (abort) setTimeout(() => r.destroy(), 5);
});
const probe = (async () => { while (!stop) { const t = performance.now(); await new Promise((ok) => http.get({ host: "127.0.0.1", port, path: "/health", agent: false }, (res) => { res.resume(); res.on("end", ok); }).on("error", () => { health.bad++; ok(); })); health.n++; health.max = Math.max(health.max, performance.now() - t); await new Promise((r) => setTimeout(r, 50)); } })();
const t0 = performance.now();
await Promise.all(Array.from({ length: clients }, async (_, w) => { for (let i = 0; i < per; i++) { const key = w * per + i + 1; const c = await req(key, aborts && i % 10 === 3); codes[c] = (codes[c] ?? 0) + 1; } }));
stop = true; await probe;
srv.kill();
console.log(JSON.stringify({ clients, per, keep, aborts, seconds: Math.round((performance.now() - t0) / 100) / 10, codes, health: { ...health, max: Math.round(health.max) } }));
