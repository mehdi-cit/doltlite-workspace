// db-service.ts: runs in your application. It accepts work, survives crashes, and always has an answer for the user.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { JobProcess, type JobProcessOptions } from "doltlite-workspace/isolated";
import { attempt, type Failure } from "./failures.ts";
import type { JobAnswer } from "./db-jobs.ts";

export type Choice = "tryAgain" | "edit" | "useMine" | "keepTheirs" | "giveUp";

/** What the user is told. Every request ends in one of these; none ends in silence. */
export type Answer =
  | { state: "saved" | "dropped"; jobId: string; message: string }
  | { state: "working"; jobId: string; message: string }       // send the same request again to ask for the result
  | { state: "open"; jobId: string; message: string; choices: Choice[]; details: string[]; theirs?: number };

/** Choices that cannot lose or double anything. There is no "edit" where the first version may already have been saved. */
const CHOICES: Record<Failure["next"], Choice[]> = {
  repeat: ["tryAgain", "giveUp"],
  finish: ["tryAgain"],
  check: ["tryAgain", "giveUp"],   // both find out first whether it was saved
  decide: ["tryAgain", "giveUp"],
  correct: ["edit", "giveUp"],
  report: ["tryAgain", "giveUp"]
};

interface Entry { jobId: string; job: string; input: object }

export interface ServiceOptions {
  /** The module with the jobs. */
  jobs: URL;
  /** A folder for requests that are not finished. They contain what users typed: protect it like the database. */
  journal: string;
  /** Gets no user input. Alert somebody on "crash", and on "failure" with next "report". */
  log: (event: "crash" | "failure" | "journal", data: object) => void;
  /** After this time the user gets "working" instead of waiting on. Default: 10 seconds. */
  answerWithinMs?: number;
  execArgv?: JobProcessOptions["execArgv"];
}

export class DatabaseService {
  private readonly db: JobProcess;
  private readonly options: ServiceOptions;
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Promise<Answer>>();
  private readonly offered = new Map<string, { choices: Choice[]; theirs?: number }>();

  constructor(options: ServiceOptions) {
    this.options = options;
    this.db = new JobProcess(options.jobs, {
      onCrash: (end) => options.log("crash", end),
      ...(options.execArgv === undefined ? {} : { execArgv: options.execArgv })
    });
    fs.mkdirSync(options.journal, { recursive: true });
    for (const name of fs.readdirSync(options.journal).filter((n) => n.endsWith(".json"))) {
      const entry = JSON.parse(fs.readFileSync(path.join(options.journal, name), "utf8")) as Entry; // damaged: fail loudly at the start
      this.entries.set(entry.jobId, entry);
    }
  }

  /** Call once at the start, before new requests: finishes what a crash, a power loss or a restart interrupted. */
  async recover(): Promise<Answer[]> {
    const answers: Answer[] = [];
    for (const entry of [...this.entries.values()]) answers.push(await this.start(entry));
    return answers;
  }

  /**
   * Accept a request. It throws only when nothing was accepted (the journal cannot be written, a bad id). `jobId` is the id of the
   * request: a request that is sent twice, by a double click or a retry in the network, is done once.
   */
  async submit(job: string, input: object, jobId: string = randomUUID()): Promise<Answer> {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(jobId)) throw new Error("The job id is not valid."); // it becomes a file name and a branch name
    const known = this.entries.get(jobId);
    if (known !== undefined && (known.job !== job || JSON.stringify(known.input) !== JSON.stringify(input))) throw new Error("This id belongs to another request.");
    const entry = known ?? { jobId, job, input };
    if (known === undefined) this.store(entry); // first on disk, then the work
    return this.limited(jobId, this.start(entry));
  }

  /** The user picked one of the offered choices. "edit" needs the corrected input. Check that it is the user who sent the job. */
  async choose(jobId: string, choice: Choice, corrected?: object): Promise<Answer> {
    const entry = this.entries.get(jobId);
    const offer = this.offered.get(jobId);
    if (entry === undefined || offer === undefined || !offer.choices.includes(choice)) throw new Error("This choice is not possible (any more).");
    if (choice === "giveUp" || choice === "keepTheirs") return this.limited(jobId, this.once(jobId, () => this.drop(entry, offer.choices)));
    let next = entry;
    if (choice === "edit") {
      if (corrected === undefined) throw new Error("The corrected input is missing.");
      next = { ...entry, input: corrected };
    }
    if (choice === "useMine") next = { ...entry, input: { ...entry.input, seen: offer.theirs } }; // they saw the other value and decided
    if (next !== entry) this.store(next);
    return this.limited(jobId, this.start(next));
  }

  /** At shutdown: waits for running jobs. What is still open is in the journal. */
  async close(): Promise<void> {
    await Promise.all(this.running.values());
    await this.db.close();
  }

  /** One run per job at a time: a second caller gets the result of the first. */
  private once(jobId: string, work: () => Promise<Answer>): Promise<Answer> {
    const current = this.running.get(jobId);
    if (current !== undefined) return current;
    this.offered.delete(jobId);
    const run = work().finally(() => this.running.delete(jobId));
    this.running.set(jobId, run);
    return run;
  }

  private start(entry: Entry): Promise<Answer> {
    return this.once(entry.jobId, async () => {
      const { jobId } = entry;
      // `retries` repeats after a crash, `attempt` while a file is busy; the job itself makes sure that it lands once
      const result = await attempt(() => this.db.run<JobAnswer>(entry.job, entry.input, { jobId, retries: 2 }), (failure) => this.report(jobId, failure));
      if (!result.ok) {
        const { next, message } = result.failure;
        return this.open(jobId, next === "check" ? "It is not certain yet that your change was saved. You can safely try again: it is never done twice." : message, CHOICES[next], []);
      }
      const answer = result.value;
      if (answer.state === "refused") return this.open(jobId, "This cannot be saved. Please correct it.", ["edit", "giveUp"], answer.problems);
      if (answer.state === "changed") return this.open(jobId, "Somebody else changed this in the meantime. Which version do you want to keep?", ["useMine", "keepTheirs"], [], answer.current);
      try { this.forget(jobId); } catch (error) { this.journalFailed(jobId, error); } // harmless: the next start finds that it is saved
      return { state: "saved", jobId, message: "Your change is saved." };
    });
  }

  private async drop(entry: Entry, choices: Choice[]): Promise<Answer> {
    const { jobId } = entry;
    const result = await attempt(() => this.db.run<boolean>("wasSaved", undefined, { jobId, retries: 2 }), (failure) => this.report(jobId, failure));
    if (!result.ok) return this.open(jobId, "This could not be dropped yet. Please try again in a moment.", choices, []);
    try {
      this.forget(jobId);
    } catch (error) { // never say "dropped" while it is still stored: the next start would run it
      this.journalFailed(jobId, error);
      return this.open(jobId, "This could not be dropped yet. Please try again in a moment.", choices, []);
    }
    return result.value
      ? { state: "saved", jobId, message: "Your change had already been saved, so it could not be dropped." }
      : { state: "dropped", jobId, message: "Your change was dropped. Nothing was saved." };
  }

  private open(jobId: string, message: string, choices: Choice[], details: string[], theirs?: number): Answer {
    this.offered.set(jobId, { choices, ...(theirs === undefined ? {} : { theirs }) });
    return { state: "open", jobId, message, choices, details, ...(theirs === undefined ? {} : { theirs }) };
  }

  private async limited(jobId: string, run: Promise<Answer>): Promise<Answer> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Answer>((resolve) => {
      timer = setTimeout(() => resolve({ state: "working", jobId, message: "This takes longer than usual. Your change is kept and still being worked on." }), this.options.answerWithinMs ?? 10_000);
    });
    try { return await Promise.race([run, late]); } finally { clearTimeout(timer); }
  }

  private report(jobId: string, failure: Failure): void {
    const { code } = failure.error as { code?: unknown };
    this.options.log("failure", { jobId, next: failure.next, code }); // no message and no details: they can contain personal data
  }

  private journalFailed(jobId: string, error: unknown): void {
    this.options.log("journal", { jobId, code: (error as { code?: unknown }).code });
  }

  /** Written completely or not at all: a new file, synced, then renamed over the old one. */
  private store(entry: Entry): void {
    const file = path.join(this.options.journal, `${entry.jobId}.json`);
    const handle = fs.openSync(`${file}.tmp`, "w", 0o600);
    try { fs.writeFileSync(handle, JSON.stringify(entry)); fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.renameSync(`${file}.tmp`, file);
    this.entries.set(entry.jobId, entry);
  }

  private forget(jobId: string): void {
    fs.rmSync(path.join(this.options.journal, `${jobId}.json`), { force: true });
    this.entries.delete(jobId);
  }
}
