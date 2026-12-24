// Reproduction of H1-1: an agent creates a trigger whose body calls dolt_checkout; mergeBack puts it on main.
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h1-1");
const file = path.join(dir, "shop.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h1i1" });
await ws.attachInstance("shop", file);
const created = await ws.agentView().executeInstance("shop", "CREATE TRIGGER t1 AFTER INSERT ON products BEGIN SELECT dolt_checkout('main'); END");
console.log("1 trigger created in sandbox:", JSON.stringify(created));
await ws.saveWork("agent trigger");
console.log("2 mergeBack:", JSON.stringify((await ws.mergeBack()).map((o) => o.status)));
console.log("3 main triggers:", JSON.stringify(raw(file, "SELECT name FROM sqlite_master WHERE type = 'trigger'")));
try { raw(file, "INSERT INTO products(id, name) VALUES (1, 'after merge')", [], { exec: true }); console.log("4 insert on main: ok"); }
catch (e) { console.log("4 insert on main fails:", e.message); }
await ws.destroy({ discard: true });
