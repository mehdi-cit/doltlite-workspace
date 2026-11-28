import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError, WorkspaceOperationError, annotateError } from "./errors.js";
import { DEFAULT_BUSY_TIMEOUT_MS, type DoltLiteInstance } from "./instance.js";
import { getRegistry } from "./internal/registry.js";
import { resolveSandboxName } from "./internal/naming.js";
import { assertNonNegativeInt } from "./internal/sql.js";
import { attachInstance } from "./ops/attach.js";
import { diff, log } from "./ops/diff.js";
import { mergeBack, previewMerge, type PreviewOptions } from "./ops/merge-back.js";
import { hookOf } from "./internal/test-hooks.js";
import { runExecute, runQuery } from "./ops/query.js";
import { allStatus, listInstances } from "./ops/readonly.js";
import { saveWork } from "./ops/save.js";
import { previewSync, syncFromSource } from "./ops/sync.js";
import { assertNothingUnmerged, deleteSandboxes } from "./ops/teardown.js";
import type { AgentInstanceStatus, AgentWorkspace, DiffOptions, ExecuteResult, InstanceAttachOptions, InstanceDiff, InstanceInfo, InstanceLog, InstanceOutcome, InstanceStatus, LogOptions, MergeBackOptions, MergePreview, SyncOptions, WorkspaceDescription, WorkspaceOptions } from "./types.js";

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
  private readonly attaching = new Set<string>();

  constructor(options: WorkspaceOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter) {
    getRegistry(); // an incompatible registry throws here, at first use (D34)
    if (options.committer !== undefined && (typeof options.committer.name !== "string" || options.committer.name.length === 0)) {
      throw new LibraryError("INVALID_ARGUMENT", "committer.name must be a non-empty string.");
    }
    this.busyTimeoutMs = assertNonNegativeInt(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS, "busyTimeoutMs");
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
    if (this.instances.has(id) || this.attaching.has(id)) throw new LibraryError("INVALID_ARGUMENT", `An instance with the id "${id}" is already attached.`, id);
    this.attaching.add(id);
    try {
      const instance = await attachInstance(
        {
          adapter: this.adapter, busyTimeoutMs: this.busyTimeoutMs, committer: this.options.committer,
          sandboxBranch: this.sandboxBranchName, defaultSourceBranch: this.options.defaultSourceBranch
        },
        id, filePath, options
      );
      this.instances.set(id, instance);
    } finally {
      this.attaching.delete(id);
    }
  }

  getInstance(id: string): DoltLiteInstance {
    const instance = this.instances.get(id);
    if (instance === undefined) throw new LibraryError("INVALID_ARGUMENT", `No instance with the id "${id}" is attached.`, id);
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
      syncFromSource: (options) => this.syncFromSource(options)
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
   */
  async detachInstance(id: string, options: { discard?: boolean } = {}): Promise<void> {
    const instance = this.getInstance(id);
    const discard = options.discard === true;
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
    const discard = options.discard === true;
    const instances = this.allInstances();
    if (!discard) await assertNothingUnmerged(instances);
    const outcomes = await deleteSandboxes(instances, discard, (i) => { this.instances.delete(i.id); });
    const failures = outcomes.filter((o) => o.status === "failed");
    if (failures.length > 0) {
      throw new WorkspaceOperationError("destroy", `${failures.length} of ${outcomes.length} sandbox branch(es) could not be deleted. Call destroy again to retry.`, outcomes);
    }
  }
}
