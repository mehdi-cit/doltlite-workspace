// The isolated entry point: a child process runs the jobs, and its end is an error (or a repeat), never the end of the application.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { refusalOf } from "../../src/conflicts.js";
import { JobProcess, ProcessCrashedError, type JobProcessOptions, type ProcessEnd } from "../../src/isolated/index.js";
import { makeTempDir } from "../support/tmp.js";

const JOBS = new URL("../support/isolated-jobs.mjs", import.meta.url);
const open: JobProcess[] = [];
const start = (options: JobProcessOptions = {}, jobs: string | URL = JOBS): JobProcess => {
  const p = new JobProcess(jobs, { execArgv: ["--experimental-strip-types", "--no-warnings"], ...options }); // the child program is TypeScript here
  open.push(p);
  return p;
};
afterEach(async () => { await Promise.all(open.splice(0).map((p) => p.close())); });
const counter = (): string => path.join(makeTempDir("dlw-isolated-"), "count.txt");
const errorOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => { throw new Error("it succeeded"); }, (e: unknown) => e);
interface Echo { input: unknown; context: { jobId: string; attempt: number }; pid: number }

describe("JobProcess", () => {
  it("runs jobs in one other process, with data that JSON would lose", async () => {
    const db = start();
    const input = { n: 9007199254740993n, bytes: new Uint8Array([0, 255]), at: new Date(5), map: new Map([["a", 1]]) };
    const a = await db.run<Echo>("echo", input, { jobId: "job-1" });
    expect(a.input).toEqual(input);
    expect(a.context).toEqual({ jobId: "job-1", attempt: 1 });
    expect(a.pid).not.toBe(process.pid);
    const b = await db.run<Echo>("echo");
    expect(b.pid).toBe(a.pid);
    expect(b.context.jobId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a crash is a ProcessCrashedError, and the next job runs in a new process", async () => {
    const ends: ProcessEnd[] = [];
    const db = start({ onCrash: (e) => ends.push(e) });
    const { pid } = await db.run<Echo>("echo");
    const e = await errorOf(db.run("crash", { file: counter(), times: 1 }, { jobId: "j" }));
    expect(e).toBeInstanceOf(ProcessCrashedError);
    expect(e).toBeInstanceOf(LibraryError);
    expect(e).toMatchObject({ code: "PROCESS_CRASHED", jobId: "j", attempts: 1, nativeCrash: true, retryable: false });
    expect(ends).toHaveLength(1);
    expect((await db.run<Echo>("echo")).pid).not.toBe(pid);
  });

  it("repeats a job only as often as `retries` allows, with the same jobId", async () => {
    const db = start();
    const file = counter();
    expect(await db.run("crash", { file, times: 2 }, { retries: 2 })).toMatchObject({ attempt: 3 });
    const again = counter();
    expect(await errorOf(db.run("crash", { file: again, times: 9 }, { retries: 2 }))).toMatchObject({ attempts: 3 });
    expect(fs.readFileSync(again, "utf8")).toBe("xxx");
  });

  it("a process that ends without a native crash is told apart", async () => {
    expect(await errorOf(start().run("crash", { file: counter(), times: 1, how: "exit" }))).toMatchObject({ code: "PROCESS_CRASHED", exitCode: 3, signal: null, nativeCrash: false });
  });

  it("jobs that ran next to the crashing one fail or repeat too, each by its own option", async () => {
    const db = start();
    const [repeated, failed, crashed] = await Promise.allSettled([db.run("wait", 400, { retries: 1 }), db.run("wait", 400), db.run("crash", { file: counter(), times: 1 }, { retries: 1 })]);
    expect(repeated.status).toBe("fulfilled");
    expect(failed).toMatchObject({ status: "rejected", reason: { code: "PROCESS_CRASHED" } });
    expect(crashed).toMatchObject({ status: "fulfilled", value: { attempt: 2 } });
  });

  it("errors of a job arrive as the class they had and are not repeated", async () => {
    const db = start();
    const lib = await errorOf(db.run("fail", { name: "LibraryError", message: "gone", fields: { code: "FILE_NOT_FOUND", path: "/x/y.db", instanceId: "a" } }, { retries: 3 }));
    expect(lib).toBeInstanceOf(LibraryError);
    expect(lib).toMatchObject({ code: "FILE_NOT_FOUND", message: "gone", instanceId: "a", path: "/x/y.db" });
    const outcomes = [{ instanceId: "a", status: "succeeded" }, { instanceId: "b", status: "failed" }];
    const op = await errorOf(db.run("fail", { name: "WorkspaceOperationError", message: "half", fields: { operation: "mergeBack", outcomes, reports: [], problems: [] } }));
    expect(op).toBeInstanceOf(WorkspaceOperationError);
    expect(refusalOf(op)).toBe("partial");
    expect(await errorOf(db.run("fail", { name: "TypeError", message: "m", fields: { code: "X", retryable: true } }))).toMatchObject({ name: "TypeError", message: "m", code: "X", retryable: true });
    expect(await errorOf(db.run("failOddly"))).toMatchObject({ message: "just a string" });
  });

  it("refuses wrong arguments, unknown jobs and what cannot be sent", async () => {
    const db = start();
    const refused = { code: "INVALID_ARGUMENT" };
    for (const name of ["nothing", "notAFunction", "toString"]) expect(await errorOf(db.run(name))).toMatchObject(refused);
    expect(await errorOf(db.run(""))).toMatchObject(refused);
    expect(await errorOf(db.run("echo", () => 1))).toMatchObject(refused);
    expect(await errorOf(db.run("giveFunction"))).toMatchObject({ message: expect.stringContaining("could not be cloned") });
    for (const options of [{ retries: -1 }, { retries: 1.5 }, { jobId: "" }, { retrys: 1 }]) expect(await errorOf(db.run("echo", 1, options))).toMatchObject(refused);
    expect(() => new JobProcess("./jobs.js")).toThrow(/file URL/);
    expect(() => new JobProcess(JOBS, { onCrash: 1 as never })).toThrow(/onCrash/);
    expect(() => new JobProcess(JOBS, { execArgv: "x" as never })).toThrow(/execArgv/);
    expect((await db.run<Echo>("echo", 1)).input).toBe(1); // still works
  });

  it("a job module that cannot be loaded fails the job with its reason", async () => {
    const db = start({}, pathToFileURL(path.join(makeTempDir("dlw-isolated-"), "missing.mjs")));
    expect(await errorOf(db.run("echo", 1, { retries: 5 }))).toMatchObject({ code: "ERR_MODULE_NOT_FOUND" });
  });

  it("close waits for running jobs, is safe to repeat, and refuses later jobs", async () => {
    const db = start();
    const job = db.run<number>("wait", 200);
    await Promise.all([db.close(), db.close()]);
    const pid = await job;
    expect(() => process.kill(pid, 0)).toThrow(); // the process is gone
    expect(await errorOf(db.run("echo"))).toMatchObject({ code: "INVALID_ARGUMENT" });
    await new JobProcess(JOBS).close(); // never started
  });
});
