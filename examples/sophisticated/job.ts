// The job record (GUIDE 7.4): durable, written before the first attach and after every step, so a killed process can resume.
import * as fs from "node:fs";
import * as path from "node:path";
import { toJsonValue } from "doltlite-workspace";
import { DB_IDS, type Files } from "./databases.ts";
import type { JobState } from "./save.ts";

export type JobFileState = JobState | "abandoned";
export const JOB_STATES: readonly JobFileState[] = ["started", "saved", "constraints-fixed", "conflicts-resolved", "rules-fixed", "merged", "done", "abandoned"];

export interface StoredQuestion { kind: string; questions: unknown; decisions: unknown }

export interface Job {
  id: string;
  sandboxBranchName: string;
  sourceBranch: "main";
  files: Files;
  state: JobFileState;
  peer: { burst1: "pending" | "uncommitted" | "done"; burst2: "pending" | "done" };
  questions: StoredQuestion[];
  decisions: unknown[];
  changeSet: unknown;
  /** content hash of the hidden audit_log before the app wrote anything (the baseline of the integrity check) */
  auditLogHash?: string;
}

export const JOB_ID = "job-0001";
export const SANDBOX_NAME = "ws-soph-0001";

export const jobPath = (dir: string): string => path.join(dir, "job.json");
export const auditPath = (dir: string, id: string): string => path.join(dir, "audit", `${id}.json`);

export function newJob(files: Files): Job {
  return {
    id: JOB_ID, sandboxBranchName: SANDBOX_NAME, sourceBranch: "main", files, state: "started",
    peer: { burst1: "pending", burst2: "pending" }, questions: [], decisions: [], changeSet: null
  };
}

/** Atomic: write a temporary file, then rename it over the record. The app creates the folder; the library never does. */
export function writeJob(dir: string, job: Job): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${jobPath(dir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(toJsonValue(job), null, 2));
  fs.renameSync(tmp, jobPath(dir));
}

/** The record is untrusted input after a crash: check it with an allowlist before using any of it. */
export function readJob(dir: string, expectedFiles: Files): Job | undefined {
  if (!fs.existsSync(jobPath(dir))) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(jobPath(dir), "utf8"));
  if (typeof raw !== "object" || raw === null) throw new Error("job.json is not an object");
  const j = raw as Record<string, unknown>;
  if (j.id !== JOB_ID) throw new Error("job.json has an unknown job id");
  if (typeof j.sandboxBranchName !== "string" || !/^ws-soph-[a-z0-9]{1,16}$/.test(j.sandboxBranchName)) throw new Error("job.json has a bad sandbox name");
  if (j.sourceBranch !== "main") throw new Error("job.json has an unexpected source branch");
  if (typeof j.state !== "string" || !JOB_STATES.includes(j.state as JobFileState)) throw new Error("job.json has an unknown state");
  const files = j.files as Record<string, unknown> | undefined;
  for (const id of DB_IDS) if (files?.[id] !== expectedFiles[id]) throw new Error(`job.json names another file for ${id}`);
  const peer = j.peer as { burst1?: unknown; burst2?: unknown } | undefined;
  if (!["pending", "uncommitted", "done"].includes(String(peer?.burst1)) || !["pending", "done"].includes(String(peer?.burst2))) throw new Error("job.json has a bad peer record");
  if (!Array.isArray(j.questions) || !Array.isArray(j.decisions)) throw new Error("job.json has bad question records");
  if (j.auditLogHash !== undefined && (typeof j.auditLogHash !== "string" || j.auditLogHash.length > 200)) throw new Error("job.json has a bad hash");
  return j as unknown as Job;
}
