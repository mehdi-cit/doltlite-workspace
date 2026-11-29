// saveWork (spec 6.2, D4, D28)
import { LibraryError, WorkspaceOperationError, failedOutcome } from "../errors.js";
import { mutexFor, notify } from "../internal/registry.js";
import { isCommitHash } from "../internal/sql.js";
import type { DoltLiteInstance } from "../instance.js";
import type { InstanceOutcome } from "../types.js";

/**
 * Commit every instance's sandbox, in turn, each under its file's mutex and in autocommit, with one call:
 * `dolt_commit('-A', '--skip-empty', '-m', ?)`. A result of 0 means nothing was staged (skipped); a 40-hex result
 * is the commit hash. One failure does not stop the others. Safe to repeat; not atomic across files.
 */
export async function saveWork(instances: DoltLiteInstance[], message: string): Promise<InstanceOutcome[]> {
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new LibraryError("INVALID_ARGUMENT", "saveWork needs a non-empty commit message.");
  }
  const outcomes: InstanceOutcome[] = [];
  for (const inst of instances) {
    try {
      const conn = inst.connection();
      const release = await mutexFor(inst.filePath).acquire();
      let value: unknown;
      try {
        value = await conn.enqueue(() => conn.scalar("SELECT dolt_commit('-A', '--skip-empty', '-m', ?)", [message]));
      } finally {
        release();
      }
      if (value === 0 || value === 0n) {
        outcomes.push({ instanceId: inst.id, status: "skipped", detail: "nothing to commit" });
      } else if (isCommitHash(value)) {
        outcomes.push({ instanceId: inst.id, status: "succeeded", commitHash: value });
        notify({ kind: "saved", filePath: inst.filePath, branch: inst.state.owner?.sandboxBranch ?? "" });
      } else {
        outcomes.push({ instanceId: inst.id, status: "succeeded", detail: String(value) });
      }
    } catch (e) {
      if (e instanceof LibraryError) throw e; // misuse (a call from inside a validate hook, ISSUE M-1), not a per-instance failure
      outcomes.push(failedOutcome(inst.id, e));
    }
  }
  const failed = outcomes.filter((o) => o.status === "failed");
  if (failed.length > 0) {
    throw new WorkspaceOperationError("saveWork", `saveWork failed on ${failed.length} of ${outcomes.length} instance(s). The others were saved. Calling saveWork again is safe.`, outcomes);
  }
  return outcomes;
}
