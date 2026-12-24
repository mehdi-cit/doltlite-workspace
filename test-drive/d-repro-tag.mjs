// Kill a process that attaches and ends sandboxes; then clean up as documented and count source tags nothing removes.
import path from "node:path"; import { spawn } from "node:child_process";
import { L, raw, tempDir, rng } from "./lib.mjs";
const file = process.argv[3];
if (process.argv[2] === "child") { process.stdout.write("go"); for (;;) { const ws = new L.Workspace({ defaultSourceBranch: "main" }); await ws.attachInstance("a", file); await ws.destroy(); } }
const db = path.join(tempDir("tag"), "a.db"), r = rng(11), KILLS = 60;
await L.createDatabase(db, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
for (let i = 0; i < KILLS; i++) {
  const c = spawn(process.execPath, [import.meta.filename, "child", db], { stdio: ["ignore", "pipe", "inherit"] });
  c.stdout.once("data", () => setTimeout(() => c.kill("SIGKILL"), r.next() * 200));
  await new Promise((res) => c.on("exit", res));
  await L.deleteSandboxes(db, (await L.listSandboxes(db)).map((s) => s.name), { force: true });
}
console.log(`seed 11, ${KILLS} kills: sandboxes ${(await L.listSandboxes(db)).length}, source tags left ${raw(db, "SELECT count(*) AS n FROM dolt_tags")[0].n}`);
