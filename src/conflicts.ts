// Conflict helpers that every application needs (ISSUE R-1): orientation-free conflict records, refusal classification,
// per-column resolution by rebasing (GUIDE 7.9), and an official fault-injection hook for application tests.
import { LibraryError, WorkspaceOperationError } from "./errors.js";
import { checkOptionNames } from "./internal/options.js";
import { TEST_HOOK, hookOf, type FailureHook } from "./internal/test-hooks.js";
import { bad, checkDecisions, splitConflictRow, toRecord, type ConflictDecision, type Row, type RowConflict } from "./ops/conflict-records.js";
import { checkMergeOptions } from "./ops/merge-back.js";
import { runMerge } from "./ops/merge-engine.js";
import type { InstanceOutcome, MergePreview, MergeValidator } from "./types.js";
import type { Workspace } from "./workspace.js";

export type { ColumnConflict, ConflictDecision, ConflictKind, RowChange, RowConflict } from "./ops/conflict-records.js";

function assertWorkspace(ws: unknown): void {
  if (typeof (ws as Workspace | null | undefined)?.allInstances !== "function") throw bad("The first argument must be a Workspace.");
}

/**
 * Turn a preview's conflicting rows into orientation-free records (ISSUE R-1, the helper of GUIDE 7.9). In a merge preview
 * `our_*` is the source and `their_*` the sandbox; in a sync preview it is the reverse; this hides that. Primary keys are read
 * from each table (`pragma_table_info`). The preview must have been taken with `includeRows`, and every conflicting row must
 * be in it (raise `rowLimit` otherwise; INVALID_ARGUMENT says so).
 */
export async function readConflicts(ws: Workspace, preview: MergePreview, direction: "merge" | "sync" = "merge"): Promise<RowConflict[]> {
  assertWorkspace(ws);
  if (!Array.isArray((preview as MergePreview | null | undefined)?.instances)) throw bad("preview must be the result of previewMerge or previewSync.");
  if (direction !== "merge" && direction !== "sync") throw bad('direction must be "merge" or "sync".');
  const out: RowConflict[] = [];
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (t.rows ?? []) as Row[];
      if (rows.length < t.count) {
        throw new LibraryError("INVALID_ARGUMENT", `${report.instanceId}.${t.table} has ${t.count} conflicting rows but the preview holds ${rows.length}: call previewMerge/previewSync with includeRows: true and a rowLimit of at least ${t.count}.`, report.instanceId);
      }
      const pk = ((await ws.queryInstance(report.instanceId, "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [t.table])) as { name: string }[]).map((r) => r.name);
      for (const r of rows) out.push(toRecord(report.instanceId, t.table, pk, splitConflictRow(r, direction === "merge" ? "their" : "our")));
    }
  }
  return out;
}

export type Refusal = "partial" | "conflicts" | "constraints" | "schema" | "rules" | "other" | "timeout";

/**
 * Classify a refused mergeBack / syncFromSource (GUIDE 7.9): `partial` (finish with mergeBack, never discard), `rules` (your
 * validate said no), `constraints` (fix your rows; they also block sync), `schema` (undo your schema change), `conflicts`
 * (decide), `other` (not a WorkspaceOperationError, or none of these).
 */
export function refusalOf(error: unknown): Refusal {
  if (!(error instanceof WorkspaceOperationError)) return "other";
  if (error.partial) return "partial";
  if (error.timedOut) return "timeout";
  if (error.conflictsChanged) return "conflicts";
  if (error.problems.length > 0) return "rules";
  if (error.reports.some((r) => r.constraintViolations.length > 0)) return "constraints";
  if (error.reports.some((r) => r.schemaConflicts.length > 0)) return "schema";
  if (error.reports.some((r) => r.dataConflicts.length > 0)) return "conflicts";
  return "other";
}

export interface ResolveConflictsOptions {
  /** Passed to the final mergeBack (rules between databases). */
  validate?: MergeValidator;
  /** Passed to the final mergeBack with `validate`. After a timeout the resolution is already saved: call mergeBack again. */
  validateTimeoutMs?: number;
  /** The message of the resolution commit. Default: "resolve N conflict(s): <conflictId=take; ...>". */
  message?: string;
}

/**
 * Resolve conflicts per column (or per whole row) and merge (ISSUE R-1, the rebase recipe of GUIDE 7.9, built in):
 * 1. in ONE transaction per database, with every file locked: merge the source into the sandbox, check that what conflicts now
 *    is exactly what `conflicts` describes, write each decision ("source" the source's row, "sandbox" yours or its deletion,
 *    "columns" the source's row with the columns chosen as "sandbox"; a column not named follows its defaultChoice), check
 *    every constraint again, and commit. The decisions are the commit message: the audit trail;
 * 2. mergeBack({ validate }).
 * If anything is refused or fails in step 1, nothing has changed, in any database. When the source or the sandbox changed since
 * `readConflicts` (a version of a decided row, a new conflict, one that is gone), the call throws WorkspaceOperationError with
 * `conflictsChanged: true` (refusalOf says "conflicts"): read the conflicts again and decide again. If step 2 is refused, the
 * decisions are saved in the sandbox and nothing reached the source: treat it like any refused mergeBack.
 * Decisions are checked strictly first (one per conflict, allowed takes, known columns, a choice for every column changed on
 * both sides). Unlike a resolution plan, a change the other side made to another column of the same row is kept.
 */
export async function resolveConflicts(ws: Workspace, conflicts: readonly RowConflict[], decisions: readonly ConflictDecision[], options: ResolveConflictsOptions = {}): Promise<InstanceOutcome[]> {
  assertWorkspace(ws);
  checkOptionNames(options, ["validate", "validateTimeoutMs", "message"]);
  if (options.message !== undefined && (typeof options.message !== "string" || options.message.trim().length === 0)) throw bad("message must be a non-empty string.");
  const mergeOptions = {
    ...(options.validate === undefined ? {} : { validate: options.validate }),
    ...(options.validateTimeoutMs === undefined ? {} : { validateTimeoutMs: options.validateTimeoutMs })
  };
  checkMergeOptions(mergeOptions); // before anything is saved
  const chosen = checkDecisions(conflicts, decisions);
  if (conflicts.length > 0) {
    const summary = decisions.map((d) => `${d.conflictId}=${d.take}`).join("; ");
    await runMerge(ws.allInstances(), {
      operation: "resolveConflicts", direction: "sync", preview: false, force: false, resolutions: undefined, includeRows: false, rowLimit: 0,
      hook: hookOf(ws), known: conflicts, decisions: chosen, message: (options.message ?? `resolve ${decisions.length} conflict(s): ${summary}`).slice(0, 500)
    });
  }
  return ws.mergeBack(mergeOptions);
}

/**
 * FOR TESTS ONLY: inject failures into a workspace's merge engine, to test how an application handles a partial merge or a
 * crash at a precise point. `hook(point)` is called at each point; throwing there simulates the failure. Points:
 * - `afterPrepare:<instanceId>`: after an instance is prepared; a throw aborts the whole call like a crash;
 * - `beforeCommit:<instanceId>`: in that instance's commit step; a throw is that instance's failure, the others go on (a
 *   real partial merge when another instance committed first);
 * - `afterCommit:<instanceId>`: after that instance committed; a throw aborts the call (the rest stay uncommitted).
 * Pass `undefined` to remove the hook. Never use it in production code.
 */
export function setFaultHook(ws: Workspace, hook: ((point: string) => void) | undefined): void {
  assertWorkspace(ws);
  const holder = ws as unknown as Record<symbol, FailureHook | undefined>;
  if (hook === undefined) delete holder[TEST_HOOK];
  else if (typeof hook === "function") holder[TEST_HOOK] = hook;
  else throw bad("hook must be a function or undefined.");
}
