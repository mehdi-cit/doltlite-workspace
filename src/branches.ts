// Ordinary branches of one database file: list, create, rename, delete. Sandboxes belong to workspaces and are never touched here.
import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError } from "./errors.js";
import type { Conn } from "./internal/connection.js";
import { changeFile, damagedFile, readFile } from "./internal/file-access.js";
import { DEFAULT_SANDBOX_PREFIX, branchNameViolation, validatePrefix } from "./internal/naming.js";
import { forgetSandboxSource, readSandboxSources } from "./internal/sandbox-source.js";
import { checkOptionNames } from "./internal/options.js";
import { isCommitHash } from "./internal/sql.js";

export interface BranchOptions {
  /** Branches starting with this prefix are sandboxes. Default: "ws-". Sandboxes this version created are recognized whatever their prefix. */
  prefix?: string;
}

export interface BranchInfo {
  name: string;
  /** The commit the branch points at (its latest commit). */
  head: string;
  /** Date of that commit, as DoltLite reports it (UTC, "YYYY-MM-DD HH:MM:SS"). */
  latestCommitDate: string;
  /** Uncommitted changes on the branch. */
  dirty: boolean;
  /** The database's default branch (normally "main"): it can be neither renamed nor deleted. */
  isDefault: boolean;
}

export interface CreateBranchOptions extends BranchOptions {
  /** Where the branch starts: the name of an ordinary branch (its latest commit) or a full 40-character commit hash. */
  from: string;
}

export interface DeleteBranchOptions extends BranchOptions {
  /** Also delete a branch with uncommitted changes or with commits that no other ordinary branch has. That work is lost. Default: false. */
  force?: boolean;
}

interface BranchState {
  all: BranchInfo[];
  sources: Map<string, string[]>;
  isSandbox: (name: string) => boolean;
}

export async function readBranchState(conn: Conn, canonical: string, options: BranchOptions): Promise<BranchState> {
  const prefix = validatePrefix(options.prefix ?? DEFAULT_SANDBOX_PREFIX);
  const defaultBranch = String(await conn.scalar("SELECT dolt_default_branch()"));
  const rows = await conn.all("SELECT name, hash, latest_commit_date, dirty FROM dolt_branches ORDER BY name");
  if (rows.length === 0) throw damagedFile(canonical); // a truncated file opens without an error and shows no branches
  const sources = await readSandboxSources(conn);
  const all = rows.map((r) => ({
    name: String(r.name), head: String(r.hash), latestCommitDate: String(r.latest_commit_date), dirty: Number(r.dirty) === 1, isDefault: String(r.name) === defaultBranch
  }));
  return { all, sources, isSandbox: (name) => name.startsWith(prefix) || sources.has(name) };
}

/**
 * A leftover record of a deleted sandbox would make a new branch of that name look like a sandbox. Removing it costs the write
 * lock (DoltLite drops it at the first tag operation), so the lock is taken again and every check runs again. The checks run before it
 * too: a refused call changes nothing.
 */
async function checkThenForgetStaleRecord<T>(conn: Conn, name: string, check: () => Promise<T>): Promise<T> {
  const checked = await check(); // also proves that no branch has this name, so a record of it is a leftover
  if (!(await forgetSandboxSource(conn, name))) return checked;
  conn.rollback();
  await conn.beginImmediate();
  return check();
}

/** DoltLite sets no limit itself; a longer name is a mistake or an attack, not a branch. */
const MAX_BRANCH_NAME_LENGTH = 200;

/** A name for a new branch: valid for DoltLite, not taken (DoltLite ignores case here), and not one that looks like a sandbox. */
function checkNewName(state: BranchState, name: unknown, prefix: string, renaming?: string): asserts name is string {
  if (typeof name !== "string") throw new LibraryError("INVALID_ARGUMENT", "A branch name must be a string.");
  const violation = name.length > MAX_BRANCH_NAME_LENGTH ? `longer than ${MAX_BRANCH_NAME_LENGTH} characters` : name.startsWith("-") ? "leading dash" : branchNameViolation(name);
  if (violation !== undefined) throw new LibraryError("INVALID_BRANCH_NAME", `${JSON.stringify(name.slice(0, 60))} is not a valid branch name: ${violation}.`);
  if (name.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new LibraryError("INVALID_BRANCH_NAME", `The branch name "${name}" starts with the sandbox prefix "${prefix}", so it would look like a sandbox.`);
  }
  const taken = state.all.find((b) => b.name.toLowerCase() === name.toLowerCase());
  if (taken !== undefined && (taken.name !== renaming || taken.name === name)) throw new LibraryError("BRANCH_EXISTS", `The branch "${taken.name}" already exists. Nothing was changed.`);
}

/** DoltLite has a few name rules of its own (ASCII only): report them with the same code. */
async function runBranchChange(conn: Conn, sql: string, params: unknown[], name: string): Promise<void> {
  try {
    await conn.scalar(sql, params);
  } catch (e) {
    if (e instanceof Error && /invalid branch name/i.test(e.message)) throw new LibraryError("INVALID_BRANCH_NAME", `${JSON.stringify(name)} is not a valid branch name for DoltLite. Nothing was changed.`);
    throw e;
  }
}

/** The ordinary branch `name`, for a change to it: it must exist, not be a sandbox, not be the default branch, and have no sandboxes. */
function changeableBranch(state: BranchState, name: unknown, verb: string): BranchInfo {
  if (typeof name !== "string") throw new LibraryError("INVALID_ARGUMENT", "A branch name must be a string.");
  const branch = state.all.find((b) => b.name === name);
  if (branch === undefined) throw new LibraryError("BRANCH_MISSING", `The branch "${name}" does not exist.`);
  if (state.isSandbox(name)) throw new LibraryError("SANDBOX_NOT_ALLOWED", `"${name}" is a sandbox. Sandboxes are ended with destroy, detachInstance or deleteSandboxes, never with branch calls.`);
  if (branch.isDefault || name === "main") throw new LibraryError("BRANCH_PROTECTED", `The branch "${name}" cannot be ${verb}: it is the main branch of this database.`);
  const sandboxes = state.all.filter((b) => state.isSandbox(b.name)).map((b) => b.name);
  const made = sandboxes.filter((s) => state.sources.get(s)?.includes(name) === true);
  if (made.length > 0) throw new LibraryError("BRANCH_IN_USE", `The branch "${name}" cannot be ${verb}: ${made.length} live sandbox(es) were made from it (${made.join(", ")}). End them first.`);
  const unknown = sandboxes.filter((s) => !state.sources.has(s));
  if (unknown.length > 0) {
    throw new LibraryError("BRANCH_IN_USE", `The branch "${name}" cannot be ${verb}: ${unknown.length} sandbox(es) do not record which branch they were made from (${unknown.join(", ")}), and it may be this one. End them, or attach them once with resume: true, which records it.`);
  }
  return branch;
}

/** Resolve a branch name or a full commit hash to a commit hash. Exported for compareRevisions. */
export async function resolveRevision(conn: Conn, state: BranchState, revision: unknown, what: string): Promise<string> {
  if (typeof revision !== "string" || revision.length === 0) throw new LibraryError("INVALID_ARGUMENT", `${what} must be a branch name or a 40-character commit hash.`);
  const branch = state.all.find((b) => b.name === revision);
  if (branch !== undefined) return branch.head;
  const missing = () => new LibraryError("REVISION_MISSING", `${what}: there is no branch or commit ${JSON.stringify(revision)} in this database.`);
  if (!isCommitHash(revision)) throw missing();
  try {
    await conn.scalar("SELECT commit_hash FROM dolt_log(?) LIMIT 1", [revision]);
  } catch (e) {
    if (e instanceof Error && /invalid dolt_log revision/i.test(e.message)) throw missing();
    throw e;
  }
  return revision;
}

/** The ordinary branches of one file, sorted by name. No sandbox is listed. Changes nothing and works while a workspace has the file attached. */
export async function listBranches(filePath: string, options: BranchOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<BranchInfo[]> {
  checkOptionNames(options, ["prefix"]);
  return readFile(filePath, adapter, async (conn, canonical) => {
    const state = await readBranchState(conn, canonical, options);
    return state.all.filter((b) => !state.isSandbox(b.name));
  });
}

/** Create an ordinary branch at the latest commit of another one, or at any commit. Uncommitted changes of `from` are not copied. */
export async function createBranch(filePath: string, name: string, options: CreateBranchOptions, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<BranchInfo> {
  if (options === undefined) throw new LibraryError("INVALID_ARGUMENT", "createBranch needs options with from.");
  checkOptionNames(options, ["from", "prefix"]);
  if (typeof name !== "string") throw new LibraryError("INVALID_ARGUMENT", "A branch name must be a string.");
  return changeFile(filePath, adapter, async (conn, canonical) => {
    const start = await checkThenForgetStaleRecord(conn, name, async () => {
      const state = await readBranchState(conn, canonical, options);
      checkNewName(state, name, options.prefix ?? DEFAULT_SANDBOX_PREFIX);
      if (state.all.some((b) => b.name === options.from) && state.isSandbox(options.from)) throw new LibraryError("SANDBOX_NOT_ALLOWED", `"${options.from}" is a sandbox: a branch cannot start from it. Merge the sandbox back first, or pass one of its commits.`);
      return resolveRevision(conn, state, options.from, "from");
    });
    await runBranchChange(conn, "SELECT dolt_branch(?, ?)", [name, start], name);
    return oneBranch(conn, canonical, options, name);
  });
}

/** Rename an ordinary branch. Its commits, data and uncommitted changes stay. Refused while sandboxes made from it exist. */
export async function renameBranch(filePath: string, name: string, newName: string, options: BranchOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<BranchInfo> {
  checkOptionNames(options, ["prefix"]);
  if (typeof newName !== "string") throw new LibraryError("INVALID_ARGUMENT", "A branch name must be a string.");
  return changeFile(filePath, adapter, async (conn, canonical) => {
    await checkThenForgetStaleRecord(conn, newName, async () => {
      const state = await readBranchState(conn, canonical, options);
      changeableBranch(state, name, "renamed");
      checkNewName(state, newName, options.prefix ?? DEFAULT_SANDBOX_PREFIX, name);
    });
    await runBranchChange(conn, "SELECT dolt_branch('-m', ?, ?)", [name, newName], newName);
    return oneBranch(conn, canonical, options, newName);
  });
}

/**
 * Delete an ordinary branch. Refused (UNMERGED_WORK) when it has uncommitted changes or commits that no other ordinary branch has,
 * unless `force` is true. Always refused while sandboxes made from it exist, and for the default branch.
 */
export async function deleteBranch(filePath: string, name: string, options: DeleteBranchOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<void> {
  checkOptionNames(options, ["force", "prefix"]);
  await changeFile(filePath, adapter, async (conn, canonical) => {
    const state = await readBranchState(conn, canonical, options);
    const branch = changeableBranch(state, name, "deleted");
    if (options.force !== true) {
      const others = state.all.filter((b) => b.name !== name && !state.isSandbox(b.name));
      const only = await commitsOnlyOn(conn, branch, others);
      if (branch.dirty || only > 0) {
        const lost = [only > 0 ? `${only} commit(s) that no other branch has` : "", branch.dirty ? "uncommitted changes" : ""].filter(Boolean).join(" and ");
        throw new LibraryError("UNMERGED_WORK", `The branch "${name}" has ${lost}; deleting it would lose them. Pass force: true to delete it anyway. Nothing was changed.`);
      }
    }
    await conn.scalar("SELECT dolt_branch('-D', ?)", [name]);
  });
}

async function oneBranch(conn: Conn, canonical: string, options: BranchOptions, name: string): Promise<BranchInfo> {
  return (await readBranchState(conn, canonical, options)).all.find((b) => b.name === name) as BranchInfo;
}

/** How many commits of `branch` are in the history of none of `others`. */
async function commitsOnlyOn(conn: Conn, branch: BranchInfo, others: BranchInfo[]): Promise<number> {
  let left: Set<string> | undefined;
  for (const other of others) {
    const missing = (await conn.all("SELECT commit_hash FROM dolt_log(?)", [`${other.head}..${branch.head}`])).map((r) => String(r.commit_hash));
    const previous: Set<string> | undefined = left;
    left = new Set(previous === undefined ? missing : missing.filter((h) => previous.has(h)));
    if (left.size === 0) return 0;
  }
  return left?.size ?? 0; // `others` is never empty: the default branch is always one of them
}
