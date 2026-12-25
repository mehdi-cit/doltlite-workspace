// db-jobs.ts: the database work. It runs in the child process of JobProcess, so a crash of the driver ends only that process.
// Every exported function is a job. A job may be started again at any time: it finds out by itself whether it is already done.
import { Workspace, deleteSandboxes, listSandboxes, refusalOf } from "doltlite-workspace";
import type { JobContext } from "doltlite-workspace/isolated";

// The database needs this table, once:  CREATE TABLE applied_jobs(job_id TEXT PRIMARY KEY);
// The path comes from your configuration, never from a request.
const databaseFile = (): string => {
  const file = process.env.SHOP_DB;
  if (file === undefined) throw new Error("SHOP_DB is not set.");
  return file;
};

/** `seen` is the price the user had on the screen: the job uses it to notice that somebody else changed it meanwhile. */
export interface PriceChange { sku: string; price: number; seen: number }

export type JobAnswer =
  | { state: "saved" }
  | { state: "changed"; current: number }       // somebody else was faster: the user has to choose
  | { state: "refused"; problems: string[] };   // the user has to correct the input

/** Do `work` in a fresh sandbox made for this job. The input is stored by the caller, so the sandbox can always be thrown away. */
async function inSandbox<T>(jobId: string, work: (ws: Workspace) => Promise<T>): Promise<T> {
  const sandboxBranchName = `ws-${jobId}`;
  await deleteSandboxes(databaseFile(), [sandboxBranchName], { force: true }); // left by an attempt that was cut off
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName });
  try {
    await ws.attachInstance("shop", databaseFile());
    return await work(ws);
  } finally {
    await ws.destroy({ discard: true });
  }
}

const isApplied = async (ws: Workspace, jobId: string): Promise<boolean> =>
  (await ws.queryInstance("shop", "SELECT 1 FROM applied_jobs WHERE job_id = ?", [jobId])).length > 0;

export async function changePrice({ sku, price, seen }: PriceChange, { jobId }: JobContext): Promise<JobAnswer> {
  for (let round = 1; ; round++) {
    try {
      return await inSandbox(jobId, async (ws): Promise<JobAnswer> => {
        if (await isApplied(ws, jobId)) return { state: "saved" };              // an earlier attempt had merged
        if (!Number.isSafeInteger(price) || price <= 0) return { state: "refused", problems: ["The price must be a whole number above 0."] };
        const [row] = (await ws.queryInstance("shop", "SELECT price FROM products WHERE sku = ?", [sku])) as { price: number }[];
        if (row === undefined) return { state: "refused", problems: ["This product does not exist (any more)."] };
        if (row.price !== seen) return { state: "changed", current: row.price };
        await ws.executeBatch("shop", [
          { sql: "UPDATE products SET price = ? WHERE sku = ?", params: [price, sku] },
          { sql: "INSERT INTO applied_jobs(job_id) VALUES (?)", params: [jobId] }  // in the same merge as the work
        ]);
        await ws.saveWork(`job ${jobId}`);
        await ws.mergeBack();
        return { state: "saved" };
      });
    } catch (error) {
      // somebody merged the same row in this very moment: start again from their data, and the check of `seen` finds it
      if (refusalOf(error) !== "conflicts" || round === 3) throw error;
    }
  }
}

/** Before a job is dropped: was it saved after all? Also removes what a cut-off attempt left behind. */
export async function wasSaved(_input: unknown, { jobId }: JobContext): Promise<boolean> {
  const saved = await inSandbox(jobId, (ws) => isApplied(ws, jobId));
  if ((await listSandboxes(databaseFile())).some((s) => s.name === `ws-${jobId}`)) throw new Error("The sandbox of the job is still there.");
  return saved;
}
