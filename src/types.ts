// Public types of spec sections 5 and 6.6. Adapter types live in adapter/types.ts.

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
  };
}
export interface MergeBackOptions { force?: boolean; resolutions?: ResolutionPlan }
export interface SyncOptions { force?: boolean; resolutions?: ResolutionPlan }

export interface ConflictReport {
  instanceId: string;
  sourceBranch: string;
  sandboxBranch: string;
  sourceDirty: boolean;
  dataConflicts: { table: string; count: number; rows?: unknown[] }[];
  schemaConflicts: { table: string; description: string }[];
  constraintViolations: { table: string; count: number }[];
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

export interface WorkspaceDescription {
  sandboxBranch: string;
  sandboxPrefix: string;
  instances: InstanceStatus[];
}

export interface InstanceInfo { id: string; filePath: string; sandboxBranch: string; sourceBranch: string }
export type StatusRow = { table_name: string; staged: boolean; status: "new table" | "modified" | "deleted" };
export interface InstanceStatus extends InstanceInfo {
  uncommitted: StatusRow[];
  unmergedCommits: number;
  behindSource: number;
  sourceDirty: boolean;
  ignoredChanges: boolean;
}
export interface DiffOptions {
  instanceId?: string;
  tables?: string[];
  includeRows?: boolean;
  includeUncommitted?: boolean;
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
    /** Added to the spec shape: true on entries that describe uncommitted changes (DiffOptions.includeUncommitted). */
    uncommitted?: boolean;
    stat?: Record<string, number>;
    rows?: unknown[];
    patch?: string[];
  }[];
}
export interface LogOptions { instanceId?: string; limit?: number }
export interface InstanceLog { instanceId: string; commits: Record<string, unknown>[] }
