import fs from "node:fs";
import path from "node:path";
import { LibraryError } from "../errors.js";

const MEMORY = /(^:memory:$)|(:memory:)|(mode=memory)/i;

/** The shared refusals for a caller-supplied database path: not a string, in-memory or temp, or a `file:` URI. */
export function rejectUnsupportedPath(input: string): void {
  if (typeof input !== "string") throw new LibraryError("INVALID_ARGUMENT", "A database path must be a string.");
  // the driver ends a path at the first NUL, so it would open or create a file with another name
  if (input.includes("\0")) throw new LibraryError("INVALID_ARGUMENT", "A database path must not contain a NUL character.");
  if (input === "" || MEMORY.test(input)) {
    throw new LibraryError("UNSUPPORTED_DATABASE", "In-memory and temporary databases are not supported.");
  }
  if (/^file:/i.test(input)) {
    throw new LibraryError("INVALID_ARGUMENT", "file: URIs are not accepted. Pass a plain file system path.");
  }
}

/**
 * Validate a caller-supplied file path and return its canonical form (spec 4.3, D34).
 * - in-memory and temp databases: UNSUPPORTED_DATABASE
 * - `file:` URIs: INVALID_ARGUMENT
 * - missing file: FILE_NOT_FOUND (the driver would create it silently, probe P14)
 * The canonical path (`realpath`) is the mutex key, so symlinks and relative paths share one mutex.
 */
export function canonicalizePath(input: string): string {
  rejectUnsupportedPath(input);
  const absolute = path.resolve(input);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw new LibraryError("FILE_NOT_FOUND", `The database file ${fileLabel(absolute)} does not exist. The library only creates a database when you call createDatabase.`, undefined, { path: absolute });
  }
  if (!stat.isFile()) throw new LibraryError("INVALID_ARGUMENT", `${fileLabel(absolute)} is not a file.`, undefined, { path: absolute });
  // the driver would silently turn an empty file into a new database (ISSUE A-2): an empty file is never a DoltLite database
  if (stat.size === 0) throw new LibraryError("NOT_A_DOLTLITE_DATABASE", `${fileLabel(absolute)} is empty, so it is not a DoltLite database. Create databases with createDatabase.`, undefined, { path: absolute });
  return fs.realpathSync.native(absolute);
}

/**
 * How a message names a file: its base name in quotes, never the absolute path (ISSUE E-3). Errors carry the full path in
 * `LibraryError.path` instead.
 */
export function fileLabel(filePath: string): string {
  return `"${path.basename(filePath)}"`;
}

/**
 * The string the driver opens for one branch of one file. File path and branch are kept as separate fields
 * everywhere else, because both may contain "@" (trap 19).
 */
export function openTarget(filePath: string, branch: string): string {
  return `${filePath}@${branch}`;
}
