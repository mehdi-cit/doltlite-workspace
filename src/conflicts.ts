// Conflict helpers that every application needs (ISSUE R-1): orientation-free conflict records, refusal classification,
// per-column resolution by rebasing (GUIDE 7.9), and an official fault-injection hook for application tests.
import { LibraryError, WorkspaceOperationError } from "./errors.js";
import { quoteIdent } from "./internal/sql.js";
import { TEST_HOOK, type FailureHook } from "./internal/test-hooks.js";
import type { InstanceOutcome, MergePreview, MergeValidator, ResolutionPlan, Side } from "./types.js";
import type { Workspace } from "./workspace.js";

type Row = Record<string, unknown>;

export type RowChange = "added" | "modified" | "removed";

/** One column of a conflicting row that differs between any two versions. */
export interface ColumnConflict {
  column: string;
  base: unknown;
  sandbox: unknown;
  source: unknown;
  /** The sandbox changed it (compared with base). */
  sandboxChanged: boolean;
  /** The source changed it (compared with base). */
  sourceChanged: boolean;
  /** Both changed it, to different values: a decision is required. */
  conflicting: boolean;
  /** What to keep when no decision names this column: the side that changed it alone, or null when both did (decide). */
  defaultChoice: Side | null;
}

export type ConflictKind = "both-modified" | "sandbox-deleted-source-modified" | "sandbox-modified-source-deleted" | "both-added";

/** One conflicting row, with no our_/their_ orientation: "sandbox" is your work, "source" is the branch you merge into. */
export interface RowConflict {
  /** `${instanceId}/${table}/${JSON.stringify(key)}`: stable within one read, quoted by decisions. */
  conflictId: string;
  instanceId: string;
  table: string;
  /** The primary-key values of the row. */
  key: Record<string, unknown>;
  kind: ConflictKind;
  sandboxChange: RowChange;
  sourceChange: RowChange;
  /** The common ancestor (null: both sides added the row). */
  base: Row | null;
  /** Your version (null: you deleted it). */
  sandbox: Row | null;
  /** The source's version (null: deleted there). */
  source: Row | null;
  /** Only the columns that differ between any two versions. */
  columns: ColumnConflict[];
  /** "sandbox" and "source" always; "columns" only when both sides still have the row. */
  allowedResolutions: ("sandbox" | "source" | "columns")[];
  /** Columns a whole-row choice would undo: taking the sandbox row reverts `sandbox`; taking the source row drops `source`. */
  wholeRowLoses: { sandbox: string[]; source: string[] };
}

/** A decision for one conflict, quoting its conflictId. JSON, so a UI or an LLM can produce it. */
export type ConflictDecision =
  | { conflictId: string; take: "sandbox" }
  | { conflictId: string; take: "source" }
  | { conflictId: string; take: "columns"; columns: Record<string, Side> };

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Turn a preview's conflicting rows into orientation-free records (ISSUE R-1, the helper of GUIDE 7.9). In a merge preview
 * `our_*` is the source and `their_*` the sandbox; in a sync preview it is the reverse; this hides that. Primary keys are read
 * from each table (`pragma_table_info`). The preview must have been taken with `includeRows`, and every conflicting row must
 * be in it (raise `rowLimit` otherwise; INVALID_ARGUMENT says so).
 */
export async function readConflicts(ws: Workspace, preview: MergePreview, direction: "merge" | "sync" = "merge"): Promise<RowConflict[]> {
  const sandboxSide = direction === "merge" ? "their" : "our";
  const sourceSide = direction === "merge" ? "our" : "their";
  const out: RowConflict[] = [];
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (t.rows ?? []) as Row[];
      if (rows.length < t.count) {
        throw new LibraryError("INVALID_ARGUMENT", `${report.instanceId}.${t.table} has ${t.count} conflicting rows but the preview holds ${rows.length}: call previewMerge/previewSync with includeRows: true and a rowLimit of at least ${t.count}.`, report.instanceId);
      }
      const pk = ((await ws.queryInstance(report.instanceId, "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [t.table])) as { name: string }[]).map((r) => r.name);
      for (const r of rows) {
        const cols = Object.keys(r).filter((k) => k.startsWith("base_")).map((k) => k.slice("base_".length));
        const version = (side: string, gone: boolean): Row | null => (gone ? null : Object.fromEntries(cols.map((c) => [c, r[`${side}_${c}`]])));
        const sandboxChange = r[`${sandboxSide}_diff_type`] as RowChange;
        const sourceChange = r[`${sourceSide}_diff_type`] as RowChange;
        const bothAdded = sandboxChange === "added" && sourceChange === "added";
        const base = version("base", bothAdded);
        const sandbox = version(sandboxSide, sandboxChange === "removed");
        const source = version(sourceSide, sourceChange === "removed");
        const some = (sandbox ?? source ?? base) as Row;
        const key = Object.fromEntries(pk.map((c) => [c, some[c]]));
        const columns: ColumnConflict[] = cols
          .map((c) => ({ column: c, base: base?.[c] ?? null, sandbox: sandbox?.[c] ?? null, source: source?.[c] ?? null }))
          .filter((x) => !(sameValue(x.base, x.sandbox) && sameValue(x.base, x.source)))
          .map((x) => {
            const sandboxChanged = !sameValue(x.sandbox, x.base);
            const sourceChanged = !sameValue(x.source, x.base);
            const conflicting = sandbox !== null && source !== null && sandboxChanged && sourceChanged && !sameValue(x.sandbox, x.source);
            const defaultChoice: Side | null = conflicting ? null : sandboxChanged && !sourceChanged ? "sandbox" : "source";
            return { ...x, sandboxChanged, sourceChanged, conflicting, defaultChoice };
          });
        const kind: ConflictKind = bothAdded ? "both-added" : sandbox === null ? "sandbox-deleted-source-modified" : source === null ? "sandbox-modified-source-deleted" : "both-modified";
        const rowsAlive = sandbox !== null && source !== null;
        out.push({
          conflictId: `${report.instanceId}/${t.table}/${JSON.stringify(key)}`,
          instanceId: report.instanceId, table: t.table, key, kind, sandboxChange, sourceChange, base, sandbox, source, columns,
          allowedResolutions: rowsAlive ? ["sandbox", "source", "columns"] : ["sandbox", "source"],
          wholeRowLoses: {
            sandbox: columns.filter((c) => c.sourceChanged && !sameValue(c.source, c.sandbox)).map((c) => c.column),
            source: columns.filter((c) => c.sandboxChanged && !sameValue(c.source, c.sandbox)).map((c) => c.column)
          }
        });
      }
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
  if (error.problems.length > 0) return "rules";
  if (error.reports.some((r) => r.constraintViolations.length > 0)) return "constraints";
  if (error.reports.some((r) => r.schemaConflicts.length > 0)) return "schema";
  if (error.reports.some((r) => r.dataConflicts.length > 0)) return "conflicts";
  return "other";
}

const bad = (message: string): LibraryError => new LibraryError("INVALID_ARGUMENT", message);

/** Strict check of decisions against the conflicts they answer (they may come from an LLM: untrusted input). */
function checkDecisions(conflicts: readonly RowConflict[], decisions: readonly ConflictDecision[]): Map<string, ConflictDecision> {
  if (!Array.isArray(decisions)) throw bad("decisions must be an array.");
  const byId = new Map(conflicts.map((c) => [c.conflictId, c]));
  const out = new Map<string, ConflictDecision>();
  for (const [i, d] of decisions.entries()) {
    if (typeof d !== "object" || d === null) throw bad(`decisions[${i}] must be an object.`);
    const extra = Object.keys(d).filter((k) => !["conflictId", "take", "columns"].includes(k));
    if (extra.length > 0) throw bad(`decisions[${i}] has unknown properties: ${extra.join(", ")}.`);
    const c = byId.get(d.conflictId);
    if (c === undefined) throw bad(`decisions[${i}] names an unknown conflictId ${JSON.stringify(d.conflictId)}.`);
    if (out.has(c.conflictId)) throw bad(`two decisions for ${c.conflictId}.`);
    if (!c.allowedResolutions.includes(d.take)) throw bad(`decisions[${i}]: take must be one of ${c.allowedResolutions.join(", ")} for ${c.conflictId}.`);
    if (d.take === "columns") {
      if (typeof d.columns !== "object" || d.columns === null) throw bad(`decisions[${i}]: columns must be an object { column: "sandbox" | "source" }.`);
      const known = new Set(c.columns.map((x) => x.column));
      for (const [col, side] of Object.entries(d.columns)) {
        if (!known.has(col)) throw bad(`decisions[${i}]: ${JSON.stringify(col)} is not a differing column of ${c.conflictId}.`);
        if (side !== "sandbox" && side !== "source") throw bad(`decisions[${i}]: column ${col} must be "sandbox" or "source".`);
      }
      for (const col of c.columns) if (col.defaultChoice === null && d.columns[col.column] === undefined) throw bad(`decisions[${i}]: column ${col.column} of ${c.conflictId} changed on both sides and needs a choice.`);
    } else if ("columns" in d) {
      throw bad(`decisions[${i}]: columns is only allowed with take: "columns".`);
    }
    out.set(c.conflictId, d);
  }
  for (const c of conflicts) if (!out.has(c.conflictId)) throw bad(`missing decision for ${c.conflictId}.`);
  return out;
}

export interface ResolveConflictsOptions {
  /** Passed to the final mergeBack (rules between databases). */
  validate?: MergeValidator;
  /** Passed to the final mergeBack with `validate`. After a timeout the resolution is already saved: call mergeBack again. */
  validateTimeoutMs?: number;
  /** The saveWork message of the resolution commit. Default: "resolve N conflict(s): <conflictId=take; ...>". */
  message?: string;
}

/**
 * Resolve conflicts per column (or per whole row) and merge (ISSUE R-1, the rebase recipe of GUIDE 7.9, built in):
 * 1. syncFromSource with "source" for every instance with conflicts: the sandbox now holds the source's data, all your
 *    non-conflicting work, and the source's version of each conflicting row;
 * 2. write each decision's final row by primary key (parameterized; identifiers checked against the table), one atomic
 *    executeBatch per database: "source" leaves the row as it is, "sandbox" restores yours (or deletes it), "columns" starts
 *    from the source's row and copies the columns chosen as "sandbox" (a column not named follows its defaultChoice);
 * 3. saveWork (the decisions are the audit trail), then mergeBack({ validate }).
 * Decisions are checked strictly first (one per conflict, allowed takes, known columns, a choice for every column changed on
 * both sides). Throws like mergeBack when the merge is refused again (for example the source moved in between: read the
 * conflicts again). Before step 1 nothing is changed. Unlike a resolution plan, a change the other side made to another column
 * of the same row is kept.
 */
export async function resolveConflicts(ws: Workspace, conflicts: readonly RowConflict[], decisions: readonly ConflictDecision[], options: ResolveConflictsOptions = {}): Promise<InstanceOutcome[]> {
  const chosen = checkDecisions(conflicts, decisions);
  const instances = [...new Set(conflicts.map((c) => c.instanceId))];
  if (instances.length > 0) {
    const plan: ResolutionPlan = Object.fromEntries(instances.map((id) => [id, { default: "source" as const }]));
    await ws.syncFromSource({ resolutions: plan });
  }
  const batches = new Map<string, { sql: string; params: unknown[] }[]>();
  for (const c of conflicts) {
    const d = chosen.get(c.conflictId) as ConflictDecision;
    if (d.take === "source") continue;
    let desired: Row | null;
    if (d.take === "sandbox") desired = c.sandbox;
    else {
      desired = { ...(c.source as Row) };
      for (const col of c.columns) if ((d.columns[col.column] ?? col.defaultChoice) === "sandbox") desired[col.column] = (c.sandbox as Row)[col.column];
    }
    const allowed = new Set(((await ws.queryInstance(c.instanceId, "SELECT name FROM pragma_table_info(?)", [c.table])) as { name: string }[]).map((r) => r.name));
    const pk = Object.keys(c.key);
    for (const k of [...pk, ...Object.keys(desired ?? {})]) if (!allowed.has(k)) throw bad(`${c.table} has no column ${JSON.stringify(k)}.`);
    const table = quoteIdent(c.table);
    const where = pk.map((k) => `${quoteIdent(k)} = ?`).join(" AND ");
    const keyValues = pk.map((k) => c.key[k]);
    const list = batches.get(c.instanceId) ?? [];
    batches.set(c.instanceId, list);
    if (desired === null) {
      list.push({ sql: `DELETE FROM ${table} WHERE ${where}`, params: keyValues });
      continue;
    }
    const current = ((await ws.queryInstance(c.instanceId, `SELECT * FROM ${table} WHERE ${where}`, keyValues)) as Row[])[0];
    const final = desired;
    if (current === undefined) {
      const cols = Object.keys(final);
      list.push({ sql: `INSERT INTO ${table} (${cols.map(quoteIdent).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, params: cols.map((k) => final[k]) });
    } else {
      const changed = Object.keys(final).filter((k) => !sameValue(current[k], final[k]));
      if (changed.length > 0) list.push({ sql: `UPDATE ${table} SET ${changed.map((k) => `${quoteIdent(k)} = ?`).join(", ")} WHERE ${where}`, params: [...changed.map((k) => final[k]), ...keyValues] });
    }
  }
  for (const [id, batch] of batches) await ws.executeBatch(id, batch);
  const summary = decisions.map((d) => `${d.conflictId}=${d.take}`).join("; ");
  await ws.saveWork((options.message ?? `resolve ${decisions.length} conflict(s): ${summary}`).slice(0, 500));
  return ws.mergeBack({
    ...(options.validate === undefined ? {} : { validate: options.validate }),
    ...(options.validateTimeoutMs === undefined ? {} : { validateTimeoutMs: options.validateTimeoutMs })
  });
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
  const holder = ws as unknown as Record<symbol, FailureHook | undefined>;
  if (hook === undefined) delete holder[TEST_HOOK];
  else if (typeof hook === "function") holder[TEST_HOOK] = hook;
  else throw bad("hook must be a function or undefined.");
}
