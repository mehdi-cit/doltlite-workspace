// A NUL inside a path: is it refused, or does the library act on the shortened path?
import fs from "node:fs"; import path from "node:path"; import { L, tempDir, raw } from "./lib.mjs";
const dir = tempDir(); process.chdir(dir); const say = async (n, p) => console.log(n, "->", await p().then((v) => "OK " + JSON.stringify(v)?.slice(0, 80), (e) => `${e.name} ${e.code} ${String(e.message).slice(0, 70)}`), "| files:", fs.readdirSync(dir).join(" "));
await say("createDatabase('a\\0b')", () => L.createDatabase("a\0b", { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY)" }));
await L.createDatabase(path.join(dir, "real.db"), { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY)" });
for (const n of ["listBranches", "listSandboxes", "compactDatabase"]) await say(`${n}('real.db\\0.txt')`, () => L[n](path.join(dir, "real.db") + "\0.txt"));
await say("attach('real.db\\0.txt')", async () => { const ws = new L.Workspace({ defaultSourceBranch: "main" }); await ws.attachInstance("a", path.join(dir, "real.db") + "\0.txt"); return (await ws.destroy(), "attached"); });
await say("new DoltLiteInstance('s\\0t').execute", async () => { const i = new L.DoltLiteInstance("s\0t", L.doltliteAdapter); const r = await i.query("SELECT 1"); await i.close(); return r; });
