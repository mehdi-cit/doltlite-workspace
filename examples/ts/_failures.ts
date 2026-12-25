// failures.ts: copy this file into your application. It turns every failure into something the application can act on.
import { LibraryError, WorkspaceOperationError, refusalOf } from "doltlite-workspace";

export interface Failure {
  /**
   * What has to happen now:
   * - "repeat":  nothing was changed; the same call can work in a moment
   * - "finish":  some files are done and others are not: make the same call again, and never discard the sandbox
   * - "check":   the database process ended; whether the work was merged is not known
   * - "decide":  a person has to choose (conflicting edits, or work that would be deleted)
   * - "correct": the data breaks a rule: change it, then save and merge again
   * - "report":  a mistake in the application or a damaged installation: a developer has to look at it
   */
  next: "repeat" | "finish" | "check" | "decide" | "correct" | "report";
  /** For the user. */
  message: string;
  /** For your log, or to point at a table or a field. Not meant for the user as it is. */
  details: string[];
  error: unknown;
}

export type Result<T> = { ok: true; value: T } | { ok: false; failure: Failure };

/** Somebody else holds the file. The library has already waited for `busyTimeoutMs`. */
function isBusy(error: unknown): boolean {
  if (error instanceof WorkspaceOperationError) return error.outcomes.some((o) => o.error?.retryable === true);
  return (error as { retryable?: unknown } | null | undefined)?.retryable === true;
}

export function explain(error: unknown): Failure {
  const failure = (next: Failure["next"], message: string, details: string[] = [String(error)]): Failure => ({ next, message, details, error });

  if (error instanceof WorkspaceOperationError) {
    const failed = error.outcomes.filter((o) => o.status === "failed").map((o) => `${o.instanceId}: ${o.error?.message ?? o.detail ?? "failed"}`);
    const tables = error.reports.flatMap((r) => [...r.dataConflicts, ...r.constraintViolations, ...r.schemaConflicts].map((t) => `${r.instanceId}: ${t.table}`));
    if (error.partial) return failure("finish", "Only a part was saved. Please try again to finish it.", failed);
    if (isBusy(error)) return failure("repeat", "The data is in use right now. Please try again in a moment.", failed);
    switch (refusalOf(error)) {
      case "conflicts": return failure("decide", "Somebody else changed the same data. Please choose which changes to keep.", tables);
      case "rules": return failure("correct", "The data breaks a rule. Please correct it.", error.problems);
      case "constraints": return failure("correct", "The data does not fit together with somebody else's changes. Please correct it.", tables);
      case "schema": return failure("report", "The structure of the data was changed on both sides.", tables);
      case "timeout": return failure("report", "Checking the data took too long. Nothing was changed.");
      default: return failure("report", "The change could not be saved.", failed.length > 0 ? failed : [error.message]);
    }
  }
  if (error instanceof LibraryError) {
    if (error.code === "PROCESS_CRASHED") return failure("check", "It is not certain that your change was saved. Please check before you repeat it.");
    if (error.code === "SOURCE_DIRTY") return failure("repeat", "Somebody else has unfinished changes in the data. Please try again when they are done.");
    if (error.code === "UNMERGED_WORK") return failure("decide", "This would delete work that is not merged yet.");
    return failure("report", "The change could not be saved.", [`${error.code}: ${error.message}`]);
  }
  if (isBusy(error)) return failure("repeat", "The data is in use right now. Please try again in a moment.");
  const errcode = (error as { errcode?: unknown } | null | undefined)?.errcode;
  if (typeof errcode === "number" && (errcode & 0xff) === 19) return failure("correct", "The data breaks a rule. Please correct it."); // SQLITE_CONSTRAINT
  return failure("report", "The change could not be saved."); // unknown: never swallow it
}

/**
 * Make ONE workspace call. A busy file and a half-finished call are repeated; every other failure, and the last of these, goes to
 * `onFailure`. TypeScript does not let you read the value before you have looked at `ok`.
 */
export async function attempt<T>(call: () => Promise<T>, onFailure: (failure: Failure) => void, attempts = 3): Promise<Result<T>> {
  let unfinished = false;
  for (let i = 1; ; i++) {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      let failure = explain(error);
      // the repeated call skips the files that are done, so its own error no longer says that the work is half finished
      unfinished ||= failure.next === "finish";
      if ((unfinished || isBusy(error)) && i < attempts) continue;
      if (unfinished) failure = { ...failure, next: "finish", message: "Only a part was saved. Please try again to finish it." };
      onFailure(failure);
      return { ok: false, failure };
    }
  }
}
