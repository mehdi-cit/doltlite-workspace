// diff and log (spec 6.6, D15, D31, D32). Ranges are bound parameters; table names go through quoteIdent.
import { LibraryError, annotateError } from "../errors.js";
import { Conn, type Row } from "../internal/connection.js";
import { toJsonValue } from "../internal/json.js";
import { checkOptionNames, checkTableList } from "../internal/options.js";
import type { OpenAtCommit } from "../internal/file-access.js";
import { type ChangedTable, differingRows } from "../internal/row-diff.js";
import { assertNonNegativeInt, hasNoRowDiff, quoteIdent } from "../internal/sql.js";
import type { DoltLiteInstance } from "../instance.js";
import type { DiffOptions, InstanceDiff, InstanceLog, LogCommit, LogOptions } from "../types.js";
import { readOnlyJob } from "./readonly.js";

type TableEntry = InstanceDiff["tables"][number];

const CHANGES: Record<string, ChangedTable["change"]> = { added: "added", dropped: "removed", modified: "modified", renamed: "renamed" };

function pickInstances(all: DoltLiteInstance[], instanceId: string | undefined): DoltLiteInstance[] {
  if (instanceId === undefined) return all;
  const found = all.find((i) => i.id === instanceId);
  if (found === undefined) throw new LibraryError("INVALID_ARGUMENT", `No instance with the id "${String(instanceId)}" is attached.`, typeof instanceId === "string" ? instanceId : undefined);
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
  uncommitted: boolean;
  /** The commit the changes start from. */
  baseOf: (conn: Conn) => Promise<unknown>;
  /** The commit the changes end at; undefined for the working state. */
  endOf?: (conn: Conn) => Promise<unknown>;
}

/** `<source>...<sandbox>`: from the merge base to the sandbox. Source changes made after branching do not appear. */
function committedSource(source: string, sandbox: string): DiffSource {
  const range = `${source}...${sandbox}`;
  return {
    args: [range],
    uncommitted: false,
    baseOf: (conn) => conn.scalar("SELECT dolt_merge_base(?, ?)", [source, sandbox]),
    endOf: (conn) => conn.scalar("SELECT dolt_hashof(?)", [sandbox])
  };
}

/** Uncommitted changes of the sandbox: HEAD to WORKING. */
function workingSource(): DiffSource {
  return {
    args: ["HEAD", "WORKING"],
    uncommitted: true,
    baseOf: (conn) => conn.scalar("SELECT dolt_hashof('HEAD')")
  };
}

const placeholders = (n: number) => Array(n).fill("?").join(", ");

/**
 * dolt_diff_<table> shows only the columns the table has now, so a dropped column's values would vanish from the diff. Read them from the
 * commit the changes start from, by primary key. Not possible for a table without one, or whose key column was renamed.
 */
async function addDroppedColumns(conn: Conn, rows: Record<string, unknown>[], table: string, oldName: string, before: Conn): Promise<void> {
  const changed = rows.filter((r) => r.diff_type !== "added");
  if (changed.length === 0) return;
  const columnsOf = async (c: Conn, name: string) => (await c.all("SELECT name, pk FROM pragma_table_info(?) ORDER BY pk", [name])).map((r) => ({ name: String(r.name), pk: Number(r.pk) }));
  const now = await columnsOf(conn, table);
  const old = (await columnsOf(before, oldName)).map((c) => c.name);
  const has = (names: string[], name: string) => names.some((n) => n.toLowerCase() === name.toLowerCase());
  const dropped = old.filter((c) => !has(now.map((n) => n.name), c));
  const key = now.filter((n) => n.pk > 0).map((n) => n.name);
  if (dropped.length === 0 || key.length === 0 || !key.every((k) => has(old, k))) return;
  for (const row of changed) {
    const values = await before.get(`SELECT ${dropped.map(quoteIdent).join(", ")} FROM ${quoteIdent(oldName)} WHERE ${key.map((k) => `${quoteIdent(k)} = ?`).join(" AND ")}`, key.map((k) => row[`from_${k}`]));
    if (values === undefined) continue;
    for (const c of dropped) {
      row[`from_${c}`] = values[c];
      row[`to_${c}`] = null;
    }
  }
}

/** Rows (or patch statements) per table that diff returns when no `limit` is given. Page with `offset`. */
export const DEFAULT_DIFF_LIMIT = 100;

/** Run `job` with read-only connections that see the instance's file as it was at a commit. */
async function atCommits<T>(inst: DoltLiteInstance, job: (openAt: OpenAtCommit) => Promise<T>): Promise<T> {
  const open = new Map<string, Conn>();
  try {
    return await job((commit) => {
      let conn = open.get(commit);
      if (conn === undefined) {
        conn = Conn.open({ adapter: inst.state.adapter, filePath: inst.filePath, branch: commit, busyTimeoutMs: inst.state.busyTimeoutMs, guarded: false, readOnly: true });
        open.set(commit, conn);
      }
      return conn;
    });
  } finally {
    for (const conn of open.values()) conn.close();
  }
}

/** The uncommitted changes of one table. A dropped table's rows are the ones it had at HEAD: the driver may no longer know its columns. */
async function workingRows(conn: Conn, before: Conn, head: string, table: string, oldName: string, dropped: boolean, paging: { limit: number; offset: number }): Promise<Row[]> {
  if (!dropped) {
    const rows = await conn.all(`SELECT * FROM ${quoteIdent("dolt_diff_" + table)} WHERE to_commit = ? LIMIT ? OFFSET ?`, ["WORKING", paging.limit, paging.offset]);
    await addDroppedColumns(conn, rows, table, oldName, before);
    return rows;
  }
  const date = await before.scalar("SELECT date FROM dolt_log WHERE commit_hash = ?", [head]);
  const rows = await before.all(`SELECT * FROM ${quoteIdent(table)} LIMIT ? OFFSET ?`, [paging.limit, paging.offset]);
  return rows.map((r) => ({
    ...Object.fromEntries(Object.keys(r).map((c) => [`to_${c}`, null])), to_commit: "WORKING", to_commit_date: null,
    ...Object.fromEntries(Object.entries(r).map(([c, v]) => [`from_${c}`, v])), from_commit: head, from_commit_date: date, diff_type: "removed"
  }));
}

async function tablesOf(inst: DoltLiteInstance, conn: Conn, src: DiffSource, options: DiffOptions, paging: { limit: number; offset: number }): Promise<TableEntry[]> {
  const summary = await conn.all(`SELECT from_table_name, to_table_name, diff_type, schema_change FROM dolt_diff_summary(${placeholders(src.args.length)}) ORDER BY 1, 2`, src.args);
  const stats = await conn.all(`SELECT * FROM dolt_diff_stat(${placeholders(src.args.length)}) ORDER BY table_name`, src.args);
  const inSummary = new Set(summary.map((r) => String(r.to_table_name || r.from_table_name)));
  const wanted = options.tables === undefined ? undefined : new Set(options.tables);
  const entries: TableEntry[] = [];
  const oldNames = new Map<string, string>(); // tables that existed before -> their name then

  for (const r of summary) {
    const name = String(r.to_table_name || r.from_table_name);
    if (wanted && !wanted.has(name)) continue;
    const stat = stats.find((s) => String(s.table_name) === name);
    const entry: TableEntry = { name, diffType: String(r.diff_type) };
    if (stat !== undefined) entry.stat = statOf(stat);
    if (src.uncommitted) entry.uncommitted = true;
    if (r.from_table_name) oldNames.set(name, String(r.from_table_name));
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

  return atCommits(inst, async (openAt) => {
    for (const entry of entries) {
      if (entry.primaryKeyChanged === true) continue;
      if (options.format === "patch") {
        const patchArgs = [...src.args, entry.name];
        const rows = await conn.all(`SELECT statement FROM dolt_patch(${placeholders(patchArgs.length)}) ORDER BY statement_order LIMIT ? OFFSET ?`, [...patchArgs, paging.limit, paging.offset]);
        entry.patch = rows.map((r) => String(r.statement));
      } else if (options.includeRows === true) {
        const oldName = oldNames.get(entry.name) ?? entry.name;
        if (hasNoRowDiff(entry.name) || hasNoRowDiff(oldName)) {
          entry.rowsUnavailable = true;
          continue;
        }
        const base = String(await src.baseOf(conn));
        if (src.endOf !== undefined) {
          const change = CHANGES[entry.diffType];
          if (change === undefined) throw new Error(`Unexpected diff_type "${entry.diffType}" for table "${entry.name}".`);
          entry.rows = await differingRows(openAt, { name: entry.name, previousName: oldName, change }, base, String(await src.endOf(conn)), paging.limit, paging.offset);
        } else {
          entry.rows = (await workingRows(conn, openAt(base), base, entry.name, oldName, entry.diffType === "dropped", paging)).map((r) => toJsonValue(r));
        }
      }
    }
    return entries;
  });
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
  checkOptionNames(options, ["instanceId", "tables", "includeRows", "includeUncommitted", "limit", "offset", "format"]);
  checkTableList(options.tables);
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
          const tables = await tablesOf(inst, conn, committedSource(o.sourceBranch, o.sandboxBranch), options, { limit, offset });
          if (options.includeUncommitted === true) tables.push(...(await tablesOf(inst, conn, workingSource(), options, { limit, offset })));
          return { instanceId: inst.id, tables };
        });
      })
    )
  );
}

/** The sandbox's own commits: `dolt_log('<source>..<sandbox>')`, two dots (spec 6.6). Newest first. */
export async function log(instances: DoltLiteInstance[], options: LogOptions = {}): Promise<InstanceLog[]> {
  checkOptionNames(options, ["instanceId", "limit"]);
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
