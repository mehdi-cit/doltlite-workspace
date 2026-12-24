// One short-lived connection on a database file for the calls that need no workspace (branches, comparisons).
import type { IDatabaseDriverAdapter } from "../adapter/types.js";
import { LibraryError, annotateError } from "../errors.js";
import { DEFAULT_BUSY_TIMEOUT_MS } from "../instance.js";
import { Conn } from "./connection.js";
import { canonicalizePath, fileLabel } from "./paths.js";
import { mutexFor } from "./registry.js";

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** The error for a file with a DoltLite header that DoltLite cannot read. */
export function damagedFile(canonical: string): LibraryError {
  return new LibraryError("NOT_A_DOLTLITE_DATABASE", `${fileLabel(canonical)} is damaged: DoltLite cannot read it. Nothing was changed.`, undefined, { path: canonical });
}

function translate(e: unknown, canonical: string): Error {
  if (e instanceof LibraryError) return e;
  const errcode = (e as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode === "number" && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(errcode & 0xff)) return damagedFile(canonical);
  return annotateError(e, fileLabel(canonical).slice(1, -1));
}

/** A read-only connection of the running job that sees the file as it was at `commit`. One per commit; closed when the job ends. */
export type OpenAtCommit = (commit: string) => Conn;

/** Run `job` on a read-only connection. Takes no lock and changes nothing, so it works while a workspace has the file attached. */
export async function readFile<T>(filePath: string, adapter: IDatabaseDriverAdapter, job: (conn: Conn, canonical: string, openAt: OpenAtCommit) => Promise<T>): Promise<T> {
  const canonical = canonicalizePath(filePath);
  const open = (branch?: string) => Conn.open({ adapter, filePath: canonical, busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS, guarded: false, readOnly: true, ...(branch === undefined ? {} : { branch }) });
  try {
    const conn = open();
    const atCommit = new Map<string, Conn>();
    const openAt: OpenAtCommit = (commit) => {
      const known = atCommit.get(commit);
      if (known !== undefined) return known;
      const opened = open(commit);
      atCommit.set(commit, opened);
      return opened;
    };
    try {
      return await conn.enqueue(() => job(conn, canonical, openAt));
    } finally {
      for (const c of [...atCommit.values(), conn]) c.close();
    }
  } catch (e) {
    throw translate(e, canonical);
  }
}

/**
 * Run `job` while holding this process's write mutex and DoltLite's write lock (BEGIN IMMEDIATE) on the file, so nobody can create a
 * sandbox or move a branch between the checks and the change. DoltLite does not undo branch and tag operations with ROLLBACK: a
 * job must do every check first and exactly ONE branch operation last. The rollback only ends the (empty) transaction.
 */
export async function changeFile<T>(filePath: string, adapter: IDatabaseDriverAdapter, job: (conn: Conn, canonical: string) => Promise<T>): Promise<T> {
  const canonical = canonicalizePath(filePath);
  try {
    const release = await mutexFor(canonical).acquire();
    try {
      const conn = Conn.open({ adapter, filePath: canonical, busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS, guarded: false });
      try {
        return await conn.enqueue(async () => {
          await conn.beginImmediate();
          try {
            return await job(conn, canonical);
          } finally {
            conn.rollback();
          }
        });
      } finally {
        conn.close();
      }
    } finally {
      release();
    }
  } catch (e) {
    throw translate(e, canonical);
  }
}
