// The public surface of doltlite-workspace (spec section 5). The hints module is the separate entry point "doltlite-workspace/hints".
export { Workspace } from "./workspace.js";
export { DoltLiteInstance } from "./instance.js";
export type { DoltLiteInstanceOptions } from "./instance.js";
export { createDatabase } from "./create-database.js";
export { listSandboxes, findSandbox, deleteSandboxes, compactDatabase } from "./maintenance.js";
export type { SandboxListOptions, SandboxInfo, SandboxLocation, DeleteSandboxesOptions, SandboxDeletion } from "./maintenance.js";
export { readConflicts, refusalOf, resolveConflicts, setFaultHook } from "./conflicts.js";
export type { RowConflict, ColumnConflict, ConflictKind, ConflictDecision, RowChange, Refusal, ResolveConflictsOptions } from "./conflicts.js";
export { listBranches, createBranch, renameBranch, deleteBranch } from "./branches.js";
export type { BranchInfo, BranchOptions, CreateBranchOptions, DeleteBranchOptions } from "./branches.js";
export { compareRevisions } from "./compare.js";
export type { CompareChange, CompareOptions, RevisionComparison, SchemaComparison, TableComparison } from "./compare.js";
export { listDatabases } from "./list-databases.js";
export type { DatabaseFile, DatabaseFileProblem, DatabaseListing } from "./list-databases.js";
export type { CreateDatabaseOptions } from "./create-database.js";
export { doltliteAdapter } from "./adapter/doltlite-adapter.js";
export type { IStatement, IDatabaseConnection, IDatabaseDriverAdapter } from "./adapter/types.js";
export { WORKSPACE_ALLOWED_DOLT_FUNCTIONS } from "./internal/guard.js";
export { WORKSPACE_AGENT_GUIDE } from "./agent-guide.js";
export { GENERATED_SANDBOX_NAME, isValidSandboxName } from "./internal/naming.js";
export { toJsonValue } from "./internal/json.js";
export { LibraryError, WorkspaceOperationError } from "./errors.js";
export type { LibraryErrorCode } from "./errors.js";
export type {
  WorkspaceOptions,
  InstanceConfig,
  InstanceAttachOptions,
  Side,
  RowChoice,
  ResolutionPlan,
  MergeBackOptions,
  MergeValidationView,
  MergeValidator,
  AgentWorkspace,
  AgentInstanceInfo,
  AgentInstanceStatus,
  AgentWorkspaceDescription,
  SyncOptions,
  ConflictReport,
  MergePreview,
  InstanceOutcome,
  ExecuteResult,
  BatchStatement,
  BatchStatementResult,
  BatchResult,
  WorkspaceDescription,
  InstanceInfo,
  StatusRow,
  InstanceStatus,
  DiffOptions,
  InstanceDiff,
  LogOptions,
  InstanceLog,
  LogCommit
} from "./types.js";
