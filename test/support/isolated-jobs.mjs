// Jobs for the tests of doltlite-workspace/isolated. The ones that use the library load the built package (dist/), as an application would.
import fs from "node:fs";

export const echo = (input, context) => ({ input, context, pid: process.pid });
export const wait = (ms) => new Promise((r) => setTimeout(() => r(process.pid), ms));
export const notAFunction = 5;
export const giveFunction = () => () => 1;
export function fail({ name, message, fields }) { throw Object.assign(new Error(message), { name }, fields); }
export function failOddly() { throw "just a string"; }
/** Ends the process while `file` does not say that it happened often enough. */
export function crash({ file, times, how }, { attempt }) {
  fs.appendFileSync(file, "x");
  if (fs.readFileSync(file, "utf8").length <= times) {
    if (how === "exit") process.exit(3);
    process.abort();
  }
  return { attempt, pid: process.pid };
}

/** The recipe of README.md, "When the driver crashes": the job's id is stored with its work, so the work lands exactly once. */
export async function addStock({ file, sku, qty, killAfterMs }, { jobId, attempt }) {
  const { Workspace, deleteSandboxes } = await import("../../dist/index.js");
  if (attempt === 1 && killAfterMs !== undefined) {
    const { Worker } = await import("node:worker_threads"); // a thread can end the process in the middle of a synchronous driver call
    new Worker("const { workerData } = require('node:worker_threads'); setTimeout(() => process.kill(process.pid, 'SIGKILL'), workerData);", { eval: true, workerData: killAfterMs });
  }
  const sandbox = `ws-${jobId}`;
  await deleteSandboxes(file, [sandbox], { force: true });
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName: sandbox, committer: { name: "Test", email: "test@example.invalid" } });
  try {
    await ws.attachInstance("stock", file);
    const done = await ws.queryInstance("stock", "SELECT 1 FROM applied_jobs WHERE job_id = ?", [jobId]);
    if (done.length === 0) {
      await ws.executeBatch("stock", [
        { sql: "UPDATE stock SET qty = qty + ? WHERE sku = ?", params: [qty, sku] },
        { sql: "INSERT INTO applied_jobs(job_id) VALUES (?)", params: [jobId] }
      ]);
      await ws.saveWork(`job ${jobId}`);
      await ws.mergeBack();
    }
  } finally {
    await ws.destroy({ discard: true });
  }
  return { attempt, alreadyDone: attempt > 1 };
}

/** A refused merge, to see what arrives in the parent. */
export async function conflict({ file }) {
  const { Workspace } = await import("../../dist/index.js");
  const make = async () => { const w = new Workspace({ defaultSourceBranch: "main" }); await w.attachInstance("stock", file); return w; };
  const [a, b] = [await make(), await make()];
  try {
    await a.executeInstance("stock", "UPDATE stock SET qty = 100");
    await b.executeInstance("stock", "UPDATE stock SET qty = 200");
    await a.saveWork("a"); await b.saveWork("b");
    await a.mergeBack();
    await b.mergeBack();
  } finally {
    await a.destroy({ discard: true }); await b.destroy({ discard: true });
  }
}
export async function missingFile({ file }) {
  const { Workspace } = await import("../../dist/index.js");
  await new Workspace({ defaultSourceBranch: "main" }).attachInstance("x", file);
}
/** The driver's own crash (test-drive/DRIVER-CRASH.md, the second one): reading a table called stat ends the process in native code. */
export async function driverCrash({ file }) {
  const { createRequire } = await import("node:module");
  const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");
  const d = new DatabaseSync(file);
  for (const sql of ["CREATE TABLE stat(id INTEGER PRIMARY KEY)", "INSERT INTO stat VALUES (1)"]) d.exec(sql);
  d.prepare("SELECT * FROM dolt_diff_stat('HEAD', 'WORKING')").all();
  d.prepare("SELECT * FROM dolt_diff_stat").all();
  d.close();
  return "survived";
}
