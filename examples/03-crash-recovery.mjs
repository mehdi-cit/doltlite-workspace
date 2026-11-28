// Crash recovery: a process does some work and dies without cleaning up. A new process resumes the same sandbox,
// finds the unsaved work still there, and finishes the job. The library keeps nothing about your workspace, so YOU persist the
// sandbox name, the file paths and the source branch (here: constants and arguments).
// Run: node examples/03-crash-recovery.mjs   (after npm run build)
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Workspace } from "doltlite-workspace";
import { createDemo } from "./_demo-db.mjs";

const SANDBOX = "ws-nightly-import"; // your own workspace configuration, persisted by you
const options = { defaultSourceBranch: "main", sandboxBranchName: SANDBOX };

if (process.argv[2] === "worker") {
  // ---- the process that dies -------------------------------------------------------------------------------------
  const [catalog, billing] = process.argv.slice(3);
  const ws = new Workspace(options);
  await ws.attachInstance("catalog", catalog);
  await ws.attachInstance("billing", billing);
  await ws.executeInstance("catalog", "UPDATE products SET price_cents = 1234 WHERE id = 2");
  await ws.saveWork("saved before the crash");
  await ws.executeInstance("billing", "UPDATE invoices SET status = 'paid' WHERE id = 1"); // not saved yet
  console.log("worker: crashing now, without merging or destroying anything");
  process.exit(1);
}

// ---- the process that recovers ---------------------------------------------------------------------------------------
const demo = createDemo();
const crashed = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "worker", demo.catalog, demo.billing], { encoding: "utf8" });
process.stdout.write(crashed.stdout);
console.log("worker exit code:", crashed.status);

const ws = new Workspace(options); // the same sandbox name
try {
  // resume: true attaches to the existing sandbox, with its uncommitted work. Pass the same source-branch values as before.
  await ws.attachInstance("catalog", demo.catalog, { resume: true });
  await ws.attachInstance("billing", demo.billing, { resume: true });
  for (const s of await ws.status()) console.log(`after the crash ${s.id}: unmerged commits = ${s.unmergedCommits}, uncommitted tables = ${s.uncommitted.map((u) => u.table_name).join(", ") || "none"}`);

  await ws.saveWork("finish the unsaved work");
  const outcomes = await ws.mergeBack(); // idempotent: safe to call again after any interruption
  console.log("mergeBack:", outcomes.map((o) => `${o.instanceId}=${o.status}`).join(", "));
  await ws.destroy();
  console.log("done");
} catch (error) {
  await ws.destroy({ discard: true }).catch(() => undefined);
  throw error;
} finally {
  demo.cleanup();
}
