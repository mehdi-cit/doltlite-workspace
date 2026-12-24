// E-1: the process segfaults. Table named "stat" or "summary", ws.diff with includeRows and includeUncommitted.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const f = path.join(tempDir("p"), "p.db");
await L.createDatabase(f, { schema: "CREATE TABLE stat(id INTEGER PRIMARY KEY)" });
const ws = new L.Workspace({ defaultSourceBranch: "main" });
await ws.attachInstance("d", f);
await ws.executeInstance("d", "INSERT INTO stat VALUES (1)");
await ws.agentView().diff({ includeRows: true, includeUncommitted: true });
console.log("diff returned");
await ws.close();
console.log("not reached: exit code 139 or 127");
