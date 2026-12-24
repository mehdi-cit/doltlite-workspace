// Find the DoltLite database files of a folder. Reads only: a file is recognized by its first bytes and then opened read-only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { doltliteAdapter, readHeader } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError, isRetryable } from "./errors.js";
import { readBranchState } from "./branches.js";
import { readFile } from "./internal/file-access.js";
import { fileLabel } from "./internal/paths.js";

export interface DatabaseFile {
  /** The file's name in the folder. */
  name: string;
  /** Its full path, ready for attachInstance and every other call. */
  path: string;
}

export interface DatabaseFileProblem extends DatabaseFile {
  /** NOT_A_DOLTLITE_DATABASE: a damaged DoltLite database. FILE_UNREADABLE: the file could not be read or opened, so its state stays unknown. */
  code: "NOT_A_DOLTLITE_DATABASE" | "FILE_UNREADABLE";
  message: string;
}

export interface DatabaseListing {
  databases: DatabaseFile[];
  /** Files that look like a database but are damaged, and files that could not be read. They never hide the others. */
  problems: DatabaseFileProblem[];
}

/** createDatabase builds under this name first: such a file is not finished, or was left by a killed process. */
const HALF_BUILT = /\.creating-[0-9a-f]{8}$/;

/** compactDatabase (dolt_gc) writes the new file under this name next to the database, and a killed process can leave it behind. */
const COMPACTING = "-gc-tmp";

/**
 * Check a database without leaving a trace in its folder. On Linux and macOS DoltLite creates the lock file ".<name>-lock" even for a
 * read-only connection, and deleting it afterwards could take it from another process that has just started to use it. So a
 * database without a lock file is opened through a second name in a temporary folder: a hard link, or a copy where links do not work.
 */
async function checkDatabase(file: string, hasLockFile: boolean, adapter: IDatabaseDriverAdapter): Promise<void> {
  const check = (target: string) => readFile(target, adapter, (conn, canonical) => readBranchState(conn, canonical, {}));
  if (hasLockFile || process.platform === "win32") {
    await check(file);
    return;
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "doltlite-workspace-"));
  try {
    const other = path.join(temp, "database");
    const real = fs.realpathSync.native(file); // a link in the folder: link to the file itself
    try {
      fs.linkSync(real, other);
    } catch {
      fs.copyFileSync(real, other, fs.constants.COPYFILE_FICLONE); // another file system, or links are not permitted
    }
    await check(other);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

export async function listDatabases(folderPath: string, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<DatabaseListing> {
  if (typeof folderPath !== "string" || folderPath.length === 0) throw new LibraryError("INVALID_ARGUMENT", "A folder path must be a non-empty string.");
  const absolute = path.resolve(folderPath);
  let folder: string;
  let names: string[];
  try {
    folder = fs.realpathSync.native(absolute);
    names = fs.readdirSync(folder).sort();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new LibraryError("FOLDER_NOT_FOUND", `The folder ${fileLabel(absolute)} does not exist.`, undefined, { path: absolute });
    if (code === "ENOTDIR") throw new LibraryError("INVALID_ARGUMENT", `${fileLabel(absolute)} is not a folder.`, undefined, { path: absolute });
    throw new LibraryError("FILE_UNREADABLE", `The folder ${fileLabel(absolute)} cannot be read (${code ?? "unknown error"}).`, undefined, { path: absolute });
  }
  const present = new Set(names);
  const out: DatabaseListing = { databases: [], problems: [] };
  for (const name of names) {
    if (HALF_BUILT.test(name)) continue;
    if (name.endsWith(COMPACTING) && present.has(name.slice(0, -COMPACTING.length))) continue;
    if (name.startsWith(".") && name.endsWith("-lock") && present.has(name.slice(1, -"-lock".length))) continue; // a database's lock sidecar
    const file: DatabaseFile = { name, path: path.join(folder, name) };
    const unreadable = (code: string | undefined) => out.problems.push({ ...file, code: "FILE_UNREADABLE", message: `${fileLabel(name)} cannot be read (${code ?? "unknown error"}).` });
    try {
      if (!fs.statSync(file.path).isFile()) continue;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") unreadable(code); // ENOENT: deleted meanwhile, or a link to nothing
      continue;
    }
    const header = readHeader(file.path);
    if (header === undefined) continue; // deleted meanwhile
    if (header === "" && fs.statSync(file.path, { throwIfNoEntry: false })?.size !== 0) { unreadable(undefined); continue; }
    if (!header.startsWith("CTLD")) continue;
    try {
      await checkDatabase(file.path, present.has(`.${name}-lock`), adapter);
      out.databases.push(file);
    } catch (e) {
      if (isRetryable(e)) out.databases.push(file); // busy: it is a database, in use right now
      else if (e instanceof LibraryError && e.code === "NOT_A_DOLTLITE_DATABASE") out.problems.push({ ...file, code: e.code, message: `${fileLabel(name)} is damaged: DoltLite cannot read it.` });
      else unreadable(`DoltLite error ${String((e as { errcode?: unknown } | null)?.errcode ?? "unknown")}`); // its own message may hold the path
    }
  }
  return out;
}
