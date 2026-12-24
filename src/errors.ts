import type { ConflictReport, InstanceOutcome } from "./types.js";

/** The codes of the typed errors the library raises itself (spec section 7). */
export const LIBRARY_ERROR_CODES = [
  "NO_SOURCE_BRANCH",
  "SOURCE_BRANCH_MISSING",
  "SANDBOX_EXISTS",
  "SANDBOX_MISSING",
  "INVALID_SANDBOX_NAME",
  "UNSAVED_WORK",
  "SOURCE_DIRTY",
  "UNMERGED_WORK",
  "TRANSACTION_CONTROL_NOT_ALLOWED",
  "NOT_ALLOWED_IN_WORKSPACE",
  "FILE_NOT_FOUND",
  "FILE_EXISTS",
  "FILE_IN_USE",
  "UNSUPPORTED_DATABASE",
  "UNSUPPORTED_DRIVER",
  "NOT_A_DOLTLITE_DATABASE",
  "INVALID_ARGUMENT",
  "FOLDER_NOT_FOUND",
  "FILE_UNREADABLE",
  "BRANCH_EXISTS",
  "BRANCH_MISSING",
  "BRANCH_PROTECTED",
  "BRANCH_IN_USE",
  "INVALID_BRANCH_NAME",
  "REVISION_MISSING",
  "SANDBOX_NOT_ALLOWED",
  "PROCESS_CRASHED"
] as const;

export type LibraryErrorCode = (typeof LIBRARY_ERROR_CODES)[number];

/**
 * A plain typed error with a `code`. Not presented as a DoltLite error and never retryable by itself.
 * Messages never contain an absolute path (ISSUE E-3: apps show messages to end users); they name a file by its base name
 * only. The full path, when there is one, is in `path`, which is also left out of `toJSON()` so that structured logs do
 * not carry it by accident. Read `error.path` deliberately when you need it (for an operator, not for an end user).
 */
export class LibraryError extends Error {
  readonly code: LibraryErrorCode;
  readonly retryable = false;
  instanceId?: string;
  /** The absolute path of the file or folder the error is about, when there is one. Never part of `message` or `toJSON()`. */
  path?: string;

  constructor(code: LibraryErrorCode, message: string, instanceId?: string, details: { path?: string } = {}) {
    super(message);
    this.name = "LibraryError";
    this.code = code;
    if (instanceId !== undefined) this.instanceId = instanceId;
    if (details.path !== undefined) this.path = details.path;
  }

  /** JSON form for structured logs: Error's own message is not enumerable, so JSON.stringify would drop it (ISSUE E-2). */
  toJSON(): { name: string; code: LibraryErrorCode; message: string; instanceId?: string; retryable: false } {
    return { name: this.name, code: this.code, message: this.message, ...(this.instanceId === undefined ? {} : { instanceId: this.instanceId }), retryable: false };
  }
}

interface NativeErrorShape {
  errcode?: unknown;
  message?: unknown;
}

const SQLITE_BUSY = 5;

/** DoltLite reports a branch deleted by a peer as SQLITE_BUSY, but retrying can never succeed (DEVIATIONS 18). */
const PERMANENT_BUSY = /^cannot write: branch '.*' no longer exists/;

const RETRYABLE_MESSAGES = [
  "database is locked",
  "cannot commit: database is busy or branch HEAD changed. Please retry your transaction."
];

/**
 * True for SQLITE_BUSY (5) and its extended codes such as SQLITE_BUSY_SNAPSHOT (517), and for the
 * message texts of spec section 7. The driver reports the result code in `errcode` (DEVIATIONS 3).
 */
export function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (error instanceof LibraryError) return false;
  const e = error as NativeErrorShape;
  if (typeof e.message === "string" && PERMANENT_BUSY.test(e.message)) return false;
  if (typeof e.errcode === "number" && (e.errcode & 0xff) === SQLITE_BUSY) return true;
  const message = typeof e.message === "string" ? e.message : "";
  return RETRYABLE_MESSAGES.some((m) => message.includes(m));
}

/**
 * Attach `instanceId` and `retryable` to a native error and return it. The message is never rewritten.
 * A value that is not an object is wrapped in an Error first.
 */
export function annotateError(error: unknown, instanceId: string): Error & { instanceId: string; retryable: boolean } {
  const err = (error instanceof Error ? error : new Error(String(error))) as Error & { instanceId: string; retryable: boolean };
  err.instanceId = instanceId;
  err.retryable = err instanceof LibraryError ? false : isRetryable(err);
  if (!(err instanceof LibraryError) && !Object.prototype.hasOwnProperty.call(err, "toJSON")) {
    // keep the message (and the driver's code) when apps log the error as JSON (ISSUE E-2)
    const native = err as Error & { code?: unknown; errcode?: unknown };
    Object.defineProperty(err, "toJSON", {
      value: () => ({ name: native.name, message: native.message, code: native.code, errcode: native.errcode, instanceId: err.instanceId, retryable: err.retryable }),
      enumerable: false, configurable: true, writable: true
    });
  }
  return err;
}

/** A failed outcome. The raw native error is kept as a non-enumerable `cause`, so the outcome stays JSON-serializable. */
export function failedOutcome(instanceId: string, error: unknown, detail?: string): InstanceOutcome {
  const message = error instanceof Error ? error.message : String(error);
  const outcome: InstanceOutcome = {
    instanceId,
    status: "failed",
    ...(detail === undefined ? {} : { detail }),
    error: { message, retryable: isRetryable(error) }
  };
  Object.defineProperty(outcome, "cause", { value: error, enumerable: false, writable: true, configurable: true });
  return outcome;
}

/** Thrown by multi-instance calls. Carries the per-instance outcomes and, for merge-like calls, the reports. */
export class WorkspaceOperationError extends Error {
  readonly operation: string;
  readonly outcomes: InstanceOutcome[];
  readonly reports: ConflictReport[];
  /**
   * True when some instances completed and others failed: the files are now in different states (for example a mergeBack
   * whose commit step failed part-way). Do NOT discard the sandboxes then: run the same call again to finish the rest.
   */
  readonly partial: boolean;
  /** For a mergeBack refused by its `validate` hook: the problems it returned. Empty otherwise. */
  readonly problems: string[];
  /** True for a mergeBack aborted because its `validate` hook ran past `validateTimeoutMs`. Nothing was committed; it can be tried again. */
  readonly timedOut: boolean;
  /**
   * True when a call was given conflicts (resolveConflicts, or syncFromSource with `conflicts`) and what conflicts now is something else,
   * because the source or the sandbox moved on. Nothing was changed: read the conflicts again.
   */
  readonly conflictsChanged: boolean;

  constructor(operation: string, message: string, outcomes: InstanceOutcome[], reports: ConflictReport[] = [], problems: string[] = [], timedOut = false, conflictsChanged = false) {
    super(message);
    this.name = "WorkspaceOperationError";
    this.operation = operation;
    this.outcomes = outcomes;
    this.reports = reports;
    this.partial = outcomes.some((o) => o.status === "succeeded") && outcomes.some((o) => o.status === "failed");
    this.problems = problems;
    this.timedOut = timedOut;
    this.conflictsChanged = conflictsChanged;
  }

  /** JSON form without `cause`. */
  toJSON(): { name: string; message: string; operation: string; partial: boolean; outcomes: InstanceOutcome[]; reports: ConflictReport[]; problems: string[]; timedOut?: true; conflictsChanged?: true } {
    return { name: this.name, message: this.message, operation: this.operation, partial: this.partial, outcomes: this.outcomes, reports: this.reports, problems: this.problems, ...(this.timedOut ? { timedOut: true as const } : {}), ...(this.conflictsChanged ? { conflictsChanged: true as const } : {}) };
  }
}
