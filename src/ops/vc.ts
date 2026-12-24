// Version-control methods of DoltLiteInstance (spec 5, D34). Internal SQL, run on the instance's connection.
import { LibraryError, annotateError } from "../errors.js";
import { mutexFor } from "../internal/registry.js";
import type { DoltLiteInstance } from "../instance.js";
import type { ConflictReport, StatusRow } from "../types.js";
import { isClean, readConflictReport } from "./report.js";
import { readOnlyJob, readStatusRows } from "./readonly.js";

function fail(e: unknown, id: string): never {
  if (e instanceof LibraryError) {
    e.instanceId ??= id;
    throw e;
  }
  throw annotateError(e, id);
}

/** Run a write job: file mutex first, then the connection queue (spec 3.4). */
async function writeJob<T>(inst: DoltLiteInstance, job: (conn: ReturnType<DoltLiteInstance["connection"]>) => Promise<T>): Promise<T> {
  try {
    const conn = inst.connection();
    const release = await mutexFor(inst.filePath).acquire();
    try {
      return await conn.enqueue(() => job(conn));
    } finally {
      release();
    }
  } catch (e) {
    return fail(e, inst.id);
  }
}

/** Anything but a string would be bound as another kind of value, or as named parameters. */
function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new LibraryError("INVALID_ARGUMENT", `${what} must be a string.`);
  return value;
}

export async function currentBranch(inst: DoltLiteInstance): Promise<string> {
  try {
    const conn = inst.connection();
    return String(await conn.enqueue(() => conn.scalar("SELECT active_branch()")));
  } catch (e) {
    return fail(e, inst.id);
  }
}

export async function branch(inst: DoltLiteInstance, name: string, startPoint?: string): Promise<void> {
  text(name, "The branch name");
  if (startPoint !== undefined) text(startPoint, "The start point");
  await writeJob(inst, async (conn) => {
    if (startPoint === undefined) await conn.scalar("SELECT dolt_branch(?)", [name]);
    else await conn.scalar("SELECT dolt_branch(?, ?)", [name, startPoint]);
  });
}

/** Switch the connection to an existing branch with dolt_connect_branch, never dolt_checkout (D19). Standalone only. */
export async function checkout(inst: DoltLiteInstance, branchName: string): Promise<void> {
  if (inst.state.owner !== undefined) {
    throw new LibraryError("NOT_ALLOWED_IN_WORKSPACE", "checkout is not allowed on a workspace-owned instance: its connection must stay on the sandbox branch.", inst.id);
  }
  text(branchName, "The branch name");
  try {
    const conn = inst.connection();
    await conn.enqueue(() => conn.scalar("SELECT dolt_connect_branch(?)", [branchName]));
  } catch (e) {
    fail(e, inst.id);
  }
}

/** No argument stages everything (`-A`, D34). */
export async function add(inst: DoltLiteInstance, pathspec?: string): Promise<void> {
  if (pathspec !== undefined) text(pathspec, "The path");
  await writeJob(inst, async (conn) => {
    await conn.scalar("SELECT dolt_add(?)", [pathspec ?? "-A"]);
  });
}

/** Returns the raw scalar of dolt_commit as a string: the hash, or a status string (D24). */
export async function commit(inst: DoltLiteInstance, message: string): Promise<string> {
  text(message, "The commit message");
  return writeJob(inst, async (conn) => String(await conn.scalar("SELECT dolt_commit('-m', ?)", [message])));
}

export async function status(inst: DoltLiteInstance): Promise<StatusRow[]> {
  try {
    const conn = inst.connection();
    return await readOnlyJob(conn, () => readStatusRows(conn));
  } catch (e) {
    return fail(e, inst.id);
  }
}

/**
 * Merge `branchName` into the connection's branch inside BEGIN IMMEDIATE. A conflict (or a schema conflict or constraint
 * violation) rolls back and returns a report; a clean merge is committed by DoltLite and the transaction it opens is closed
 * (D27). Standalone only: a workspace uses syncFromSource and mergeBack.
 */
export async function merge(inst: DoltLiteInstance, branchName: string): Promise<{ success: boolean; conflicts?: ConflictReport }> {
  if (inst.state.owner !== undefined) {
    throw new LibraryError("NOT_ALLOWED_IN_WORKSPACE", "merge is not allowed on a workspace-owned instance. Use syncFromSource and mergeBack.", inst.id);
  }
  text(branchName, "The branch name");
  return writeJob(inst, async (conn) => {
    const base = { instanceId: inst.id, sourceBranch: branchName, sandboxBranch: String(await conn.scalar("SELECT active_branch()")), sourceDirty: false };
    await conn.beginImmediate();
    try {
      let mergeError: unknown;
      try {
        await conn.scalar("SELECT dolt_merge(?)", [branchName]);
      } catch (e) {
        mergeError = e; // a conflict raises but leaves the transaction open (D27)
      }
      if (mergeError !== undefined && !conn.isTransaction) throw mergeError; // the transaction is gone: a real failure
      const report = await readConflictReport(conn, base);
      if (!isClean(report)) {
        conn.rollback();
        return { success: false, conflicts: report };
      }
      if (mergeError !== undefined) throw mergeError; // an error without conflicts is a real failure
      if (conn.isTransaction) await conn.commit(); // close the transaction a completed merge opened
      return { success: true };
    } catch (e) {
      conn.rollback();
      throw e;
    }
  });
}
