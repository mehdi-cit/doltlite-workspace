// Public types of spec sections 5 and 6.6. Adapter types live in adapter/types.ts.
import type { RowConflict } from "./ops/conflict-records.js";

export interface WorkspaceOptions {
  defaultSourceBranch?: string;
  sandboxBranchName?: string;
  sandboxPrefix?: string;
  busyTimeoutMs?: number;
  committer?: { name: string; email?: string };
}
export interface InstanceConfig { defaultSourceBranch?: string }
export interface InstanceAttachOptions {
  sourceBranch?: string;
  config?: InstanceConfig;
  resume?: boolean;
}

export type Side = "sandbox" | "source";
export type RowChoice = { pk: Record<string, unknown>; take: Side };
export interface ResolutionPlan {
  [instanceId: string]: {
    default?: Side;
    tables?: { [table: string]: Side | { rows: RowChoice[] } };
    /**
     * Row-level resolution writes the real table, so its triggers fire. A trigger that the merge brings in (not on the branch
     * being merged into before the merge) could change rows no report showed, so such a resolution is refused unless this is
     * true (ISSUE G-3). Triggers that were already there are always allowed.
     */
    allowNewTriggers?: boolean;
  };
}
/**
 * What a `mergeBack` validate hook can read: every instance as it WILL be after the merge (the prepared, not yet committed
 * merge of its source branch, or the source as it is when that instance has nothing to merge), while every file is locked.
 */
export interface MergeValidationView {
  /** The ids of the instances being merged. */
  readonly instanceIds: readonly string[];
  /** One read-only statement against one instance's merged state. The guard applies: no writes, no version control. */
  query(instanceId: string, sql: string, params?: unknown[]): Promise<unknown[]>;
}
/** Return (or resolve to) a list of problems to refuse the merge; an empty list or nothing lets it commit. Throwing also refuses it. */
export type MergeValidator = (view: MergeValidationView) => readonly string[] | void | Promise<readonly string[] | void>;
export interface MergeBackOptions {
  force?: boolean;
  resolutions?: ResolutionPlan;
  /**
   * Rules across databases, checked on the merged data with every file locked, just before anything is committed. If it
   * returns problems (or throws), every instance is rolled back and nothing is committed anywhere.
   */
  validate?: MergeValidator;
  /**
   * Abort the merge when `validate` has not finished after this many milliseconds (at least 1). Every file is rolled back and
   * unlocked, and the call throws WorkspaceOperationError with `timedOut: true`. Default: no limit. It cannot interrupt code that
   * blocks the thread.
   */
  validateTimeoutMs?: number;
}
export interface SyncOptions {
  force?: boolean;
  resolutions?: ResolutionPlan;
  /**
   * The conflicts the resolutions were decided on (from readConflicts). When what conflicts now is anything else (a changed version, a new
   * conflict, one that is gone), the call throws WorkspaceOperationError with `conflictsChanged: true` and changes nothing.
   */
  conflicts?: readonly RowConflict[];
}

export interface ConflictReport {
  instanceId: string;
  sourceBranch: string;
  sandboxBranch: string;
  sourceDirty: boolean;
  dataConflicts: { table: string; count: number; rows?: unknown[] }[];
  schemaConflicts: { table: string; description: string }[];
  /** With `includeRows`, `rows` holds up to `rowLimit` violating rows of the merged data (DoltLite's dolt_constraint_violations_<table>). */
  constraintViolations: { table: string; count: number; rows?: unknown[] }[];
}
export interface MergePreview { clean: boolean; instances: ConflictReport[] }
export interface InstanceOutcome {
  instanceId: string;
  status: "succeeded" | "failed" | "skipped";
  detail?: string;
  commitHash?: string;
  error?: { message: string; retryable: boolean };
}
export interface ExecuteResult {
  changes: number;
  lastInsertRowid: number | string;
  rows?: unknown[];
}
/** What one statement of `executeBatch` did. */
export interface BatchStatementResult {
  /** Rows this statement inserted, updated or deleted, those changed by its triggers and foreign-key actions included. */
  changes: number;
  /** The connection's last inserted rowid after this statement: a statement that inserts nothing keeps the one from before. */
  lastInsertRowid: number | string;
  /** Present exactly when the statement returns columns (`RETURNING`, `SELECT`); empty when no row matched. Values as in `ExecuteResult.rows`. */
  rows?: unknown[];
}
/** The result of `executeBatch`: `changes` is the sum over `results`, `lastInsertRowid` that of the last one. */
export interface BatchResult extends ExecuteResult {
  /** One entry per statement, in order. */
  results: BatchStatementResult[];
}
/** One statement of `executeBatch`: exactly one SQL statement and its positional parameters. */
export interface BatchStatement { sql: string; params?: unknown[] }

export interface WorkspaceDescription {
  sandboxBranch: string;
  sandboxPrefix: string;
  instances: InstanceStatus[];
}

export interface InstanceInfo {
  id: string;
  /** The same value as `id`, under the name the other results (`diff`, `log`, outcomes, reports) use. */
  instanceId: string;
  filePath: string;
  sandboxBranch: string;
  sourceBranch: string;
}
export type StatusRow = { table_name: string; staged: boolean; status: "new table" | "modified" | "deleted" };
export interface InstanceStatus extends InstanceInfo {
  uncommitted: StatusRow[];
  unmergedCommits: number;
  behindSource: number;
  sourceDirty: boolean;
  ignoredChanges: boolean;
  /**
   * The source branch no longer exists (someone deleted or renamed it). Nothing can be merged or synced; `unmergedCommits` and
   * `behindSource` are 0 because there is nothing to compare with. `destroy({ discard: true })` still deletes the sandbox.
   */
  sourceMissing: boolean;
}
export interface DiffOptions {
  instanceId?: string;
  tables?: string[];
  includeRows?: boolean;
  includeUncommitted?: boolean;
  /** Rows (or patch statements) per table, default 100. The table's `stat` has the full counts; page with `offset`. */
  limit?: number;
  offset?: number;
  format?: "rows" | "patch";
}
export interface InstanceDiff {
  instanceId: string;
  tables: {
    name: string;
    diffType: string;
    primaryKeyChanged?: boolean;
    /** With `includeRows`: DoltLite cannot list the rows of a table with this name ("stat" or "summary"). */
    rowsUnavailable?: boolean;
    /** Added to the spec shape: true on entries that describe uncommitted changes (DiffOptions.includeUncommitted). */
    uncommitted?: boolean;
    stat?: Record<string, number>;
    rows?: unknown[];
    patch?: string[];
  }[];
}
export interface LogOptions { instanceId?: string; limit?: number }
/** One commit of `log()`: the columns of `dolt_log`. */
export interface LogCommit { commit_hash: string; committer: string; email: string; date: string; message: string; [column: string]: unknown }
export interface InstanceLog { instanceId: string; commits: LogCommit[] }

/** An instance as an agent sees it: no file path. */
export type AgentInstanceInfo = Omit<InstanceInfo, "filePath">;
export type AgentInstanceStatus = Omit<InstanceStatus, "filePath">;
export interface AgentWorkspaceDescription { sandboxBranch: string; sandboxPrefix: string; instances: AgentInstanceStatus[] }

/**
 * What `Workspace.agentView()` hands to an agent or other untrusted code: work inside the sandboxes, look at the situation, save,
 * preview and pull the source's changes into the sandboxes. It cannot merge into a source branch, end or discard the workspace,
 * attach files, reach an instance object, or learn file paths. Those stay with the code that holds the Workspace.
 */
export interface AgentWorkspace {
  readonly sandboxBranch: string;
  queryInstance(id: string, sql: string, params?: unknown[]): Promise<unknown[]>;
  executeInstance(id: string, sql: string, params?: unknown[]): Promise<ExecuteResult>;
  executeBatch(id: string, statements: readonly BatchStatement[]): Promise<BatchResult>;
  describe(): Promise<AgentWorkspaceDescription>;
  listInstances(): Promise<AgentInstanceInfo[]>;
  status(): Promise<AgentInstanceStatus[]>;
  diff(options?: DiffOptions): Promise<InstanceDiff[]>;
  log(options?: LogOptions): Promise<InstanceLog[]>;
  saveWork(message: string): Promise<InstanceOutcome[]>;
  previewMerge(options?: { includeRows?: boolean; rowLimit?: number }): Promise<MergePreview>;
  previewSync(options?: { includeRows?: boolean; rowLimit?: number }): Promise<MergePreview>;
  syncFromSource(options?: SyncOptions): Promise<InstanceOutcome[]>;
}
