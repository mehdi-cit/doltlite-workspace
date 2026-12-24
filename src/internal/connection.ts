import { LibraryError } from "../errors.js";
import type { IDatabaseConnection, IDatabaseDriverAdapter, IStatement } from "../adapter/types.js";
import { breathe } from "./breathe.js";
import { nativeBusySlice, realClock, withBusyRetry, type Clock } from "./busy.js";
import { VERIFIED_DRIVER_VERSION, decideBytecode, decideLexical, evaluateGuardSelfTest, lexStatementStart, parameterCountFrom, type ExplainRow } from "./guard.js";
import { normalizeRow } from "./json.js";
import { openTarget } from "./paths.js";
import { trackConnection } from "./registry.js";
import { JobQueue } from "./queue.js";
import { assertNonNegativeInt } from "./sql.js";

export type Row = Record<string, unknown>;

/** Adapters whose driver already passed the guard self-test in this process. */
const verifiedAdapters = new WeakSet<object>();

export interface ConnOptions {
  adapter: IDatabaseDriverAdapter;
  /** Canonical file path (no branch). */
  filePath: string;
  /** The branch to open. Omit for a bare open, which lands on the database's default branch (standalone use, attach checks). */
  branch?: string | undefined;
  busyTimeoutMs: number;
  committer?: { name: string; email?: string } | undefined;
  /** True for workspace-owned connections: caller SQL is vetted by the execution guard (D26). */
  guarded: boolean;
  readOnly?: boolean;
  clock?: Clock;
}

/** A caller statement that passed the guard. `remainder` is the input after the statement (D34). */
export interface CallerStatement {
  stmt: IStatement;
  sourceSQL: string;
  remainder: string;
  /** How many parameters the statement takes, known when it was vetted (guarded); undefined on an unguarded connection. */
  parameterCount?: number;
}

/**
 * One driver connection with its FIFO job queue, busy-aware helpers and the execution guard for caller SQL.
 * Internal helpers (all, get, run, exec, ...) are for library SQL and are never guarded. They are meant to be
 * called inside a job (`enqueue`). Caller SQL goes through `prepareCaller` only.
 */
export class Conn {
  readonly filePath: string;
  readonly branch: string | undefined;
  readonly guarded: boolean;
  readonly busyTimeoutMs: number;
  readonly queue = new JobQueue();
  private readonly raw: IDatabaseConnection;
  private readonly clock: Clock;
  private readonly cache = new Map<string, IStatement>();
  private readonly adapter: IDatabaseDriverAdapter;
  private readonly baseline = { trusted_schema: 0, writable_schema: 0, foreign_keys: 0 };
  private closed = false;

  private constructor(o: ConnOptions, raw: IDatabaseConnection) {
    this.filePath = o.filePath;
    this.branch = o.branch;
    this.guarded = o.guarded;
    this.busyTimeoutMs = o.busyTimeoutMs;
    this.clock = o.clock ?? realClock;
    this.raw = raw;
    this.adapter = o.adapter;
  }

  /** Open `<file>@<branch>`, set the busy slice and the committer (trap 21), and verify the guard's driver support. */
  static open(o: ConnOptions): Conn {
    assertNonNegativeInt(o.busyTimeoutMs, "busyTimeoutMs");
    // every open checks the file first: a branch open on a file that is not a database of this driver would create a stray
    // "<file>@<branch>" file (ISSUE A-5), and a bare open would surface the raw driver error, or for a stock SQLite file no
    // error at all (ISSUE A-6). The check costs one 16-byte header read for a DoltLite file.
    o.adapter.assertDatabaseFile?.(o.filePath, o.busyTimeoutMs);
    const target = o.branch === undefined ? o.filePath : openTarget(o.filePath, o.branch);
    const raw = o.adapter.open(target, o.readOnly === true ? { readOnly: true } : undefined);
    const conn = new Conn(o, raw);
    try {
      raw.exec(`PRAGMA busy_timeout = ${nativeBusySlice(o.busyTimeoutMs)}`);
      if (o.committer !== undefined && o.readOnly !== true) {
        raw.prepare("SELECT dolt_config('user.name', ?)").get(o.committer.name);
        if (o.committer.email !== undefined) raw.prepare("SELECT dolt_config('user.email', ?)").get(o.committer.email);
      }
      if (o.guarded) {
        conn.verifyGuardSupport();
        conn.baseline.trusted_schema = Number(conn.readPragma("trusted_schema"));
        conn.baseline.writable_schema = Number(conn.readPragma("writable_schema"));
        conn.baseline.foreign_keys = Number(conn.readPragma("foreign_keys"));
      }
    } catch (e) {
      try { raw.close(); } catch { /* keep the original error */ }
      throw e;
    }
    trackConnection(o.filePath, 1); // counted until close() (ISSUE M-3: compactDatabase refuses while a connection is open)
    return conn;
  }

  get isTransaction(): boolean {
    return this.raw.isTransaction;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Queue a job. A job runs to completion, across awaits, before the next one starts (D8). A transaction is one job. */
  enqueue<T>(job: () => T | Promise<T>): Promise<T> {
    return this.queue.run(job);
  }

  private readPragma(name: "trusted_schema" | "writable_schema" | "query_only" | "foreign_keys"): unknown {
    const row = this.raw.prepare(`PRAGMA ${name}`).get() as Row | undefined;
    return row === undefined ? 0 : Object.values(row)[0];
  }

  /**
   * The guard depends on how the installed driver reports statements through EXPLAIN. Rather than pinning a driver version, run the
   * self-test (guard.ts) once per driver: a driver that passes works, one that does not is refused with a message that says what
   * to do. Failures are not cached, so fixing the installation and attaching again works without a restart.
   */
  private verifyGuardSupport(): void {
    if (verifiedAdapters.has(this.adapter)) return;
    const problem = evaluateGuardSelfTest((sql) => this.raw.prepare(`EXPLAIN ${sql}`).all() as ExplainRow[]);
    if (problem === undefined) {
      verifiedAdapters.add(this.adapter);
      return;
    }
    let version = "unknown";
    try { version = String((this.raw.prepare("SELECT dolt_version()").get() as Row | undefined)?.["dolt_version()"] ?? "unknown"); } catch { /* best effort */ }
    throw new LibraryError(
      "UNSUPPORTED_DRIVER",
      `The installed @dolthub/doltlite (DoltLite ${version}) does not behave the way the execution guard needs, so doltlite-workspace refuses to start: ${problem}. ` +
        `The guard was verified with @dolthub/doltlite ${VERIFIED_DRIVER_VERSION}. Install that version, or update doltlite-workspace to a release that supports yours. ` +
        "If you are a maintainer: run `npm run test:probes` against the new driver to see which assumption changed (docs/GUARD_DESIGN.md)."
    );
  }

  // ---- busy handling (D33) -------------------------------------------------------------------------------

  /**
   * Run fn, retrying busy errors asynchronously outside a transaction (D33). Only at safe restart points. Every library statement comes
   * through here, so this is where the event loop gets its turn when much work is queued.
   */
  async withRetry<T>(fn: () => T): Promise<T> {
    await breathe();
    return withBusyRetry(fn, { busyTimeoutMs: this.busyTimeoutMs, clock: this.clock, inTransaction: () => this.raw.isTransaction });
  }

  // ---- internal statements (guard off) --------------------------------------------------------------------

  private internalStatement(sql: string): IStatement {
    let stmt = this.cache.get(sql);
    if (stmt === undefined) {
      stmt = this.raw.prepare(sql);
      stmt.setReadBigInts(true);
      this.cache.set(sql, stmt);
    }
    return stmt;
  }

  /** All rows; integers within the safe range are numbers. Busy errors are retried outside a transaction. */
  all(sql: string, params: unknown[] = []): Promise<Row[]> {
    return this.withRetry(() => (this.internalStatement(sql).all(...params) as Row[]).map((r) => normalizeRow(r)));
  }

  async get(sql: string, params: unknown[] = []): Promise<Row | undefined> {
    return (await this.all(sql, params))[0];
  }

  /** The first column of the first row. */
  async scalar(sql: string, params: unknown[] = []): Promise<unknown> {
    const row = await this.get(sql, params);
    return row === undefined ? undefined : Object.values(row)[0];
  }

  run(sql: string, params: unknown[] = []): Promise<{ changes: number | bigint; lastInsertRowid: number | bigint }> {
    return this.withRetry(() => this.internalStatement(sql).run(...params));
  }

  /** Run SQL without parameters (several statements allowed). Library SQL only. */
  exec(sql: string): Promise<void> {
    return this.withRetry(() => this.raw.exec(sql));
  }

  /** `BEGIN IMMEDIATE` takes DoltLite's write lock now (D24). Busy errors are retried asynchronously (safe restart point). */
  beginImmediate(): Promise<void> {
    return this.withRetry(() => this.raw.exec("BEGIN IMMEDIATE"));
  }

  /** COMMIT with the native busy timeout raised to the full busyTimeoutMs for this one statement (D33). */
  async commit(): Promise<void> {
    this.raw.exec(`PRAGMA busy_timeout = ${assertNonNegativeInt(this.busyTimeoutMs, "busyTimeoutMs")}`);
    try {
      this.raw.exec("COMMIT");
    } finally {
      this.raw.exec(`PRAGMA busy_timeout = ${nativeBusySlice(this.busyTimeoutMs)}`);
    }
  }

  /** ROLLBACK if a transaction is open. Never throws because of a closed transaction. */
  rollback(): void {
    if (this.raw.isTransaction) this.raw.exec("ROLLBACK");
  }

  /** Turn `PRAGMA query_only` on or off (D9). Library-controlled; callers cannot assign it (guard rule 1). */
  setQueryOnly(on: boolean): void {
    this.raw.exec(`PRAGMA query_only = ${on ? 1 : 0}`);
  }

  // ---- caller SQL (guarded) ----------------------------------------------------------------------------------

  /**
   * Prepare ONE caller statement. On a guarded connection it is vetted first (docs/GUARD_DESIGN.md):
   * lexical pragma check before any prepare, then the EXPLAIN bytecode check. Standalone connections have no guard.
   * Caller statements are never cached (trap 8).
   */
  prepareCaller(sql: string, vet = false): CallerStatement {
    const guarded = this.guarded || vet; // `vet`: apply the guard on an unguarded connection too (a mergeBack validate hook)
    if (guarded) {
      const lexical = decideLexical(lexStatementStart(sql));
      if (!lexical.allowed) throw new LibraryError(lexical.code, lexical.message);
    }
    const stmt = this.raw.prepare(sql);
    const sourceSQL = stmt.sourceSQL;
    let parameterCount: number | undefined;
    if (guarded) {
      const rows = this.raw.prepare(`EXPLAIN ${sourceSQL}`).all() as ExplainRow[];
      const decision = decideBytecode(rows, sourceSQL);
      if (!decision.allowed) throw new LibraryError(decision.code, decision.message);
      parameterCount = parameterCountFrom(rows);
    }
    const remainder = sql.startsWith(sourceSQL) ? sql.slice(sourceSQL.length) : sql.slice(sql.indexOf(sourceSQL) + sourceSQL.length);
    return parameterCount === undefined ? { stmt, sourceSQL, remainder } : { stmt, sourceSQL, remainder, parameterCount };
  }

  /** Statement for running caller SQL with native values (big-int mode on, converted by the caller via normalizeRow). */
  rawStatement(sql: string): IStatement {
    return this.raw.prepare(sql);
  }

  /**
   * Backstop after every caller job (GUARD_DESIGN): put back the library's pragmas, so nothing a caller did can persist.
   * `queryOnly` is the value the job type requires. A no-op on unguarded connections except for `query_only`.
   */
  restoreSettings(queryOnly: boolean): void {
    if (this.closed) return; // e.g. the connection was replaced after it left the sandbox branch
    this.raw.exec(`PRAGMA query_only = ${queryOnly ? 1 : 0}`);
    if (!this.guarded) return;
    this.raw.exec(`PRAGMA busy_timeout = ${nativeBusySlice(this.busyTimeoutMs)}`);
    this.raw.exec(`PRAGMA trusted_schema = ${this.baseline.trusted_schema === 1 ? 1 : 0}`);
    this.raw.exec(`PRAGMA writable_schema = ${this.baseline.writable_schema === 1 ? 1 : 0}`);
    // the only pragmas a caller may assign (guard ASSIGNABLE_PRAGMAS): never let them outlive the call (ISSUE G-4)
    this.raw.exec(`PRAGMA foreign_keys = ${this.baseline.foreign_keys === 1 ? 1 : 0}`);
    this.raw.exec("PRAGMA defer_foreign_keys = 0");
    this.dropTempObjects();
  }

  /**
   * Backstop for ISSUE G-2: the guard refuses writes to the TEMP schema, but if a TEMP object ever exists on a guarded connection
   * it is dropped here, so it can never shadow a real table or fire inside a later call.
   */
  private dropTempObjects(): void {
    const objects = this.raw.prepare("SELECT type, name FROM sqlite_temp_master WHERE type IN ('trigger', 'view', 'table')").all() as Row[];
    for (const o of objects) {
      const kind = String(o.type).toUpperCase();
      this.raw.exec(`DROP ${kind} IF EXISTS temp."${String(o.name).replace(/"/g, '""')}"`);
    }
  }

  /** Close the connection. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cache.clear();
    trackConnection(this.filePath, -1);
    this.raw.close();
  }
}
