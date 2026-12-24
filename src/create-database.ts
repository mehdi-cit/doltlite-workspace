import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { doltliteAdapter } from "./adapter/doltlite-adapter.js";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError } from "./errors.js";
import { checkOptionNames } from "./internal/options.js";
import { fileLabel, rejectUnsupportedPath } from "./internal/paths.js";
import { mutexFor } from "./internal/registry.js";

export interface CreateDatabaseOptions {
  /** SQL that creates your tables (several statements allowed, run as one script). It is committed as the first commit. */
  schema?: string;
  /** Message of that first commit. Default: "Initial schema". */
  commitMessage?: string;
  /** Committer recorded on that first commit. Default: DoltLite's (`doltlite`, empty email). */
  committer?: { name: string; email?: string };
}

/** The graph-lock sidecar DoltLite keeps next to a database file while it is in use: `.<file name>-lock`. */
const sidecarOf = (file: string) => path.join(path.dirname(file), `.${path.basename(file)}-lock`);

function removeQuietly(file: string): void {
  try { fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* best effort */ }
}

/**
 * Create a new DoltLite database file, optionally with a first schema, ready to be attached to a Workspace. The library otherwise
 * never creates a database; this explicit call is the one way, and it never overwrites: an existing file is `FILE_EXISTS`.
 * The database is built under a temporary name next to the target and put in place only when it is complete, so a failure
 * (a bad schema) leaves nothing behind and a half-built database is never visible under the real name. The schema runs as
 * the developer's own trusted SQL, without the workspace guard. The new database has the branch `main` with your schema committed
 * (a sandbox starts at the committed tip, so uncommitted tables would not be in it); without a schema it still makes the first commit,
 * so the database is clean from every connection. Returns the canonical path.
 */
export async function createDatabase(filePath: string, options: CreateDatabaseOptions = {}, adapter: IDatabaseDriverAdapter = doltliteAdapter): Promise<string> {
  rejectUnsupportedPath(filePath);
  checkOptionNames(options, ["schema", "commitMessage", "committer"]);
  checkOptionNames(options.committer, ["name", "email"], "committer");
  if (options.schema !== undefined && typeof options.schema !== "string") throw new LibraryError("INVALID_ARGUMENT", "schema must be a string of SQL.");
  const hasSchema = typeof options.schema === "string" && options.schema.trim().length > 0;
  const message = options.commitMessage ?? (hasSchema ? "Initial schema" : "Create database");
  if (typeof message !== "string" || message.trim().length === 0) throw new LibraryError("INVALID_ARGUMENT", "commitMessage must be a non-empty string.");
  if (options.committer !== undefined && (typeof options.committer.name !== "string" || options.committer.name.length === 0)) {
    throw new LibraryError("INVALID_ARGUMENT", "committer.name must be a non-empty string.");
  }

  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new LibraryError("INVALID_ARGUMENT", `The folder of ${fileLabel(target)} does not exist. The library does not create folders.`, undefined, { path: dir });
  }
  const exists = () => fs.existsSync(target);
  const existing = () => new LibraryError("FILE_EXISTS", `${fileLabel(target)} already exists. createDatabase never overwrites a file.`, undefined, { path: target });
  if (exists() && fs.statSync(target).isDirectory()) throw new LibraryError("INVALID_ARGUMENT", `${fileLabel(target)} is a folder, not a database file path.`, undefined, { path: target }); // ISSUE A-5
  if (exists()) throw existing();

  // one creator at a time per path inside this process; the link step below also guards against other processes
  const release = await mutexFor(path.join(fs.realpathSync.native(dir), path.basename(target))).acquire();
  const temp = path.join(dir, `${path.basename(target)}.creating-${randomBytes(4).toString("hex")}`);
  try {
    if (exists()) throw existing();
    const conn = adapter.open(temp);
    try {
      const engine = (conn.prepare("SELECT doltlite_engine() AS engine").get() as { engine?: unknown } | undefined)?.engine;
      if (engine !== "prolly") {
        throw new LibraryError("NOT_A_DOLTLITE_DATABASE", `The driver created a database with engine "${String(engine)}" instead of a DoltLite one.`);
      }
      if (options.committer !== undefined) {
        conn.prepare("SELECT dolt_config('user.name', ?)").get(options.committer.name);
        if (options.committer.email !== undefined) conn.prepare("SELECT dolt_config('user.email', ?)").get(options.committer.email);
      }
      if (hasSchema) conn.exec(options.schema as string);
      // Always commit, even with nothing to commit. Sandboxes start at the committed tip, so the schema must be committed. And a
      // brand-new file that was never committed looks clean from its own branch but dirty (SOURCE_DIRTY) from every other
      // branch's connection, because DoltLite's default documentation row is not in HEAD yet; the commit settles that.
      conn.prepare("SELECT dolt_commit('-A', '--allow-empty', '-m', ?)").get(message);
    } finally {
      conn.close();
    }
    try {
      fs.linkSync(temp, target); // fails if the target appeared meanwhile, unlike a rename, which would overwrite it
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw existing();
      if (exists()) throw existing();
      fs.renameSync(temp, target); // a file system without hard links
    }
    return fs.realpathSync.native(target);
  } finally {
    removeQuietly(temp);
    removeQuietly(sidecarOf(temp));
    release();
  }
}
