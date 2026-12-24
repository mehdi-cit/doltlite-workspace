// Housekeeping for database files: find sandbox branches left behind (killed processes, forgotten workspaces), delete them,
// and reclaim space. These run on a standalone connection, outside any workspace.
import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError } from "./errors.js";
import { DoltLiteInstance } from "./instance.js";
import { DEFAULT_SANDBOX_PREFIX } from "./internal/naming.js";
import { canonicalizePath, fileLabel, rejectUnsupportedPath } from "./internal/paths.js";
import { checkOptionNames } from "./internal/options.js";
import { forgetSandboxSource, readSandboxSources } from "./internal/sandbox-source.js";
import { mutexFor, openConnectionCount } from "./internal/registry.js";

export interface SandboxListOptions {
  /** The branch sandboxes are compared with. Default: "main". */
  sourceBranch?: string;
  /** Only branches starting with this prefix are sandboxes. Default: "ws-". */
  prefix?: string;
}

export interface SandboxInfo {
  name: string;
  /** The commit the branch points at. */
  hash: string;
  /**
   * Date of the branch's latest commit, as DoltLite reports it. A sandbox that never saved anything shows the date of the
   * source commit it was copied from, so this is not the age of the sandbox.
   */
  latestCommitDate: string;
  latestCommitter: string;
  /** Uncommitted changes on the branch (work in progress of a live or crashed workspace). */
  dirty: boolean;
  /** Commits on the sandbox that the source branch does not have (saved work that was never merged). */
  unmergedCommits: number;
}

export interface DeleteSandboxesOptions extends SandboxListOptions {
  /** Also delete sandboxes with unmerged commits or uncommitted changes. That work is lost. Default: false. */
  force?: boolean;
}

export interface SandboxDeletion { name: string; status: "deleted" | "skipped" | "failed"; detail?: string }

function checkPrefix(prefix: string): void {
  if (typeof prefix !== "string" || prefix.length === 0) throw new LibraryError("INVALID_ARGUMENT", "prefix must be a non-empty string: it is what tells a sandbox from your own branches.");
}

async function withSource<T>(filePath: string, sourceBranch: string | undefined, adapter: IDatabaseDriverAdapter, job: (inst: DoltLiteInstance) => Promise<T>): Promise<T> {
  rejectUnsupportedPath(filePath);
  canonicalizePath(filePath); // FILE_NOT_FOUND before the driver could create a file
  const inst = new DoltLiteInstance(filePath, adapter, sourceBranch === undefined ? {} : { branch: sourceBranch });
  try {
    return await job(inst);
  } finally {
    await inst.close();
  }
}

async function readSandboxes(inst: DoltLiteInstance, sourceBranch: string, prefix: string): Promise<SandboxInfo[]> {
  const rows = (await inst.query(
    "SELECT name, hash, latest_commit_date, latest_committer, dirty FROM dolt_branches WHERE substr(name, 1, ?) = ? ORDER BY name",
    [prefix.length, prefix]
  )) as Record<string, unknown>[];
  const out: SandboxInfo[] = [];
  for (const r of rows) {
    const name = String(r.name);
    const ahead = (await inst.query("SELECT count(*) AS n FROM dolt_log(?)", [`${sourceBranch}..${name}`])) as { n: unknown }[];
    out.push({
      name,
      hash: String(r.hash),
      latestCommitDate: String(r.latest_commit_date),
      latestCommitter: String(r.latest_committer),
      dirty: Number(r.dirty) === 1,
      unmergedCommits: Number(ahead[0]?.n ?? 0)
    });
  }
  return out;
}

/**
 * List the sandbox branches of one database file (branches whose name starts with the prefix), with what would be lost by
 * deleting each. Read-only. A live workspace's sandbox appears here too: the library cannot tell whether another process is
 * still using one, so decide with your own records (the sandbox names your jobs stored) before deleting anything.
 */
export async function listSandboxes(filePath: string, options: SandboxListOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<SandboxInfo[]> {
  checkOptionNames(options, ["sourceBranch", "prefix"]);
  const sourceBranch = options.sourceBranch ?? "main";
  const prefix = options.prefix ?? DEFAULT_SANDBOX_PREFIX;
  checkPrefix(prefix);
  return withSource(filePath, sourceBranch, adapter, (inst) => readSandboxes(inst, sourceBranch, prefix));
}

/** One file's answer of `findSandbox`. */
export interface SandboxLocation {
  /** The key you gave for the file. */
  id: string;
  /** The sandbox in that file, when it exists there. */
  sandbox?: SandboxInfo;
  /** Set when the file could not be read (for example NOT_A_DOLTLITE_DATABASE or FILE_NOT_FOUND); the other files are still answered. */
  error?: { code: string; message: string };
}

/**
 * Find one sandbox (by name) in several database files at once: which files hold it, and with what work. Built for
 * housekeeping and recovery (a leftover sandbox that no record claims, a session to adopt). Read-only. One unreadable file
 * does not stop the others: it is reported in its entry's `error` (code and a path-free message).
 */
export async function findSandbox(name: string, files: Readonly<Record<string, string>>, options: SandboxListOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<SandboxLocation[]> {
  if (typeof name !== "string" || name.length === 0) throw new LibraryError("INVALID_ARGUMENT", "name must be a non-empty sandbox name.");
  if (typeof files !== "object" || files === null) throw new LibraryError("INVALID_ARGUMENT", "files must be an object { id: path }.");
  checkOptionNames(options, ["sourceBranch", "prefix"]);
  const out: SandboxLocation[] = [];
  for (const [id, file] of Object.entries(files)) {
    try {
      const found = (await listSandboxes(file, options, adapter)).find((s) => s.name === name);
      out.push(found === undefined ? { id } : { id, sandbox: found });
    } catch (e) {
      if (!(e instanceof LibraryError)) throw e;
      out.push({ id, error: { code: e.code, message: e.message } });
    }
  }
  return out;
}

/**
 * Delete sandbox branches by name. Only names that start with the prefix are accepted, so with the default prefix ("ws-") your own
 * branches are safe as long as none of them starts with it. A custom prefix widens that: pass one that only sandboxes use (ISSUE A-4).
 * The default branch can never be deleted. Without
 * `force`, a sandbox with unmerged commits or uncommitted changes is skipped, not deleted. Never delete the sandbox of a
 * workspace that is still running: its next write fails. Returns one entry per name; safe to repeat.
 */
export async function deleteSandboxes(filePath: string, names: readonly string[], options: DeleteSandboxesOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<SandboxDeletion[]> {
  checkOptionNames(options, ["sourceBranch", "prefix", "force"]);
  const sourceBranch = options.sourceBranch ?? "main";
  const prefix = options.prefix ?? DEFAULT_SANDBOX_PREFIX;
  checkPrefix(prefix);
  if (!Array.isArray(names)) throw new LibraryError("INVALID_ARGUMENT", "names must be an array of sandbox branch names.");
  for (const n of names) {
    if (typeof n !== "string" || !n.startsWith(prefix) || n === prefix) throw new LibraryError("INVALID_ARGUMENT", `"${String(n)}" is not a sandbox name (it must start with "${prefix}"). Branches that do not start with the prefix are never deleted by this function.`);
  }
  // each delete runs through execute, which takes this process's write lock on the file
  return withSource(filePath, sourceBranch, adapter, async (inst) => {
      const known = new Map((await readSandboxes(inst, sourceBranch, prefix)).map((s) => [s.name, s]));
      const out: SandboxDeletion[] = [];
      for (const name of names) {
        const info = known.get(name);
        if (info === undefined) { out.push({ name, status: "skipped", detail: "no such sandbox" }); continue; }
        if (options.force !== true && (info.dirty || info.unmergedCommits > 0)) {
          out.push({ name, status: "skipped", detail: `has ${info.unmergedCommits} unmerged commit(s)${info.dirty ? " and uncommitted changes" : ""}; pass force: true to delete it anyway` });
          continue;
        }
        try {
          await inst.execute("SELECT dolt_branch('-D', ?)", [name]);
          const conn = inst.connection();
          // the sandbox is gone: a failure to remove its record leaves a harmless leftover and must not fail the call
          await conn.enqueue(() => forgetSandboxSource(conn, name)).catch(() => undefined);
          out.push({ name, status: "deleted" });
        } catch (e) {
          out.push({ name, status: "failed", detail: e instanceof Error ? e.message : String(e) });
        }
      }
      return out;
  });
}

/** A process killed while it attached or ended a sandbox can leave the record of a sandbox that does not exist. */
async function forgetEndedSandboxes(inst: DoltLiteInstance): Promise<void> {
  const release = await mutexFor(inst.filePath).acquire();
  try {
    const conn = inst.connection();
    await conn.enqueue(async () => {
      const branches = new Set((await conn.all("SELECT name FROM dolt_branches")).map((r) => String(r.name)));
      for (const sandbox of (await readSandboxSources(conn)).keys()) if (!branches.has(sandbox)) await forgetSandboxSource(conn, sandbox);
    });
  } finally {
    release();
  }
}

/**
 * Reclaim the space of deleted branches and old data (`dolt_gc`). The file never shrinks otherwise. Run it when no process
 * is writing to the file (a maintenance window, or at startup before any workspace is attached): writers in this process wait
 * for it, but the library cannot see other processes. Returns DoltLite's report.
 */
export async function compactDatabase(filePath: string, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<string> {
  // ISSUE M-3: on Windows dolt_gc fails while another connection has the file open, but on Linux and macOS it runs, under the
  // feet of that connection. Refuse portably while this process has any connection open on the file. Other processes cannot
  // be seen: keep running it only when nothing else has the file open (a maintenance window, or at startup).
  const canonical = canonicalizePath(filePath);
  const open = openConnectionCount(canonical);
  if (open > 0) {
    throw new LibraryError(
      "FILE_IN_USE",
      `${fileLabel(canonical)} has ${open} open connection(s) in this process (an attached workspace, a standalone instance). compactDatabase needs the file to itself: close or destroy them first. Nothing was changed.`,
      undefined,
      { path: canonical }
    );
  }
  // execute takes this process's write lock on the file, so writers in this process wait for the gc
  return withSource(filePath, undefined, adapter, async (inst) => {
    await forgetEndedSandboxes(inst);
    const result = await inst.execute("SELECT dolt_gc() AS report");
    return String((result.rows?.[0] as { report?: unknown } | undefined)?.report ?? "");
  });
}
