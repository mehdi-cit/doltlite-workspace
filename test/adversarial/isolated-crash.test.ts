// The isolated entry point with the built package and real databases: the recipe of README.md, killed at random moments.
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { WorkspaceOperationError, createDatabase, refusalOf } from "../../src/index.js";
import { openDb } from "../support/driver.js";
import { makeTempDir } from "../support/tmp.js";
import { assertFreshBuild } from "./support-unmanaged.js";

assertFreshBuild(); // the child process runs dist/
// loaded at run time: the type check runs before the build and must not need dist/
const { JobProcess, ProcessCrashedError } = (await import(new URL("../../dist/isolated/index.js", import.meta.url).href)) as typeof import("../../src/isolated/index.js");
const ends: { nativeCrash: boolean }[] = [];
const jobs = new URL("../support/isolated-jobs.mjs", import.meta.url);
const db = new JobProcess(jobs, { onCrash: (e) => ends.push(e) });
afterAll(() => db.close());
const make = (): Promise<string> => createDatabase(path.join(makeTempDir("dlw-isolated-"), "stock.db"), {
  schema: "CREATE TABLE stock(sku TEXT PRIMARY KEY, qty INTEGER NOT NULL); INSERT INTO stock VALUES ('saw', 0); CREATE TABLE applied_jobs(job_id TEXT PRIMARY KEY);"
});
const read = (file: string, sql: string): Record<string, unknown>[] => { const d = openDb(file); try { return d.prepare(sql).all() as Record<string, unknown>[]; } finally { d.close(); } };

describe("JobProcess with real databases", () => {
  it("the documented job lands exactly once, wherever the process is killed", async () => {
    const file = await make();
    const killed = new JobProcess(jobs); // its own process: a kill that comes after the last job must not hit the next test
    const attempts: number[] = [];
    const hits = (): number => attempts.filter((a) => a > 1).length;
    // at least 40 jobs; more on a machine so fast that most of them end before their kill comes
    for (let i = 1; i <= 40 || (hits() <= 10 && i <= 200); i++) attempts.push((await killed.run<{ attempt: number }>("addStock", { file, sku: "saw", qty: 1, killAfterMs: (i * 13) % 200 }, { jobId: `j${i}`, retries: 3 })).attempt);
    await killed.close();
    expect(read(file, "SELECT qty, (SELECT count(*) FROM applied_jobs) AS jobs FROM stock")).toEqual([{ qty: attempts.length, jobs: attempts.length }]);
    expect(read(file, "SELECT name FROM dolt_branches").map((r) => r.name)).toEqual(["main"]);
    expect(hits()).toBeGreaterThan(10); // the kills did hit running jobs
  }, 120_000);

  it("a refused merge and a missing file arrive as the library's own errors", async () => {
    const file = await make();
    const e = await db.run("conflict", { file }).catch((x: unknown) => x);
    expect((e as Error).name).toBe("WorkspaceOperationError");
    expect((e as WorkspaceOperationError).reports[0]?.dataConflicts).toMatchObject([{ table: "stock", count: 1 }]);
    await expect(db.run("missingFile", { file: `${file}.no` })).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
    expect(typeof refusalOf(e)).toBe("string");
  });

  it.runIf(process.platform === "win32")("a real crash of the driver is reported as a native crash, and the next job works", async () => {
    const before = ends.length;
    const e = await db.run("driverCrash", { file: await make() }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProcessCrashedError);
    expect(e).toMatchObject({ code: "PROCESS_CRASHED", nativeCrash: true });
    expect(ends.length).toBe(before + 1);
    const file = await make();
    expect(await db.run("addStock", { file, sku: "saw", qty: 2 }, { jobId: "after" })).toMatchObject({ attempt: 1 });
  });
});
