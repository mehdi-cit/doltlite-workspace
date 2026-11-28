// Reading conflicts (GUIDE 7.9), telling refusals apart, and printing them for a person or an LLM.
import { LibraryError, WorkspaceOperationError, type MergePreview, type Workspace } from "doltlite-workspace";

export type Out = (line: string) => void;

type RowChange = "added" | "modified" | "removed";
export interface ColumnConflict { column: string; base: unknown; sandbox: unknown; source: unknown; conflicting: boolean }
export interface RowConflict {
  instanceId: string;
  table: string;
  key: Record<string, unknown>;
  base: Record<string, unknown> | null;
  sandbox: Record<string, unknown> | null;
  source: Record<string, unknown> | null;
  sandboxChange: RowChange;
  sourceChange: RowChange;
  columns: ColumnConflict[];
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** `direction`: "merge" for a previewMerge, "sync" for a previewSync. `keyColumns` names each table's primary key. */
export function readConflicts(preview: MergePreview, direction: "merge" | "sync", keyColumns: (instanceId: string, table: string) => readonly string[]): RowConflict[] {
  const sandboxSide = direction === "merge" ? "their" : "our";
  const sourceSide = direction === "merge" ? "our" : "their";
  const out: RowConflict[] = [];
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (t.rows ?? []) as Record<string, unknown>[];
      if (rows.length < t.count) throw new Error(`${report.instanceId}.${t.table}: ${t.count} conflicting rows but only ${rows.length} read; raise rowLimit`);
      for (const r of rows) {
        const cols = Object.keys(r).filter((k) => k.startsWith("base_")).map((k) => k.slice("base_".length));
        const version = (side: string, gone: boolean): Record<string, unknown> | null =>
          gone ? null : Object.fromEntries(cols.map((c) => [c, r[`${side}_${c}`]]));
        const sandboxChange = r[`${sandboxSide}_diff_type`] as RowChange;
        const sourceChange = r[`${sourceSide}_diff_type`] as RowChange;
        const base = version("base", sandboxChange === "added" && sourceChange === "added");
        const sandbox = version(sandboxSide, sandboxChange === "removed");
        const source = version(sourceSide, sourceChange === "removed");
        const some = (sandbox ?? source ?? base) as Record<string, unknown>;
        const key = Object.fromEntries(keyColumns(report.instanceId, t.table).map((c) => [c, some[c]]));
        const columns = cols
          .map((c) => ({ column: c, base: base?.[c] ?? null, sandbox: sandbox?.[c] ?? null, source: source?.[c] ?? null }))
          .filter((x) => !(sameValue(x.base, x.sandbox) && sameValue(x.base, x.source)))
          .map((x) => ({ ...x, conflicting: sandbox !== null && source !== null && !sameValue(x.sandbox, x.base) && !sameValue(x.source, x.base) && !sameValue(x.sandbox, x.source) }));
        out.push({ instanceId: report.instanceId, table: t.table, key, base, sandbox, source, sandboxChange, sourceChange, columns });
      }
    }
  }
  return out;
}

/** Primary keys from SQLite itself (allowed in a workspace), collected before the synchronous readConflicts. */
export async function primaryKeysOf(ws: Workspace, preview: MergePreview): Promise<(instanceId: string, table: string) => string[]> {
  const pks = new Map<string, string[]>();
  for (const report of preview.instances) {
    for (const t of report.dataConflicts) {
      const rows = (await ws.queryInstance(report.instanceId, "SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", [t.table])) as { name: string }[];
      pks.set(`${report.instanceId}.${t.table}`, rows.map((r) => r.name));
    }
  }
  return (id, table) => pks.get(`${id}.${table}`) ?? [];
}

export type Refusal = "partial" | "conflicts" | "constraints" | "schema" | "rules" | "source-dirty" | "unsaved" | "other";

export function refusalOf(error: unknown): Refusal {
  if (error instanceof LibraryError) {
    if (error.code === "SOURCE_DIRTY") return "source-dirty";
    if (error.code === "UNSAVED_WORK") return "unsaved";
    return "other";
  }
  if (!(error instanceof WorkspaceOperationError)) return "other";
  if (error.partial) return "partial";                                                   // finish with mergeBack(), never discard
  if (error.problems.length > 0) return "rules";                                         // the validate hook said no
  if (error.reports.some((r) => r.constraintViolations.length > 0)) return "constraints"; // fix these first: they also block a sync
  if (error.reports.some((r) => r.schemaConflicts.length > 0)) return "schema";
  if (error.reports.some((r) => r.dataConflicts.length > 0)) return "conflicts";
  return "other";
}

/** The retry helper of GUIDE section 6: only errors flagged `retryable` (a busy database) are retried. */
export async function retrying<T>(call: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await call();
    } catch (error) {
      const retryable = (error as { retryable?: boolean }).retryable === true ||
        (error instanceof WorkspaceOperationError && error.outcomes.some((o) => o.error?.retryable));
      if (!retryable || i >= attempts) throw error;
    }
  }
}

// ---------------------------------------------------------------- printing

const show = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v ?? null));

/** A business label for a conflicting row: what a person recognises (sku and name, order and line, warehouse and item). */
export function labelOf(c: RowConflict): string {
  const r = (c.sandbox ?? c.source ?? c.base) ?? {};
  if (c.table === "items") return `${String(r.sku)} ${show(r.name)}`;
  if (c.table === "po_lines") return `order ${String(r.po_id)} line ${String(r.line_no)} (item ${String(r.item_id)}, qty ${String(r.qty)})`;
  if (c.table === "stock") return `stock of item ${String(r.item_id)} in ${String(r.warehouse_id)}`;
  if (c.table === "suppliers") return `${String(r.id)} ${show(r.display_name)}`;
  return JSON.stringify(c.key);
}

export function kindOf(c: RowConflict): string {
  if (c.sandboxChange === "added" && c.sourceChange === "added") return "both created the same key";
  if (c.sandbox === null || c.source === null) return "one side deleted the row, the other changed it";
  return "both changed the same cell";
}

export function printRowConflicts(out: Out, conflicts: RowConflict[], byPolicy: RowConflict[] = []): void {
  conflicts.forEach((c, i) => {
    out(`CONFLICT ${i + 1} of ${conflicts.length}  ${c.instanceId}.${c.table} ${JSON.stringify(c.key)}  ${labelOf(c)}`);
    out(`  ${kindOf(c)}`);
    const oneSideGone = c.sandbox === null || c.source === null;
    for (const col of c.columns.filter((x) => !oneSideGone || (c.sandbox !== null ? !sameValue(x.sandbox, x.base) : !sameValue(x.source, x.base)))) {
      const who = col.conflicting ? "<- both changed" : sameValue(col.sandbox, col.base) ? "(only theirs changed)" : "(only yours changed)";
      out(`  ${col.column.padEnd(16)} base=${show(col.base)}  yours=${show(col.sandbox)}  theirs=${show(col.source)}   ${who}`);
    }
    if (c.sandbox === null) out("  yours: the row is deleted");
    if (c.source === null) out("  theirs: the row is deleted");
    out("  options: [m]ine  [t]heirs  [v]alue");
  });
  for (const c of byPolicy) {
    out(`RESOLVED BY POLICY  ${c.instanceId}.${c.table} ${JSON.stringify(c.key)}  ${labelOf(c)}  (stock counts from this app win; no question asked)`);
    for (const col of c.columns) out(`  ${col.column.padEnd(16)} base=${show(col.base)}  yours=${show(col.sandbox)}  theirs=${show(col.source)}`);
  }
}
