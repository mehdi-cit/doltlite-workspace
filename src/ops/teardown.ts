// detachInstance and destroy (spec 6.5, D10, D11, D15, D19, D29)
import { LibraryError, failedOutcome } from "../errors.js";
import { Conn } from "../internal/connection.js";
import { lockFiles, notify } from "../internal/registry.js";
import { forgetSandboxSource } from "../internal/sandbox-source.js";
import type { DoltLiteInstance } from "../instance.js";
import type { InstanceOutcome } from "../types.js";

function owner(inst: DoltLiteInstance) {
  const o = inst.state.owner;
  if (o === undefined) throw new LibraryError("INVALID_ARGUMENT", `The instance "${inst.id}" is not owned by a workspace.`, inst.id);
  return o;
}

/**
 * What unmerged work a sandbox holds (D10, D15, D29): commits not in the source, uncommitted changes, or content in
 * ignored tables (WORKING differs from HEAD while dolt_status is empty). Empty list = nothing to lose.
 */
export async function unmergedKinds(inst: DoltLiteInstance): Promise<string[]> {
  const o = owner(inst);
  const conn = inst.connection();
  return conn.enqueue(async () => {
    const kinds: string[] = [];
    const sourceExists = Number(await conn.scalar("SELECT count(*) FROM dolt_branches WHERE name = ?", [o.sourceBranch])) > 0;
    if (!sourceExists) {
      kinds.push(`the source branch ${o.sourceBranch} no longer exists, so merged work cannot be verified`); // ISSUE M-2
    } else {
      const ahead = Number(await conn.scalar("SELECT count(*) FROM dolt_log(?)", [`${o.sourceBranch}..${o.sandboxBranch}`]));
      if (ahead > 0) kinds.push(`${ahead} commit(s) not merged into ${o.sourceBranch}`);
    }
    const dirty = Number(await conn.scalar("SELECT count(*) FROM dolt_status"));
    if (dirty > 0) {
      kinds.push("uncommitted changes");
    } else {
      const working = await conn.scalar("SELECT dolt_hashof_db('WORKING')");
      const head = await conn.scalar("SELECT dolt_hashof_db('HEAD')");
      if (working !== head) kinds.push("uncommitted content in tables matched by dolt_ignore");
    }
    return kinds;
  });
}

/** The guard of D10/D11: if any instance has unmerged work, refuse and change nothing. */
export async function assertNothingUnmerged(instances: DoltLiteInstance[]): Promise<void> {
  const problems: string[] = [];
  for (const inst of instances) {
    const kinds = await unmergedKinds(inst);
    if (kinds.length > 0) problems.push(`${inst.id}: ${kinds.join("; ")}`);
  }
  if (problems.length > 0) {
    throw new LibraryError(
      "UNMERGED_WORK",
      `Refusing to delete sandbox work that is not merged. ${problems.join(" | ")}. Run saveWork and mergeBack first, or pass discard: true to delete it.`,
      instances.length === 1 ? instances[0]?.id : undefined
    );
  }
}

/**
 * Delete the sandbox branch of every given instance (spec 6.5 steps 2 to 4): close the sandbox connection, then from a
 * connection on the source branch run dolt_branch -d (or -D with discard). Not atomic across files: failures are
 * reported per instance and the instance is put back on its sandbox if the branch still exists, so the call can be repeated.
 * Files are locked together in sorted order. `onRemoved` is called for each instance that is gone.
 */
export async function deleteSandboxes(
  instances: DoltLiteInstance[],
  discard: boolean,
  onRemoved: (inst: DoltLiteInstance) => void
): Promise<InstanceOutcome[]> {
  const outcomes: InstanceOutcome[] = [];
  const release = await lockFiles(instances.map((i) => i.filePath));
  try {
    for (const inst of instances) {
      const o = owner(inst);
      const oldConn = o.conn;
      try {
        if (oldConn !== undefined) await oldConn.enqueue(() => oldConn.close());
        o.conn = undefined;
        // normally from the source branch; if someone deleted it, from the default branch (ISSUE M-2: otherwise the sandbox could
        // never be deleted). Without discard, assertNothingUnmerged has already refused that case.
        const branch = (await sourceExists(inst, o.sourceBranch)) ? o.sourceBranch : undefined;
        const merge = Conn.open({
          adapter: inst.state.adapter, filePath: inst.filePath, branch, busyTimeoutMs: inst.state.busyTimeoutMs,
          committer: inst.state.committer, guarded: false, ...(inst.state.clock ? { clock: inst.state.clock } : {})
        });
        try {
          await merge.enqueue(async () => {
            await merge.scalar(discard ? "SELECT dolt_branch('-D', ?)" : "SELECT dolt_branch('-d', ?)", [o.sandboxBranch]);
            // the sandbox is gone: a failure to remove its record leaves a harmless leftover and must not fail the call
            await forgetSandboxSource(merge, o.sandboxBranch).catch(() => undefined);
          });
        } finally {
          await merge.enqueue(() => merge.close());
        }
        onRemoved(inst);
        notify({ kind: "detached", filePath: inst.filePath, branch: o.sandboxBranch });
        outcomes.push({ instanceId: inst.id, status: "succeeded", detail: `sandbox branch ${o.sandboxBranch} deleted` });
      } catch (e) {
        await reconnect(inst);
        outcomes.push(failedOutcome(inst.id, e, `could not delete sandbox branch ${o.sandboxBranch}`));
      }
    }
  } finally {
    release();
  }
  return outcomes;
}

/**
 * Close the sandbox connection of every given instance and KEEP the sandbox branches (and their uncommitted changes, which
 * live in the file). Waits for calls already queued on each connection and for in-flight writers of each file (the file
 * mutexes), so it never cuts a call in half. Nothing is checked or deleted, so it cannot lose work. `onClosed` is called for
 * each instance whose connection is closed. The same workspace can attach the files again later with `resume: true`.
 */
export async function closeConnections(
  instances: DoltLiteInstance[],
  onClosed: (inst: DoltLiteInstance) => void
): Promise<InstanceOutcome[]> {
  const outcomes: InstanceOutcome[] = [];
  const release = await lockFiles(instances.map((i) => i.filePath));
  try {
    for (const inst of instances) {
      const o = owner(inst);
      const conn = o.conn;
      try {
        if (conn !== undefined && !conn.isClosed) await conn.enqueue(() => conn.close());
        o.conn = undefined;
        onClosed(inst);
        // for the hints module this workspace has left the file (it stops listening); the sandbox branch itself stays
        notify({ kind: "detached", filePath: inst.filePath, branch: o.sandboxBranch });
        outcomes.push({ instanceId: inst.id, status: "succeeded", detail: `connection closed; sandbox branch ${o.sandboxBranch} kept` });
      } catch (e) {
        outcomes.push(failedOutcome(inst.id, e, `could not close the connection of ${inst.id}`));
      }
    }
  } finally {
    release();
  }
  return outcomes;
}

/** Whether `branch` still exists in the instance's file, read from a short-lived connection on the default branch. */
async function sourceExists(inst: DoltLiteInstance, branch: string): Promise<boolean> {
  const conn = Conn.open({ adapter: inst.state.adapter, filePath: inst.filePath, busyTimeoutMs: inst.state.busyTimeoutMs, guarded: false, ...(inst.state.clock ? { clock: inst.state.clock } : {}) });
  try {
    return await conn.enqueue(async () => Number(await conn.scalar("SELECT count(*) FROM dolt_branches WHERE name = ?", [branch])) > 0);
  } finally {
    await conn.enqueue(() => conn.close());
  }
}

/** After a failed deletion, put the instance back on its sandbox if that branch still exists. Best effort. */
async function reconnect(inst: DoltLiteInstance): Promise<void> {
  const o = owner(inst);
  if (o.conn !== undefined && !o.conn.isClosed) return;
  try {
    const conn = Conn.open({
      adapter: inst.state.adapter, filePath: inst.filePath, branch: o.sandboxBranch, busyTimeoutMs: inst.state.busyTimeoutMs,
      committer: inst.state.committer, guarded: true, ...(inst.state.clock ? { clock: inst.state.clock } : {})
    });
    o.conn = conn;
  } catch {
    o.conn = undefined; // the sandbox is gone or unreachable; a later detach/destroy reports it
  }
}
