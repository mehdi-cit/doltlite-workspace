// Entry point "doltlite-workspace/isolated": run database work in a child process, so that a crash of the native driver ends that
// process and not the application. A native crash cannot be caught inside the process it happens in (test-drive/DRIVER-CRASH.md).
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { LibraryError, WorkspaceOperationError } from "../errors.js";
import { checkOptionNames } from "../internal/options.js";
import type { ConflictReport, InstanceOutcome } from "../types.js";
import type { ChildMessage, ParentMessage, SentError } from "./protocol.js";

/** What a job function gets as its second argument. */
export interface JobContext {
  /** The same for every attempt of one job: use it to recognise work that already landed, and to name the sandbox. */
  jobId: string;
  /** 1 for the first attempt; higher when the job is repeated because the process ended during an earlier one. */
  attempt: number;
}

export interface RunOptions {
  /** How often to repeat the job in a new process when the process ends during it. Only for jobs that are safe to repeat. Default: 0. */
  retries?: number;
  /** Identifies the job over all its attempts, also after a restart of your application. Default: a random UUID. */
  jobId?: string;
}

/** Why the child process ended. */
export interface ProcessEnd {
  /** The exit code; null when a signal ended the process. On Windows 3221225477 (0xC0000005) is a memory access error. */
  exitCode: number | null;
  signal: string | null;
  /** True when the end looks like a crash of native code (the driver), false for `process.exit`, a kill or memory exhaustion. */
  nativeCrash: boolean;
}

export interface JobProcessOptions {
  /** Called each time the child process ends unexpectedly, for logging. The next job starts a new process. */
  onCrash?: (end: ProcessEnd) => void;
  /** Node options of the child process (for example `["--max-old-space-size=4096"]`). Default: the ones of this process. */
  execArgv?: readonly string[];
}

/**
 * The process that ran the job ended before the job answered. Whether the job's work reached the source branch is NOT known: it may
 * have ended just after the merge. Check that before you repeat it, or make the job safe to repeat and use `retries`.
 */
export class ProcessCrashedError extends LibraryError implements ProcessEnd {
  readonly jobId: string;
  /** How many times the job was started. */
  readonly attempts: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly nativeCrash: boolean;

  constructor(jobId: string, attempts: number, end: ProcessEnd) {
    super(
      "PROCESS_CRASHED",
      `The database process ended during the job (${end.signal === null ? `exit code ${String(end.exitCode)}` : `signal ${end.signal}`}${end.nativeCrash ? ", a crash of the native driver" : ""}), attempt ${attempts}. ` +
        "The database files are intact, but whether the job's work was merged is not known: check before you repeat it."
    );
    this.name = "ProcessCrashedError";
    this.jobId = jobId;
    this.attempts = attempts;
    this.exitCode = end.exitCode;
    this.signal = end.signal;
    this.nativeCrash = end.nativeCrash;
  }
}

/** Exit code of a Windows process ended by an exception (0xC...), and of `abort()` in Node on Windows. */
const isNativeCrash = (exitCode: number | null, signal: string | null): boolean =>
  signal === null ? exitCode !== null && (exitCode >= 0xc0000000 || exitCode === 134) : ["SIGSEGV", "SIGBUS", "SIGILL", "SIGABRT", "SIGFPE", "SIGTRAP"].includes(signal);

/** An error of a job, as the class it had in the child process: `instanceof` and `refusalOf` work on it. */
function rebuild(sent: SentError): Error {
  const f = sent.fields;
  let error: Error;
  if (sent.name === "LibraryError") {
    error = new LibraryError(f.code as LibraryError["code"], sent.message, f.instanceId as string | undefined, f.path === undefined ? {} : { path: f.path as string });
  } else if (sent.name === "WorkspaceOperationError") {
    error = new WorkspaceOperationError(
      f.operation as string, sent.message, (f.outcomes ?? []) as InstanceOutcome[], (f.reports ?? []) as ConflictReport[], (f.problems ?? []) as string[], f.timedOut === true, f.conflictsChanged === true
    );
  } else {
    error = Object.assign(new Error(sent.message), f);
    error.name = sent.name;
  }
  if (sent.stack !== undefined) error.stack = sent.stack; // where it happened in the child
  return error;
}

interface Pending { message: ParentMessage; retries: number; resolve: (value: unknown) => void; reject: (error: Error) => void }

/**
 * Runs the functions a module of yours exports ("jobs") in one child process, which is started when it is needed and stays for the
 * next jobs. When the process ends during a job, the job is repeated in a new process (`retries`) or fails with
 * ProcessCrashedError; your application goes on. Jobs started together run together, as in any Node process, and share its fate.
 *
 *   const db = new JobProcess(new URL("./db-jobs.js", import.meta.url));
 *   const order = await db.run("placeOrder", { sku: "saw", qty: 1 }, { jobId: requestId, retries: 2 });
 *   await db.close();
 */
export class JobProcess {
  private readonly module: string;
  private readonly options: JobProcessOptions;
  private readonly pending = new Map<number, Pending>();
  private child: ChildProcess | undefined;
  private ready = false;
  private runs = 0;
  private closing: Promise<void> | undefined;
  private onIdle: (() => void) | undefined;

  /** `jobs`: the file URL of the module that exports the job functions. */
  constructor(jobs: string | URL, options: JobProcessOptions = {}) {
    checkOptionNames(options, ["onCrash", "execArgv"]);
    if (options.onCrash !== undefined && typeof options.onCrash !== "function") throw new LibraryError("INVALID_ARGUMENT", "onCrash must be a function.");
    if (options.execArgv !== undefined && !(Array.isArray(options.execArgv) && options.execArgv.every((a) => typeof a === "string"))) throw new LibraryError("INVALID_ARGUMENT", "execArgv must be an array of strings.");
    const url = String(jobs);
    if (!url.startsWith("file:")) throw new LibraryError("INVALID_ARGUMENT", 'jobs must be a file URL, for example new URL("./db-jobs.js", import.meta.url).');
    this.module = url;
    this.options = options;
  }

  /**
   * Run the exported function `name` with `(input, { jobId, attempt })` and return what it returns. Input and result are copied between
   * the processes (structured clone: plain data, dates, maps, bytes and big integers; no functions, no open workspace).
   * An error the job throws arrives as the same class and is never repeated.
   */
  run<T = unknown>(name: string, input?: unknown, options: RunOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      checkOptionNames(options, ["retries", "jobId"]);
      const { retries = 0, jobId = randomUUID() } = options;
      if (typeof name !== "string" || name.length === 0) throw new LibraryError("INVALID_ARGUMENT", "The job name must be a non-empty string.");
      if (!Number.isSafeInteger(retries) || retries < 0) throw new LibraryError("INVALID_ARGUMENT", "retries must be a whole number of 0 or more.");
      if (typeof jobId !== "string" || jobId.length === 0) throw new LibraryError("INVALID_ARGUMENT", "jobId must be a non-empty string.");
      if (this.closing !== undefined) throw new LibraryError("INVALID_ARGUMENT", "This JobProcess is closed.");
      const run = ++this.runs;
      this.pending.set(run, { message: { run, name, input, jobId, attempt: 1 }, retries, resolve: resolve as (value: unknown) => void, reject });
      this.start(run);
    });
  }

  /** Wait for the running jobs, then end the child process. Safe to call twice; later `run` calls are refused. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      if (this.pending.size > 0) await new Promise<void>((resolve) => { this.onIdle = resolve; });
      const child = this.child;
      this.child = undefined;
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
      const ended = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
      child.ref();
      if (child.connected) child.disconnect(); // the child ends itself
      await ended;
    })();
    return this.closing;
  }

  /** Send one job, or start the process first: every pending job is sent when it is ready. */
  private start(run: number): void {
    if (this.child === undefined) this.spawn();
    this.keepAlive();
    if (this.ready) this.send(run);
  }

  private spawn(): void {
    this.ready = false;
    const program = new URL(import.meta.url.endsWith(".ts") ? "./child.ts" : "./child.js", import.meta.url);
    const child = fork(fileURLToPath(program), [this.module], { serialization: "advanced", ...(this.options.execArgv === undefined ? {} : { execArgv: [...this.options.execArgv] }) });
    this.child = child;
    child.on("message", (message: ChildMessage) => { if (this.child === child) this.receive(message); });
    // "exit" can come before the last messages were read; "close" waits for the streams, and "disconnect" for the channel
    let end: ProcessEnd | undefined;
    const settle = (): void => { if (end !== undefined && !child.connected && this.child === child) this.ended(end); };
    child.on("exit", (exitCode, signal) => { end = { exitCode, signal, nativeCrash: isNativeCrash(exitCode, signal) }; settle(); });
    child.on("disconnect", settle);
    child.on("error", (error) => { if (child.pid === undefined && this.child === child) this.failAll(error); }); // the process could not be started
  }

  private send(run: number): void {
    const job = this.pending.get(run);
    if (job === undefined || this.child?.connected !== true) return; // not connected any more: `ended` deals with the job
    try {
      this.child.send(job.message, () => undefined); // a failed write means that the process has ended: `ended` follows
    } catch (error) {
      this.settle(run, (j) => j.reject(new LibraryError("INVALID_ARGUMENT", `The input of the job "${job.message.name}" cannot be sent to another process: ${(error as Error).message}`)));
    }
  }

  private receive(message: ChildMessage): void {
    if (message.type === "ready") {
      this.ready = true;
      for (const run of [...this.pending.keys()]) this.send(run);
    } else if (message.type === "load-failed") {
      this.failAll(rebuild(message.error));
    } else if (message.type === "unknown-job") {
      this.settle(message.run, (j) => j.reject(new LibraryError("INVALID_ARGUMENT", `The job module exports no function "${j.message.name}".`)));
    } else if (message.type === "done") {
      this.settle(message.run, (j) => j.resolve(message.value));
    } else {
      this.settle(message.run, (j) => j.reject(rebuild(message.error)));
    }
  }

  /** The process ended by itself: repeat what may be repeated, fail the rest. */
  private ended(end: ProcessEnd): void {
    this.child = undefined;
    this.ready = false;
    const again: number[] = [];
    for (const [run, job] of [...this.pending]) {
      if (job.message.attempt <= job.retries) {
        job.message = { ...job.message, attempt: job.message.attempt + 1 };
        again.push(run);
      } else {
        this.settle(run, (j) => j.reject(new ProcessCrashedError(j.message.jobId, j.message.attempt, end)));
      }
    }
    for (const run of again) this.start(run);
    this.options.onCrash?.(end);
  }

  private failAll(error: Error): void {
    const child = this.child;
    this.child = undefined;
    this.ready = false;
    if (child?.connected === true) child.disconnect();
    for (const run of [...this.pending.keys()]) this.settle(run, (j) => j.reject(error));
  }

  private settle(run: number, how: (job: Pending) => void): void {
    const job = this.pending.get(run);
    if (job === undefined) return;
    this.pending.delete(run);
    how(job);
    this.keepAlive();
    if (this.pending.size === 0) this.onIdle?.();
  }

  /** An idle child process must not keep the application running. */
  private keepAlive(): void {
    const child = this.child;
    if (child === undefined) return;
    if (this.pending.size > 0) {
      child.ref();
      child.channel?.ref();
    } else {
      child.unref();
      child.channel?.unref();
    }
  }
}
