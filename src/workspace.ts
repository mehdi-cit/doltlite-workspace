import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError, WorkspaceOperationError, annotateError, failedOutcome } from "./errors.js";
import { deleteSandboxes as deleteSandboxBranches, listSandboxes, type SandboxInfo } from "./maintenance.js";
import { DEFAULT_BUSY_TIMEOUT_MS, type DoltLiteInstance } from "./instance.js";
import { getRegistry } from "./internal/registry.js";
import { resolveSandboxName } from "./internal/naming.js";
import { checkOptionNames } from "./internal/options.js";
import { canonicalizePath, fileLabel } from "./internal/paths.js";
import { assertBusyTimeout } from "./internal/sql.js";
import { attachInstance } from "./ops/attach.js";
import { diff, log } from "./ops/diff.js";
import { mergeBack, previewMerge, type PreviewOptions } from "./ops/merge-back.js";
import { hookOf } from "./internal/test-hooks.js";
import { runExecute, runExecuteBatch, runQuery } from "./ops/query.js";
import { allStatus, listInstances } from "./ops/readonly.js";
import { saveWork } from "./ops/save.js";
import { previewSync, syncFromSource } from "./ops/sync.js";
import { assertNothingUnmerged, closeConnections, deleteSandboxes } from "./ops/teardown.js";
import type { AgentInstanceStatus, AgentWorkspace, BatchResult, BatchStatement, DiffOptions, ExecuteResult, InstanceAttachOptions, InstanceDiff, InstanceInfo, InstanceLog, InstanceOutcome, InstanceStatus, LogOptions, MergeBackOptions, MergePreview, SyncOptions, WorkspaceDescription, WorkspaceOptions } from "./types.js";

/**
 * A set of attached DoltLite files, each with a private sandbox branch of the same name (spec 3, 4).
 * Methods are added phase by phase; this is the branch model: attach, resume, detach, destroy.
 */
export class Workspace {
  readonly sandboxBranchName: string;
  private readonly prefix: string;
  private readonly adapter: IDatabaseDriverAdapter;
  private readonly busyTimeoutMs: number;
  private readonly options: WorkspaceOptions;
  private readonly instances = new Map<string, DoltLiteInstance>();
  /** In-flight attaches: id -> canonical file path. */
  private readonly attaching = new Map<string, string>();
  /** In-flight attach calls, which destroy waits for (ISSUE L-1). */
  private readonly pendingAttaches = new Set<Promise<unknown>>();
  /** destroy calls run one after the other (ISSUE L-3). */
  private destroyQueue: Promise<unknown> = Promise.resolve();
  /**
   * Instances closed with close() or detachInstance({ keep: true }), by canonical file path: their sandboxes still exist, so a
   * later destroy() must still check and delete them (ISSUE L-7). Re-attaching the file takes it out of here.
   */
  private readonly closed = new Map<string, { id: string; sourceBranch: string }>();

  /** Remember an instance whose connection is being closed while its sandbox is kept. */
  #rememberClosed(inst: DoltLiteInstance): void {
    const owner = inst.state.owner;
    if (owner !== undefined) this.closed.set(inst.filePath, { id: inst.id, sourceBranch: owner.sourceBranch });
    this.instances.delete(inst.id);
  }

  constructor(options: WorkspaceOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter) {
    checkOptionNames(options, ["defaultSourceBranch", "sandboxBranchName", "sandboxPrefix", "busyTimeoutMs", "committer"]);
    checkOptionNames(options.committer, ["name", "email"], "committer");
    getRegistry(); // an incompatible registry throws here, at first use (D34)
    if (options.committer !== undefined && (typeof options.committer.name !== "string" || options.committer.name.length === 0)) {
      throw new LibraryError("INVALID_ARGUMENT", "committer.name must be a non-empty string.");
    }
    this.busyTimeoutMs = assertBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
    const { prefix, name } = resolveSandboxName(options);
    this.prefix = prefix;
    this.sandboxBranchName = name;
    this.options = options;
    this.adapter = adapter;
  }

  /** The sandbox prefix in force (D17). */
  get sandboxPrefix(): string {
    return this.prefix;
  }

  async attachInstance(id: string, filePath: string, options: InstanceAttachOptions = {}): Promise<void> {
    if (typeof id !== "string" || id.length === 0) throw new LibraryError("INVALID_ARGUMENT", "An instance id must be a non-empty string.");
    checkOptionNames(options, ["sourceBranch", "config", "resume"]);
    checkOptionNames(options.config, ["defaultSourceBranch"], "config");
    if (this.instances.has(id) || this.attaching.has(id)) throw new LibraryError("INVALID_ARGUMENT", `An instance with the id "${id}" is already attached.`, id);
    let canonical: string;
    try {
      canonical = canonicalizePath(filePath);
    } catch (e) {
      if (e instanceof LibraryError) e.instanceId ??= id;
      throw e;
    }
    // one file, one instance: two instances on one file would share one sandbox branch and its working set, and mergeBack could
    // never take both write locks (ISSUE A-1)
    const other = [...this.instances.values()].find((i) => i.filePath === canonical)?.id ?? [...this.attaching].find(([, p]) => p === canonical)?.[0];
    if (other !== undefined) {
      throw new LibraryError("INVALID_ARGUMENT", `The file ${fileLabel(canonical)} is already attached to this workspace as "${other}". Attach each file once.`, id, { path: canonical });
    }
    this.attaching.set(id, canonical);
    const pending = this.#attachFile(id, filePath, options);
    this.pendingAttaches.add(pending);
    try {
      await pending;
    } finally {
      this.pendingAttaches.delete(pending);
      this.attaching.delete(id);
    }
  }

  async #attachFile(id: string, filePath: string, options: InstanceAttachOptions): Promise<void> {
    const instance = await attachInstance(
      {
        adapter: this.adapter, busyTimeoutMs: this.busyTimeoutMs, committer: this.options.committer,
        sandboxBranch: this.sandboxBranchName, defaultSourceBranch: this.options.defaultSourceBranch
      },
      id, filePath, options
    );
    this.instances.set(id, instance);
    this.closed.delete(instance.filePath); // attached again (resume): handled as a live instance from now on
  }

  getInstance(id: string): DoltLiteInstance {
    const instance = this.instances.get(id);
    if (instance === undefined) throw new LibraryError("INVALID_ARGUMENT", `No instance with the id "${String(id)}" is attached.`, String(id));
    return instance;
  }

  /** Read-only, one statement, under the execution guard (D9, D26). */
  async queryInstance(id: string, sql: string, params?: unknown[]): Promise<unknown[]> {
    return runQuery(this.getInstance(id), sql, params);
  }

  /** One call is one atomic unit (D13), under the execution guard. */
  async executeInstance(id: string, sql: string, params?: unknown[]): Promise<ExecuteResult> {
    return runExecute(this.getInstance(id), sql, params);
  }

  /**
   * Several statements, each with its own parameters, as one atomic unit in one transaction, under the execution guard. Any
   * failure rolls back all of them. Use it for one logical change that needs several statements (an order and its lines).
   */
  async executeBatch(id: string, statements: readonly BatchStatement[]): Promise<BatchResult> {
    return runExecuteBatch(this.getInstance(id), statements);
  }

  /** One-call summary an agent reads next to WORKSPACE_AGENT_GUIDE (D38). */
  async describe(): Promise<WorkspaceDescription> {
    return { sandboxBranch: this.sandboxBranchName, sandboxPrefix: this.prefix, instances: await this.status() };
  }

  async listInstances(): Promise<InstanceInfo[]> {
    return listInstances(this.allInstances());
  }

  status(): Promise<InstanceStatus[]> {
    return allStatus(this.allInstances());
  }

  /** What each sandbox changed relative to its source (spec 6.6, D15). Read-only. */
  diff(options?: DiffOptions): Promise<InstanceDiff[]> {
    return diff(this.allInstances(), options);
  }

  /** The sandbox's own commits, `dolt_log('<source>..<sandbox>')`. Read-only. */
  log(options?: LogOptions): Promise<InstanceLog[]> {
    return log(this.allInstances(), options);
  }

  /**
   * Merge every sandbox into its source branch, all instances or none (D3). Refuses with UNSAVED_WORK or SOURCE_DIRTY, and
   * throws WorkspaceOperationError with a ConflictReport per instance when anything is blocked. Safe to repeat.
   */
  mergeBack(options?: MergeBackOptions): Promise<InstanceOutcome[]> {
    return mergeBack(this.allInstances(), options, hookOf(this));
  }

  /** The same pre-checks and prepare phase as mergeBack, always rolled back. Takes write locks for its length (D34). */
  previewMerge(options?: PreviewOptions): Promise<MergePreview> {
    return previewMerge(this.allInstances(), options);
  }

  /**
   * Pull each source branch's committed changes into its sandbox, all instances or none (D18). The sandbox is ours, the source is
   * theirs, `force` keeps the sandbox's work. A dirty source is fine. Only the sandboxes change. Safe to repeat.
   */
  syncFromSource(options?: SyncOptions): Promise<InstanceOutcome[]> {
    return syncFromSource(this.allInstances(), options, hookOf(this));
  }

  /** The same pre-checks and prepare phase as syncFromSource, always rolled back. */
  previewSync(options?: PreviewOptions): Promise<MergePreview> {
    return previewSync(this.allInstances(), options);
  }

  /** Commit every sandbox (D4, D28). One failure does not stop the others; safe to repeat. */
  saveWork(message: string): Promise<InstanceOutcome[]> {
    return saveWork(this.allInstances(), message);
  }

  /**
   * A narrowed object for an agent or other untrusted code: queries and writes in the sandboxes, status, diff, log, describe,
   * saveWork, the previews and syncFromSource (which changes only the sandboxes). No mergeBack, destroy, detach, attach or
   * getInstance, and no file paths. The view holds no reference an agent could use to reach the Workspace itself.
   */
  agentView(): AgentWorkspace {
    const strip = <T extends { filePath: string }>(x: T): Omit<T, "filePath"> => {
      const { filePath: _hidden, ...rest } = x;
      return rest;
    };
    const view: AgentWorkspace = {
      sandboxBranch: this.sandboxBranchName,
      queryInstance: (id, sql, params) => this.queryInstance(id, sql, params),
      executeInstance: (id, sql, params) => this.executeInstance(id, sql, params),
      executeBatch: (id, statements) => this.executeBatch(id, statements),
      describe: async () => {
        const d = await this.describe();
        return { sandboxBranch: d.sandboxBranch, sandboxPrefix: d.sandboxPrefix, instances: d.instances.map((i): AgentInstanceStatus => strip(i)) };
      },
      listInstances: async () => (await this.listInstances()).map((i) => strip(i)),
      status: async () => (await this.status()).map((i) => strip(i)),
      diff: (options) => this.diff(options),
      log: (options) => this.log(options),
      saveWork: (message) => this.saveWork(message),
      previewMerge: (options) => this.previewMerge(options),
      previewSync: (options) => this.previewSync(options),
      // deciding conflicts is the host's call: with force or resolutions the agent could make its value win and the host's later
      // previewMerge would look clean (ISSUE G-5). A conflicting sync without them is refused and reported, like a merge.
      syncFromSource: async (options) => {
        if (options !== undefined && options !== null && (options.force !== undefined || options.resolutions !== undefined)) {
          throw new LibraryError("NOT_ALLOWED_IN_WORKSPACE", "The agent view cannot decide conflicts: syncFromSource takes no force or resolutions here. Report the conflicts to the developer.");
        }
        return this.syncFromSource(options);
      }
    };
    return Object.freeze(view);
  }

  /** @internal Snapshot of the attached instances in attach order. */
  allInstances(): DoltLiteInstance[] {
    return [...this.instances.values()];
  }

  /**
   * Delete one instance's sandbox branch and close its connection, only if nothing is unmerged (D11).
   * `discard: true` skips the check and uses -D. A refused or failed detach leaves the instance attached.
   * `keep: true` closes the connection and KEEPS the sandbox branch (nothing is checked or deleted): attach the file again
   * later with `resume: true`, in this workspace or in a new one with the same sandboxBranchName.
   */
  async detachInstance(id: string, options: { discard?: boolean; keep?: boolean } = {}): Promise<void> {
    checkOptionNames(options, ["discard", "keep"]);
    const instance = this.getInstance(id);
    const discard = options.discard === true;
    if (options.keep === true) {
      if (discard) throw new LibraryError("INVALID_ARGUMENT", "detachInstance takes keep or discard, not both: keep closes the connection and keeps the sandbox, discard deletes it.", id);
      const outcomes = await closeConnections([instance], (i) => this.#rememberClosed(i));
      const failed = outcomes[0];
      if (failed?.status === "failed") throw annotateError((failed as unknown as { cause: unknown }).cause, id);
      return;
    }
    try {
      if (!discard) await assertNothingUnmerged([instance]);
      const outcomes = await deleteSandboxes([instance], discard, (i) => { this.instances.delete(i.id); });
      const failed = outcomes[0];
      if (failed?.status === "failed") throw (failed as unknown as { cause: unknown }).cause;
    } catch (e) {
      if (e instanceof LibraryError) {
        e.instanceId ??= id;
        throw e;
      }
      throw annotateError(e, id);
    }
  }

  /**
   * Delete the sandbox branch of every instance and close all connections (D10). Refuses with UNMERGED_WORK, deleting
   * nothing, if any instance has unmerged work. `discard: true` skips that check. Not atomic across files: a partial
   * failure throws WorkspaceOperationError with one outcome per instance, and the call can be repeated.
   */
  async destroy(options: { discard?: boolean } = {}): Promise<void> {
    checkOptionNames(options, ["discard"]);
    // one destroy at a time: a second call waits for the first and then finds nothing left to delete (ISSUE L-3)
    const run = this.destroyQueue.then(() => this.#destroyNow(options));
    this.destroyQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * Close every connection and KEEP every sandbox branch, with its saved commits and uncommitted changes (they live in the
   * files). Use it to end a process without losing work: a later run attaches the same files with the same sandboxBranchName
   * and `resume: true`. Nothing is checked or deleted, so it is safe at any time, also after a partial mergeBack. Waits for
   * in-flight attaches and calls. Not atomic across files: a failure throws WorkspaceOperationError (operation "close") with
   * one outcome per instance, and the call can be repeated. Afterwards the workspace has no instances; it can attach again.
   */
  close(): Promise<void> {
    const run = this.destroyQueue.then(() => this.#closeNow());
    this.destroyQueue = run.catch(() => undefined);
    return run;
  }

  async #closeNow(): Promise<void> {
    await Promise.allSettled([...this.pendingAttaches]);
    const outcomes = await closeConnections(this.allInstances(), (i) => this.#rememberClosed(i));
    const failures = outcomes.filter((o) => o.status === "failed");
    if (failures.length > 0) {
      throw new WorkspaceOperationError("close", `${failures.length} of ${outcomes.length} connection(s) could not be closed. Call close again to retry.`, outcomes);
    }
  }

  /** The sandbox of a closed instance, read from its file; undefined when the file or the sandbox no longer exists. */
  async #closedSandbox(filePath: string, sourceBranch: string): Promise<SandboxInfo | undefined> {
    try {
      return (await listSandboxes(filePath, { sourceBranch, prefix: this.prefix }, this.adapter)).find((s) => s.name === this.sandboxBranchName);
    } catch (e) {
      if (e instanceof LibraryError && e.code === "FILE_NOT_FOUND") return undefined; // the file is gone: nothing left to delete
      throw e;
    }
  }

  async #destroyNow(options: { discard?: boolean }): Promise<void> {
    const discard = options.discard === true;
    // an attach that was in flight when destroy started is part of this workspace too (ISSUE L-1)
    await Promise.allSettled([...this.pendingAttaches]);
    const instances = this.allInstances();
    // closed instances (close / detachInstance keep) still have their sandboxes: check them like live ones (ISSUE L-7)
    const closed = [...this.closed];
    if (!discard) {
      await assertNothingUnmerged(instances);
      const problems: string[] = [];
      for (const [filePath, c] of closed) {
        const s = await this.#closedSandbox(filePath, c.sourceBranch);
        if (s !== undefined && (s.dirty || s.unmergedCommits > 0)) {
          problems.push(`${c.id} (closed): ${s.unmergedCommits} commit(s) not merged into ${c.sourceBranch}${s.dirty ? "; uncommitted changes" : ""}`);
        }
      }
      if (problems.length > 0) {
        throw new LibraryError("UNMERGED_WORK", `Refusing to delete sandbox work that is not merged. ${problems.join(" | ")}. Attach the file again with resume: true and merge, or pass discard: true to delete it.`);
      }
    }
    const outcomes = await deleteSandboxes(instances, discard, (i) => { this.instances.delete(i.id); });
    for (const [filePath, c] of closed) {
      try {
        if ((await this.#closedSandbox(filePath, c.sourceBranch)) !== undefined) {
          const [r] = await deleteSandboxBranches(filePath, [this.sandboxBranchName], { sourceBranch: c.sourceBranch, prefix: this.prefix, force: discard }, this.adapter);
          if (r?.status !== "deleted") throw new LibraryError("UNMERGED_WORK", `The sandbox of the closed instance "${c.id}" was not deleted (${r?.detail ?? r?.status ?? "unknown"}).`, c.id);
        }
        this.closed.delete(filePath);
        outcomes.push({ instanceId: c.id, status: "succeeded", detail: `sandbox branch ${this.sandboxBranchName} of a closed instance deleted` });
      } catch (e) {
        outcomes.push(failedOutcome(c.id, e, `could not delete the sandbox branch of the closed instance "${c.id}"`));
      }
    }
    const failures = outcomes.filter((o) => o.status === "failed");
    if (failures.length > 0) {
      throw new WorkspaceOperationError("destroy", `${failures.length} of ${outcomes.length} sandbox branch(es) could not be deleted. Call destroy again to retry.`, outcomes);
    }
  }
}
