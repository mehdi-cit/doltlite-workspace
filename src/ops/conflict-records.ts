// Conflict records: their shape, how they are built from DoltLite's conflict rows, and the strict check of the decisions about them.
// Used by the public helpers (conflicts.ts) and by the merge engine, which compares the records a decision was made on with what
// conflicts now.
import { LibraryError } from "../errors.js";
import type { Side } from "../types.js";

export type Row = Record<string, unknown>;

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

/** The value a caller chose for `key`, never one inherited from Object.prototype (a column may be called "constructor"). */
export function own<T>(map: Record<string, T> | undefined, key: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

export const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** One row of dolt_conflicts_<table>, split into its three versions. Values stay as they are given (native or JSON-encoded). */
export interface ConflictVersions {
  cols: string[];
  base: Row | null;
  sandbox: Row | null;
  source: Row | null;
  sandboxChange: RowChange;
  sourceChange: RowChange;
}

/**
 * The columns of a conflict row are, in order: from_root_ish, n base_, n our_, our_diff_type, n their_, their_diff_type,
 * dolt_conflict_id. They are read by position, because a table column called "diff_type" makes the names ambiguous.
 */
export function splitConflictRow(row: Row, sandboxIs: "our" | "their"): ConflictVersions {
  const keys = Object.keys(row);
  const n = (keys.length - 4) / 3;
  if (!Number.isInteger(n) || n < 1) throw new LibraryError("INVALID_ARGUMENT", "This is not a conflict row as previewMerge and previewSync return it.");
  const cols = keys.slice(1, 1 + n).map((k) => k.slice("base_".length));
  const at = (i: number): unknown => row[keys[i] as string];
  const ourChange = at(1 + 2 * n) as RowChange;
  const theirChange = at(2 + 3 * n) as RowChange;
  const version = (from: number, gone: boolean): Row | null => (gone ? null : Object.fromEntries(cols.map((c, i) => [c, at(from + i)])));
  const base = version(1, ourChange === "added" && theirChange === "added");
  const ours = version(1 + n, ourChange === "removed");
  const theirs = version(2 + 2 * n, theirChange === "removed");
  return sandboxIs === "our"
    ? { cols, base, sandbox: ours, source: theirs, sandboxChange: ourChange, sourceChange: theirChange }
    : { cols, base, sandbox: theirs, source: ours, sandboxChange: theirChange, sourceChange: ourChange };
}

/** The orientation-free record of one conflict row whose values are JSON-encoded. */
export function toRecord(instanceId: string, table: string, pk: string[], v: ConflictVersions): RowConflict {
  const { base, sandbox, source, sandboxChange, sourceChange } = v;
  const some = (sandbox ?? source ?? base) as Row;
  const key = Object.fromEntries(pk.map((c) => [c, some[c]]));
  const columns: ColumnConflict[] = v.cols
    .map((c) => ({ column: c, base: base?.[c] ?? null, sandbox: sandbox?.[c] ?? null, source: source?.[c] ?? null }))
    .filter((x) => !(sameValue(x.base, x.sandbox) && sameValue(x.base, x.source)))
    .map((x) => {
      const sandboxChanged = !sameValue(x.sandbox, x.base);
      const sourceChanged = !sameValue(x.source, x.base);
      const conflicting = sandbox !== null && source !== null && sandboxChanged && sourceChanged && !sameValue(x.sandbox, x.source);
      const defaultChoice: Side | null = conflicting ? null : sandboxChanged && !sourceChanged ? "sandbox" : "source";
      return { ...x, sandboxChanged, sourceChanged, conflicting, defaultChoice };
    });
  const kind: ConflictKind = base === null ? "both-added" : sandbox === null ? "sandbox-deleted-source-modified" : source === null ? "sandbox-modified-source-deleted" : "both-modified";
  return {
    conflictId: `${instanceId}/${table}/${JSON.stringify(key)}`,
    instanceId, table, key, kind, sandboxChange, sourceChange, base, sandbox, source, columns,
    allowedResolutions: sandbox !== null && source !== null ? ["sandbox", "source", "columns"] : ["sandbox", "source"],
    wholeRowLoses: {
      sandbox: columns.filter((c) => c.sourceChanged && !sameValue(c.source, c.sandbox)).map((c) => c.column),
      source: columns.filter((c) => c.sandboxChanged && !sameValue(c.source, c.sandbox)).map((c) => c.column)
    }
  };
}

/** Everything a decision rests on. Two records with the same signature describe the same conflict between the same versions. */
function signature(c: RowConflict): string {
  const row = (r: Row | null | undefined) => (r === null || r === undefined ? null : Object.entries(r).sort((a, b) => (a[0] < b[0] ? -1 : 1))); // the column order depends on the merge direction
  return JSON.stringify([c.table, c.conflictId, c.sandboxChange, c.sourceChange, row(c.base), row(c.sandbox), row(c.source)]);
}

/** Whether the conflicts found now are exactly the ones `known` describes: none new, none gone, no version changed. */
export function sameConflicts(now: readonly RowConflict[], known: readonly RowConflict[]): boolean {
  const a = now.map(signature).sort();
  const b = known.map(signature).sort();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

export const bad = (message: string): LibraryError => new LibraryError("INVALID_ARGUMENT", message);

/** Records come from the caller, perhaps through JSON: check the parts the library reads. */
export function assertConflictRecords(conflicts: unknown): asserts conflicts is RowConflict[] {
  const ok = (c: unknown) => typeof c === "object" && c !== null && typeof (c as RowConflict).conflictId === "string" && typeof (c as RowConflict).instanceId === "string" &&
    Array.isArray((c as RowConflict).columns) && Array.isArray((c as RowConflict).allowedResolutions);
  if (!Array.isArray(conflicts) || !conflicts.every(ok)) throw bad("conflicts must be the array readConflicts returned.");
}

/** Strict check of decisions against the conflicts they answer (they may come from an LLM: untrusted input). */
export function checkDecisions(conflicts: readonly RowConflict[], decisions: readonly ConflictDecision[]): Map<string, ConflictDecision> {
  assertConflictRecords(conflicts);
  if (!Array.isArray(decisions)) throw bad("decisions must be an array.");
  const byId = new Map(conflicts.map((c) => [c.conflictId, c]));
  if (byId.size !== conflicts.length) throw bad("Several conflicting rows share one conflictId (a table without a primary key), so decisions cannot tell them apart. Use a resolutions plan for that table.");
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
      for (const col of c.columns) if (col.defaultChoice === null && own(d.columns, col.column) === undefined) throw bad(`decisions[${i}]: column ${col.column} of ${c.conflictId} changed on both sides and needs a choice.`);
    } else if ("columns" in d) {
      throw bad(`decisions[${i}]: columns is only allowed with take: "columns".`);
    }
    out.set(c.conflictId, d);
  }
  for (const c of conflicts) if (!out.has(c.conflictId)) throw bad(`missing decision for ${c.conflictId}.`);
  return out;
}

