import fs from "node:fs";
import { createRequire } from "node:module";
import { LibraryError } from "../errors.js";
import { nativeBusySlice } from "../internal/busy.js";
import { fileLabel } from "../internal/paths.js";
import type { IDatabaseConnection, IDatabaseDriverAdapter, IStatement } from "./types.js";

interface RawStatement {
  all(...p: unknown[]): unknown[];
  get(...p: unknown[]): unknown;
  run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  readonly sourceSQL: string;
  columns(): { name: string | null }[];
  setReadBigInts(enabled: boolean): void;
}
interface RawDatabase {
  prepare(sql: string): RawStatement;
  exec(sql: string): void;
  close(): void;
  readonly inTransaction: boolean;
}
interface DriverModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => RawDatabase;
}

let driver: DriverModule | undefined;

/** Load the peer dependency on first use (no top-level await, and no import cost for users who only import types). */
function loadDriver(): DriverModule {
  if (driver === undefined) {
    // LATER(L21): Bun is not supported (the native driver can crash it); support would start here. See resto-studio/LATER.md.
    const require = createRequire(import.meta.url);
    driver = require("@dolthub/doltlite") as DriverModule;
  }
  return driver;
}

class Statement implements IStatement {
  constructor(private readonly raw: RawStatement) {}
  all(...params: unknown[]): unknown[] { return this.raw.all(...params); }
  get(...params: unknown[]): unknown { return this.raw.get(...params); }
  run(...params: unknown[]) { return this.raw.run(...params); }
  get sourceSQL(): string { return this.raw.sourceSQL; }
  columns(): { name: string }[] { return this.raw.columns().map((c) => ({ name: c.name ?? "" })); }
  setReadBigInts(enabled: boolean): void { this.raw.setReadBigInts(enabled); }
}

class Connection implements IDatabaseConnection {
  constructor(private readonly raw: RawDatabase) {}
  prepare(sql: string): IStatement { return new Statement(this.raw.prepare(sql)); }
  exec(sql: string): void { this.raw.exec(sql); }
  close(): void { this.raw.close(); }
  get isTransaction(): boolean { return this.raw.inTransaction; }
}

/** The first 16 bytes of a file as latin1 text; undefined when the file does not exist; "" when it cannot be read. */
export function readHeader(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    return buf.subarray(0, n).toString("latin1");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return "";
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* a read-only handle: nothing to lose */ }
    }
  }
}

const isNotADatabase = (e: unknown): boolean => e instanceof Error && /not a database|no such function: doltlite_engine/i.test(e.message);

/**
 * ISSUE A-5: opening "<file>@<branch>" on a file that is not a DoltLite database (a text file, a stock SQLite file) does not fail.
 * The driver reads the whole string as a file name and silently creates a NEW empty database literally named "<file>@<branch>"
 * (plus its lock sidecar) next to the file. So the library calls this before every branch open. Fast path: the header (DoltLite
 * 0.51.x files start with "CTLD", stock SQLite files with "SQLite format 3"). Any other header is decided by the driver itself on
 * a read-only bare open (which never creates a file for an existing path). Only "not a database" and "no DoltLite engine" become
 * NOT_A_DOLTLITE_DATABASE; anything else (a busy file, for example) is rethrown unchanged. A missing file is left to the callers,
 * which refuse it as FILE_NOT_FOUND before any open.
 */
function assertDatabaseFile(filePath: string, busyTimeoutMs: number): void {
  const notDoltLite = (detail: string): LibraryError =>
    new LibraryError("NOT_A_DOLTLITE_DATABASE", `${fileLabel(filePath)} is not a DoltLite database (${detail}). Nothing was created or changed.`, undefined, { path: filePath });
  const header = readHeader(filePath);
  if (header === undefined || header.startsWith("CTLD")) return;
  if (header.startsWith("SQLite format 3")) throw notDoltLite("it is a stock SQLite file, which has no version control");
  let raw: RawDatabase;
  try {
    raw = new (loadDriver().DatabaseSync)(filePath, { readOnly: true });
  } catch (e) {
    if (isNotADatabase(e)) throw notDoltLite((e as Error).message);
    throw e;
  }
  try {
    raw.exec(`PRAGMA busy_timeout = ${nativeBusySlice(busyTimeoutMs)}`);
    const row = raw.prepare("SELECT doltlite_engine() AS engine").get() as { engine?: unknown } | undefined;
    if (row?.engine !== "prolly") throw notDoltLite(`engine "${String(row?.engine)}"`);
  } catch (e) {
    if (e instanceof LibraryError) throw e;
    if (isNotADatabase(e)) throw notDoltLite((e as Error).message);
    throw e;
  } finally {
    try { raw.close(); } catch { /* the check's result matters, not the close */ }
  }
}

/** Default adapter: wraps @dolthub/doltlite and hides its API differences (docs/DRIVER_API.md). */
export const doltliteAdapter: IDatabaseDriverAdapter = {
  open(target: string, options?: { readOnly?: boolean }): IDatabaseConnection {
    const { DatabaseSync } = loadDriver();
    const raw = options?.readOnly === true ? new DatabaseSync(target, { readOnly: true }) : new DatabaseSync(target);
    return new Connection(raw);
  },
  assertDatabaseFile
};
