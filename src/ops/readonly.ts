// Read-only helpers: listInstances, status, describe (spec 6.6, D15, D20, D29, D38). Diff and log are added in Phase 4.
import { LibraryError, annotateError } from "../errors.js";
import type { Conn } from "../internal/connection.js";
import type { DoltLiteInstance } from "../instance.js";
import type { InstanceInfo, InstanceStatus, StatusRow } from "../types.js";

/** Run a read-only job on the connection's queue under `PRAGMA query_only=1`, reset in `finally` (D9, trap 7). */
export function readOnlyJob<T>(conn: Conn, job: () => Promise<T>): Promise<T> {
  return conn.enqueue(async () => {
    try {
      conn.setQueryOnly(true);
      return await job();
    } finally {
      conn.restoreSettings(false);
    }
  });
}

function owner(inst: DoltLiteInstance) {
  const o = inst.state.owner;
  if (o === undefined) throw new LibraryError("INVALID_ARGUMENT", `The instance "${inst.id}" is not owned by a workspace.`, inst.id);
  return o;
}

export function instanceInfo(inst: DoltLiteInstance): InstanceInfo {
  const o = owner(inst);
  return { id: inst.id, instanceId: inst.id, filePath: inst.filePath, sandboxBranch: o.sandboxBranch, sourceBranch: o.sourceBranch };
}

export function listInstances(instances: DoltLiteInstance[]): InstanceInfo[] {
  return instances.map(instanceInfo);
}

/** Rows of dolt_status as StatusRow (`staged` becomes a boolean, D34). */
export async function readStatusRows(conn: Conn): Promise<StatusRow[]> {
  const rows = await conn.all("SELECT table_name, staged, status FROM dolt_status ORDER BY table_name, staged");
  return rows.map((r) => ({ table_name: String(r.table_name), staged: Number(r.staged) === 1, status: String(r.status) as StatusRow["status"] }));
}

/** Status of one workspace-owned instance (spec 6.6). */
export async function instanceStatus(inst: DoltLiteInstance): Promise<InstanceStatus> {
  try {
    const o = owner(inst);
    const conn = inst.connection();
    return await readOnlyJob(conn, async () => {
      const uncommitted = await readStatusRows(conn);
      const sourceMissing = Number(await conn.scalar("SELECT count(*) FROM dolt_branches WHERE name = ?", [o.sourceBranch])) === 0; // ISSUE M-2
      const unmergedCommits = sourceMissing ? 0 : Number(await conn.scalar("SELECT count(*) FROM dolt_log(?)", [`${o.sourceBranch}..${o.sandboxBranch}`]));
      const behindSource = sourceMissing ? 0 : Number(await conn.scalar("SELECT count(*) FROM dolt_log(?)", [`${o.sandboxBranch}..${o.sourceBranch}`]));
      const sourceDirty = Number(await conn.scalar("SELECT dirty FROM dolt_branches WHERE name = ?", [o.sourceBranch])) === 1;
      let ignoredChanges = false;
      if (uncommitted.length === 0) {
        ignoredChanges = (await conn.scalar("SELECT dolt_hashof_db('WORKING')")) !== (await conn.scalar("SELECT dolt_hashof_db('HEAD')"));
      }
      return { ...instanceInfo(inst), uncommitted, unmergedCommits, behindSource, sourceDirty, ignoredChanges, sourceMissing };
    });
  } catch (e) {
    if (e instanceof LibraryError) {
      e.instanceId ??= inst.id;
      throw e;
    }
    throw annotateError(e, inst.id);
  }
}

export function allStatus(instances: DoltLiteInstance[]): Promise<InstanceStatus[]> {
  return Promise.all(instances.map(instanceStatus));
}
