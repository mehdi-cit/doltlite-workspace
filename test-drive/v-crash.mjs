// Verification of k-4: which step crashes, and can an untrusted agent do it through agentView()? argv: mode table
import path from "node:path"; import { L, DatabaseSync, tempDir, raw } from "./lib.mjs";
const [, , mode, t] = process.argv; const f = path.join(tempDir(), "a.db");
await L.createDatabase(f, { schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, v)" });
if (mode === "raw") { const d = new DatabaseSync(f); d.exec(`CREATE TABLE "${t}"(id INTEGER PRIMARY KEY, v); INSERT INTO "${t}" VALUES (1,2)`); try { console.log(d.prepare(`SELECT * FROM "dolt_diff_${t}" WHERE to_commit = ? LIMIT 5`).all("WORKING").length); } catch (e) { console.log("error", e.message); } d.close(); console.log("closed"); }
else { const ws = new L.Workspace({ defaultSourceBranch: "main" }); await ws.attachInstance("a", f); const a = ws.agentView();
  if (mode === "agent-diff") { await a.executeInstance("a", `CREATE TABLE "${t}"(id INTEGER PRIMARY KEY, v)`); await a.executeInstance("a", `INSERT INTO "${t}" VALUES (1,2)`); await a.diff({ includeRows: true, includeUncommitted: true }); }
  if (mode === "agent-sql") { await a.executeInstance("a", `CREATE TABLE "${t}"(id INTEGER PRIMARY KEY, v)`); await a.executeInstance("a", `INSERT INTO "${t}" VALUES (1,2)`); console.log((await a.queryInstance("a", `SELECT * FROM "dolt_diff_${t}" WHERE to_commit = 'WORKING'`).catch((e) => e.message))); }
  console.log("agent done"); await ws.destroy({ discard: true }); console.log("destroyed"); }
