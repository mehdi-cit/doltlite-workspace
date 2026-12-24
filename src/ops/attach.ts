// attachInstance (spec 4.1 to 4.3, D5 to D7, D19, D24, D29, D35)
import type { IDatabaseDriverAdapter } from "../adapter/types.js";
import { LibraryError, WorkspaceOperationError, annotateError, failedOutcome, isRetryable } from "../errors.js";
import type { Clock } from "../internal/busy.js";
import { Conn } from "../internal/connection.js";
import path from "node:path";
import { canonicalizePath, fileLabel } from "../internal/paths.js";
import { mutexFor, notify } from "../internal/registry.js";
import { forgetSandboxSource, readSandboxSources, recordSandboxSource } from "../internal/sandbox-source.js";
import { createOwnedInstance, type Committer, type DoltLiteInstance } from "../instance.js";
import type { InstanceAttachOptions } from "../types.js";

export interface AttachContext {
  adapter: IDatabaseDriverAdapter;
  busyTimeoutMs: number;
  committer: Committer | undefined;
  clock?: Clock | undefined;
  sandboxBranch: string;
  /** Tier 3 of the source-branch rule. */
  defaultSourceBranch: string | undefined;
}

/** Source branch resolution in strict order (D7): option, instance config, workspace default. */
export function resolveSourceBranch(options: InstanceAttachOptions, workspaceDefault: string | undefined, id: string): string {
  const name = options.sourceBranch ?? options.config?.defaultSourceBranch ?? workspaceDefault;
  if (typeof name !== "string" || name.length === 0) {
    throw new LibraryError("NO_SOURCE_BRANCH", `No source branch for "${id}": pass sourceBranch, config.defaultSourceBranch, or set defaultSourceBranch on the workspace.`, id);
  }
  return name;
}

/**
 * Attach one database file: validate, check engine and branches, create or resume the sandbox, open the sandbox
 * connection, refuse nonlocal rules. If attach fails after it created the sandbox branch, only that branch is deleted.
 */
export async function attachInstance(ctx: AttachContext, id: string, filePath: string, options: InstanceAttachOptions): Promise<DoltLiteInstance> {
  try {
    return await doAttach(ctx, id, filePath, options);
  } catch (e) {
    if (e instanceof WorkspaceOperationError) throw e;
    if (e instanceof LibraryError) {
      e.instanceId ??= id;
      throw e;
    }
    if (e instanceof Error && /file is not a database/i.test(e.message)) { // ISSUE A-3
      throw new LibraryError("NOT_A_DOLTLITE_DATABASE", `${fileLabel(filePath)} is not a database file (${e.message}). Nothing was changed.`, id, { path: path.resolve(filePath) });
    }
    if (e instanceof Error && /invalid (?:branch|tag) name/i.test(e.message)) {
      throw new LibraryError("INVALID_SANDBOX_NAME", `DoltLite does not accept the sandbox branch name ${JSON.stringify(ctx.sandboxBranch.slice(0, 60))}. Nothing was changed.`, id);
    }
    throw annotateError(e, id);
  }
}

/** A resumed sandbox made by an older version has no record, and one resumed with another source gets that source added. */
async function recordResumedSource(admin: Conn, canonical: string, sandbox: string, source: string): Promise<void> {
  const known = (await readSandboxSources(admin)).get(sandbox);
  if (known?.includes(source) === true) return; // the normal case: no write lock needed
  const release = await mutexFor(canonical).acquire();
  try {
    await admin.beginImmediate();
    const current = (await readSandboxSources(admin)).get(sandbox); // read again: another attach may have added a source
    if (current?.includes(source) !== true) await recordSandboxSource(admin, sandbox, [...(current ?? []), source]);
  } catch (e) {
    // busy, and no record yet: resuming must not fail for it. Without a record, branch management refuses, which is the safe side.
    if (known !== undefined || !isRetryable(e)) throw e;
  } finally {
    admin.rollback();
    release();
  }
}

async function doAttach(ctx: AttachContext, id: string, filePath: string, options: InstanceAttachOptions): Promise<DoltLiteInstance> {
  const canonical = canonicalizePath(filePath);
  const label = fileLabel(canonical); // messages name the file, never its absolute path (ISSUE E-3)
  const at = { path: canonical };
  const source = resolveSourceBranch(options, ctx.defaultSourceBranch, id);
  const sandbox = ctx.sandboxBranch;
  if (source === sandbox) throw new LibraryError("INVALID_ARGUMENT", `The source branch and the sandbox branch must differ (both are "${sandbox}").`, id);
  const resume = options.resume === true;

  // A bare connection on the default branch is used for the checks and for cleanup. The file is never created (paths.ts).
  const admin = Conn.open({ adapter: ctx.adapter, filePath: canonical, busyTimeoutMs: ctx.busyTimeoutMs, guarded: false, committer: ctx.committer, ...(ctx.clock ? { clock: ctx.clock } : {}) });
  let created = false;
  let sandboxConn: Conn | undefined;
  try {
    return await admin.enqueue(async () => {
      const engine = await admin.scalar("SELECT doltlite_engine()");
      if (engine !== "prolly") {
        throw new LibraryError("NOT_A_DOLTLITE_DATABASE", `${label} is not a DoltLite database (engine "${String(engine)}"). Stock SQLite files have no version control.`, id, at);
      }
      const names = new Set((await admin.all("SELECT name FROM dolt_branches")).map((r) => String(r.name)));
      // every database has at least one branch: this one was not really read
      if (names.size === 0) throw new LibraryError("NOT_A_DOLTLITE_DATABASE", `${label} cannot be read: it is damaged, or its path is too long for the driver (${canonical.length} characters).`, id, at);
      if (!names.has(source)) throw new LibraryError("SOURCE_BRANCH_MISSING", `The source branch "${source}" does not exist in ${label}.`, id, at);
      const exists = names.has(sandbox);
      if (exists && !resume) {
        throw new LibraryError("SANDBOX_EXISTS", `The sandbox branch "${sandbox}" already exists in ${label}. Pass resume: true to continue on it.`, id, at);
      }
      if (!exists && resume) {
        throw new LibraryError(
          "SANDBOX_MISSING",
          `resume: true was given for "${id}" (${label}) but the sandbox branch "${sandbox}" does not exist there. ` +
            "It may be missing because of a crash part-way through attach or destroy, or because the sandbox name is wrong. " +
            "Nothing was created. Attach this instance again without resume to create a fresh sandbox.",
          id,
          at
        );
      }
      if (!exists) {
        const release = await mutexFor(canonical).acquire();
        try {
          // The record first, then the branch: DoltLite drops the write lock at the first branch or tag operation, and the sandbox must
          // never exist without the record of its source (branches.ts relies on it). A record without a sandbox is ignored.
          await admin.beginImmediate();
          // checked under the lock: the record of a sandbox that another attach has just created must not be replaced
          if (Number(await admin.scalar("SELECT count(*) FROM dolt_branches WHERE name = ?", [sandbox])) > 0) throw new Error("branch already exists");
          await recordSandboxSource(admin, sandbox, [source], source);
          admin.rollback();
          await admin.scalar("SELECT dolt_branch(?, ?)", [sandbox, source]);
          created = true;
        } catch (e) {
          // another workspace created the same sandbox name between the check above and here (ISSUE L-5)
          if (e instanceof Error && /already exists/i.test(e.message)) {
            throw new LibraryError("SANDBOX_EXISTS", `The sandbox branch "${sandbox}" already exists in ${label}. Pass resume: true to continue on it.`, id, at);
          }
          if (e instanceof Error && /start point not found/i.test(e.message)) { // deleted or renamed since the check above
            throw new LibraryError("SOURCE_BRANCH_MISSING", `The source branch "${source}" does not exist in ${label}.`, id, at);
          }
          throw e;
        } finally {
          admin.rollback(); // ends the transaction; DoltLite does not undo branches and tags
          release();
        }
        await recordResumedSource(admin, canonical, sandbox, source); // another process may have replaced the record meanwhile
      } else {
        await recordResumedSource(admin, canonical, sandbox, source);
      }
      sandboxConn = Conn.open({
        adapter: ctx.adapter, filePath: canonical, branch: sandbox, busyTimeoutMs: ctx.busyTimeoutMs, committer: ctx.committer, guarded: true,
        ...(ctx.clock ? { clock: ctx.clock } : {})
      });
      const sc = sandboxConn;
      const active = await sc.enqueue(() => sc.scalar("SELECT active_branch()"));
      if (active !== sandbox) throw new Error(`The connection opened on "${String(active)}" instead of the sandbox branch "${sandbox}".`);
      const rules = await sc.enqueue(() => sc.scalar("SELECT count(*) FROM dolt_nonlocal_tables"));
      if (Number(rules) > 0) {
        throw new LibraryError("UNSUPPORTED_DATABASE", `${label} has rules in dolt_nonlocal_tables, which this library does not support (they redirect writes out of the sandbox).`, id, at);
      }
      const instance = createOwnedInstance({
        id, filePath: canonical, adapter: ctx.adapter, busyTimeoutMs: ctx.busyTimeoutMs, committer: ctx.committer, clock: ctx.clock,
        sandboxBranch: sandbox, sourceBranch: source, conn: sc
      });
      sandboxConn = undefined; // owned by the instance now
      notify({ kind: "attached", filePath: canonical, branch: sandbox });
      return instance;
    });
  } catch (original) {
    // Clean up exactly what this call created (D5, spec 4.3): close the sandbox connection, delete the branch.
    if (sandboxConn !== undefined) {
      const c = sandboxConn;
      try { await c.enqueue(() => c.close()); } catch { /* the original error matters */ }
    }
    if (created) {
      try {
        const release = await mutexFor(canonical).acquire();
        try {
          await admin.enqueue(async () => {
            await admin.scalar("SELECT dolt_branch('-D', ?)", [sandbox]);
            await forgetSandboxSource(admin, sandbox);
          });
        } finally {
          release();
        }
      } catch (cleanup) {
        throw new WorkspaceOperationError("attachInstance", `Attaching "${id}" failed and the sandbox branch "${sandbox}" it created could not be deleted. Delete it by hand or attach again with resume: true.`, [
          failedOutcome(id, original, "attach failed"),
          failedOutcome(id, cleanup, `cleanup of sandbox branch ${sandbox} failed`)
        ]);
      }
    }
    throw original;
  } finally {
    await admin.enqueue(() => admin.close());
  }
}
