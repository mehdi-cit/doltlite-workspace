// diff and log (spec 6.6, D15, D31, D32). Ranges are bound parameters; table names go through quoteIdent.
import { LibraryError, annotateError } from "../errors.js";
import type { Conn } from "../internal/connection.js";
import { toJsonValue } from "../internal/json.js";
import { assertNonNegativeInt, quoteIdent } from "../internal/sql.js";
import type { DoltLiteInstance } from "../instance.js";
import type { DiffOptions, InstanceDiff, InstanceLog, LogCommit, LogOptions } from "../types.js";
import { readOnlyJob } from "./readonly.js";

type TableEntry = InstanceDiff["tables"][number];

function pickInstances(all: DoltLiteInstance[], instanceId: string | undefined): DoltLiteInstance[] {
  if (instanceId === undefined) return all;
  const found = all.find((i) => i.id === instanceId);
  if (found === undefined) throw new LibraryError("INVALID_ARGUMENT", `No instance with the id "${instanceId}" is attached.`, instanceId);
  return [found];
}

function owner(inst: DoltLiteInstance) {
  const o = inst.state.owner;
  if (o === undefined) throw new LibraryError("INVALID_ARGUMENT", `The instance "${inst.id}" is not owned by a workspace.`, inst.id);
  return o;
}

function wrap<T>(inst: DoltLiteInstance, work: () => Promise<T>): Promise<T> {
  return work().catch((e: unknown) => {
    if (e instanceof LibraryError) {
      e.instanceId ??= inst.id;
      throw e;
    }
    throw annotateError(e, inst.id);
  });
}

interface DiffSource {
  /** dolt_diff_summary / dolt_diff_stat / dolt_patch arguments: one range, or two revisions. */
  args: string[];
  /** Rows of one table: SQL after FROM, and its parameters. */
  rowsFrom: (table: string) => { from: string; where: string; params: unknown[] };
  uncommitted: boolean;
}

/** `<source>...<sandbox>`: from the merge base to the sandbox. Source changes made after branching do not appear. */
function committedSource(source: string, sandbox: string): DiffSource {
  const range = `${source}...${sandbox}`;
  return {
    args: [range],
    uncommitted: false,
    rowsFrom: (table) => ({ from: `${quoteIdent("dolt_diff_" + table)}(?)`, where: "", params: [range] })
  };
}

/** Uncommitted changes of the sandbox: HEAD to WORKING. */
function workingSource(): DiffSource {
  return {
    args: ["HEAD", "WORKING"],
    uncommitted: true,
    rowsFrom: (table) => ({ from: quoteIdent("dolt_diff_" + table), where: " WHERE to_commit = ?", params: ["WORKING"] })
  };
}

const placeholders = (n: number) => Array(n).fill("?").join(", ");

/** Rows (or patch statements) per table that diff returns when no `limit` is given. Page with `offset`. */
export const DEFAULT_DIFF_LIMIT = 100;

async function tablesOf(conn: Conn, src: DiffSource, options: DiffOptions, paging: { limit: number; offset: number }): Promise<TableEntry[]> {
  const summary = await conn.all(`SELECT from_table_name, to_table_name, diff_type FROM dolt_diff_summary(${placeholders(src.args.length)}) ORDER BY 1, 2`, src.args);
  const stats = await conn.all(`SELECT * FROM dolt_diff_stat(${placeholders(src.args.length)}) ORDER BY table_name`, src.args);
  const inSummary = new Set(summary.map((r) => String(r.to_table_name || r.from_table_name)));
  const wanted = options.tables === undefined ? undefined : new Set(options.tables);
  const entries: TableEntry[] = [];

  for (const r of summary) {
    const name = String(r.to_table_name || r.from_table_name);
    if (wanted && !wanted.has(name)) continue;
    const stat = stats.find((s) => String(s.table_name) === name);
    const entry: TableEntry = { name, diffType: String(r.diff_type) };
    if (stat !== undefined) entry.stat = statOf(stat);
    if (src.uncommitted) entry.uncommitted = true;
    entries.push(entry);
  }
  // A table whose primary key changed: stat has one all-zero row, summary omits it, and it gets no row detail (spec 6.6).
  for (const s of stats) {
    const name = String(s.table_name);
    if (inSummary.has(name) || (wanted && !wanted.has(name))) continue;
    const entry: TableEntry = { name, diffType: "modified", primaryKeyChanged: true };
    if (src.uncommitted) entry.uncommitted = true;
    entries.push(entry);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.primaryKeyChanged === true) continue;
    if (options.format === "patch") {
      const patchArgs = [...src.args, entry.name];
      const rows = await conn.all(`SELECT statement FROM dolt_patch(${placeholders(patchArgs.length)}) ORDER BY statement_order LIMIT ? OFFSET ?`, [...patchArgs, paging.limit, paging.offset]);
      entry.patch = rows.map((r) => String(r.statement));
    } else if (options.includeRows === true) {
      const { from, where, params } = src.rowsFrom(entry.name);
      const rows = await conn.all(`SELECT * FROM ${from}${where} LIMIT ? OFFSET ?`, [...params, paging.limit, paging.offset]);
      entry.rows = rows.map((r) => toJsonValue(r));
    }
  }
  return entries;
}

function statOf(row: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(row)) if (k !== "table_name") out[k] = Number(v);
  return out;
}

/**
 * What each sandbox changed relative to its source (spec 6.6): tables, optionally rows or a SQL patch, optionally the
 * uncommitted changes as extra entries marked `uncommitted: true`. Paging (`limit`, default 100, and `offset`) applies to the rows
 * or patch statements of each table; the table's `stat` gives the full counts.
 */
export async function diff(instances: DoltLiteInstance[], options: DiffOptions = {}): Promise<InstanceDiff[]> {
  const selected = pickInstances(instances, options.instanceId);
  // bounded by default, like previewMerge: the agent view exposes diff, and a huge table must not be read into memory at once (ISSUE D-3)
  const limit = options.limit === undefined ? DEFAULT_DIFF_LIMIT : assertNonNegativeInt(options.limit, "limit");
  const offset = options.offset === undefined ? 0 : assertNonNegativeInt(options.offset, "offset");
  if (options.format !== undefined && options.format !== "rows" && options.format !== "patch") {
    throw new LibraryError("INVALID_ARGUMENT", 'format must be "rows" or "patch".');
  }
  return Promise.all(
    selected.map((inst) =>
      wrap(inst, async () => {
        const o = owner(inst);
        const conn = inst.connection();
        return readOnlyJob(conn, async () => {
          const tables = await tablesOf(conn, committedSource(o.sourceBranch, o.sandboxBranch), options, { limit, offset });
          if (options.includeUncommitted === true) tables.push(...(await tablesOf(conn, workingSource(), options, { limit, offset })));
          return { instanceId: inst.id, tables };
        });
      })
    )
  );
}

/** The sandbox's own commits: `dolt_log('<source>..<sandbox>')`, two dots (spec 6.6). Newest first. */
export async function log(instances: DoltLiteInstance[], options: LogOptions = {}): Promise<InstanceLog[]> {
  const selected = pickInstances(instances, options.instanceId);
  const limit = options.limit === undefined ? -1 : assertNonNegativeInt(options.limit, "limit");
  return Promise.all(
    selected.map((inst) =>
      wrap(inst, async () => {
        const o = owner(inst);
        const conn = inst.connection();
        return readOnlyJob(conn, async () => {
          const rows = await conn.all("SELECT * FROM dolt_log(?) LIMIT ?", [`${o.sourceBranch}..${o.sandboxBranch}`, limit]);
          return { instanceId: inst.id, commits: rows.map((r) => toJsonValue(r) as LogCommit) };
        });
      })
    )
  );
}
