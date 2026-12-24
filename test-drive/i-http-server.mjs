// Helper of I3 (tester T4): an HTTP server, one workspace per request. POST /item/<n> adds one row to items.db on main.
// Usage: node i-http-server.mjs <file>. Prints "PORT <n>" when listening.
import http from "node:http";
import * as L from "../dist/index.js";

const file = process.argv[2];
const COMMITTER = { name: "HTTP service", email: "service@example.invalid" };
let inflight = 0, served = 0;
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

async function addItem(key, name) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  try {
    await ws.attachInstance("items", file);
    await ws.executeInstance("items", "INSERT INTO items(id, name) VALUES (?, ?)", [key, name]);
    await ws.saveWork(`item ${key}`);
    const deadline = Date.now() + 20_000;
    for (;;) {
      try { await ws.mergeBack(); break; }
      catch (e) {
        const again = e?.retryable === true || e?.outcomes?.some((o) => o.error?.retryable);
        if (!again || Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 20));
      }
    }
    await ws.destroy();
  } catch (e) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
  if (req.method === "GET" && url.pathname === "/stats") return json(res, 200, { inflight, served });
  const m = /^\/item\/(\d{1,9})$/.exec(url.pathname);
  if (req.method !== "POST" || !m) return json(res, 404, { error: "not found" });
  let body = "";
  try { for await (const chunk of req) body += chunk; } catch { return; }   // the client went away while sending
  let name;
  try { name = JSON.parse(body).name; } catch { return json(res, 400, { error: "bad json" }); }
  if (typeof name !== "string" || !/^[a-z0-9-]{1,40}$/.test(name)) return json(res, 400, { error: "bad name" });
  inflight++;
  try {
    await addItem(Number(m[1]), name);
    served++;
    json(res, 201, { key: Number(m[1]) });
  } catch (e) {
    json(res, 500, { code: typeof e?.code === "string" ? e.code : "INTERNAL" });
  } finally {
    inflight--;
  }
});
server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));
