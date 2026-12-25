// query and execute (spec 6.1, D9, D13, D26, D31, D34)
import { LibraryError, annotateError } from "../errors.js";
import { breathe } from "../internal/breathe.js";
import { Conn } from "../internal/connection.js";
import { checkOptionNames } from "../internal/options.js";
import { integerToResult, normalizeRow } from "../internal/json.js";
import { mutexFor } from "../internal/registry.js";
import { isOnlyTrivia, skipTrivia } from "../internal/sql.js";
import type { DoltLiteInstance } from "../instance.js";
import type { BatchResult, BatchStatement, BatchStatementResult, ExecuteResult } from "../types.js";

const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;

/**
 * Positional parameters only, each a value SQLite stores exactly (ISSUES D-1, D-5, D-6): null, a number other than NaN, a string,
 * a boolean (stored as 0/1), a bigint within 64 bits, or a Uint8Array or other typed array / DataView (a BLOB of its bytes). Anything else would be stored wrongly without an error: a bigint is wrapped,
 * NaN and undefined become NULL, and a lone object is read as a map of named parameters.
 */
export function checkParams(params: unknown): unknown[] {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw new LibraryError("INVALID_ARGUMENT", "params must be an array.");
  params.forEach((value: unknown, i: number) => {
    const where = `params[${i}]`;
    if (value === null || typeof value === "string" || typeof value === "boolean" || ArrayBuffer.isView(value)) return; // booleans: 0/1; typed arrays: raw bytes
    if (typeof value === "number") {
      if (Number.isNaN(value)) throw new LibraryError("INVALID_ARGUMENT", `${where} is NaN, which SQLite would store as NULL. Pass null if you mean NULL.`);
      return;
    }
    if (typeof value === "bigint") {
      if (value < MIN_INT64 || value > MAX_INT64) {
        throw new LibraryError("INVALID_ARGUMENT", `${where} (${value.toString()}n) is outside the 64-bit integer range SQLite stores, so it would be wrapped. Store it as TEXT.`);
      }
      return;
    }
    if (value === undefined) throw new LibraryError("INVALID_ARGUMENT", `${where} is undefined. Pass null if you mean NULL.`);
    const kind = typeof value === "object" ? String((Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null)?.constructor?.name ?? "object") : typeof value;
    throw new LibraryError("INVALID_ARGUMENT", `${where} is a ${kind}. Parameters must be null, a number, a string, a boolean, a bigint or a Uint8Array (convert dates and objects first, for example with toISOString() or JSON.stringify).`);
  });
  return params;
}

/** The statement takes exactly as many parameters as were given (ISSUE D-4: too few would bind NULL silently). */
export function checkParameterCount(parameterCount: number | undefined, given: number, id?: string): void {
  if (parameterCount === undefined || parameterCount === given) return;
  throw new LibraryError("INVALID_ARGUMENT", `The statement takes ${parameterCount} parameter(s) but ${given} were given.`, id);
}

/** The statement text starting at its first significant character (leading whitespace, `;` and comments dropped). */
function startOf(sql: string): string {
  if (typeof sql !== "string") throw new LibraryError("INVALID_ARGUMENT", "sql must be a string.");
  const rest = sql.slice(skipTrivia(sql));
  if (rest.length === 0) throw new LibraryError("INVALID_ARGUMENT", "sql contains no statement.");
  return rest;
}

/** Single-instance calls rethrow the native error with `instanceId` and `retryable` attached (spec 7). */
function rethrow(e: unknown, id: string): never {
  if (e instanceof LibraryError) {
    e.instanceId ??= id;
    throw e;
  }
  throw annotateError(e, id);
}

/**
 * After every execute: the connection must still be on the sandbox branch. If not (the guard should make that
 * impossible), reconnect to the sandbox and throw (D26).
 */
async function assertOnSandbox(inst: DoltLiteInstance, conn: Conn): Promise<void> {
  const owner = inst.state.owner;
  if (owner === undefined) return;
  const active = await conn.scalar("SELECT active_branch()");
  if (active === owner.sandboxBranch) return;
  conn.close();
  owner.conn = Conn.open({
    adapter: inst.state.adapter, filePath: inst.filePath, branch: owner.sandboxBranch, busyTimeoutMs: inst.state.busyTimeoutMs,
    committer: inst.state.committer, guarded: true, ...(inst.state.clock ? { clock: inst.state.clock } : {})
  });
  throw new LibraryError("NOT_ALLOWED_IN_WORKSPACE", `The connection of "${inst.id}" left its sandbox branch (it was on "${String(active)}"). It was put back on "${owner.sandboxBranch}".`, inst.id);
}

/** Read-only, exactly one statement, `PRAGMA query_only=1` for the call and off again in `finally` (D9, trap 7). */
export async function runQuery(inst: DoltLiteInstance, sql: string, params?: unknown[]): Promise<unknown[]> {
  try {
    const bound = checkParams(params);
    const text = startOf(sql);
    const conn = inst.connection();
    return await conn.enqueue(async () => {
      try {
        conn.setQueryOnly(true);
        const { stmt, remainder, parameterCount } = conn.prepareCaller(text);
        if (!isOnlyTrivia(remainder)) {
          throw new LibraryError("INVALID_ARGUMENT", "query accepts exactly one statement. Use execute for several statements.", inst.id);
        }
        checkParameterCount(parameterCount, bound.length, inst.id);
        stmt.setReadBigInts(true);
        const rows = await conn.withRetry(() => stmt.all(...bound));
        return rows.map((r) => normalizeRow(r));
      } finally {
        conn.restoreSettings(false);
      }
    });
  } catch (e) {
    return rethrow(e, inst.id);
  }
}

/**
 * One call is one atomic unit (D13). A single statement runs with its parameters. Several statements run without
 * parameters inside one BEGIN IMMEDIATE / COMMIT; each is vetted by the guard just before it runs, and a failure rolls
 * back the whole string. Takes the file mutex first, then the connection queue.
 */
export async function runExecute(inst: DoltLiteInstance, sql: string, params?: unknown[]): Promise<ExecuteResult> {
  let release: (() => void) | undefined;
  try {
    const bound = checkParams(params);
    const text = startOf(sql);
    const conn = inst.connection();
    release = await mutexFor(inst.filePath).acquire();
    return await conn.enqueue(async () => {
      try {
        return await executeJob(inst, conn, text, bound);
      } finally {
        conn.restoreSettings(false);
      }
    });
  } catch (e) {
    return rethrow(e, inst.id);
  } finally {
    release?.();
  }
}

/**
 * Several statements, each with its own parameters, as ONE atomic unit: one BEGIN IMMEDIATE / COMMIT, each statement vetted by
 * the guard just before it runs, and any failure rolls back all of them. Each entry must hold exactly one statement. An empty
 * list does nothing. Takes the file mutex first, then the connection queue (like runExecute).
 */
export async function runExecuteBatch(inst: DoltLiteInstance, statements: readonly BatchStatement[]): Promise<BatchResult> {
  let release: (() => void) | undefined;
  try {
    if (!Array.isArray(statements)) throw new LibraryError("INVALID_ARGUMENT", "executeBatch takes an array of { sql, params? }.");
    const jobs = statements.map((s, i) => {
      if (typeof s !== "object" || s === null) throw new LibraryError("INVALID_ARGUMENT", `statements[${i}] must be an object { sql, params? }.`);
      checkOptionNames(s, ["sql", "params"], `statements[${i}]`);
      try {
        return { text: startOf(s.sql), params: checkParams(s.params) };
      } catch (e) {
        if (e instanceof LibraryError) e.message = `statements[${i}]: ${e.message}`;
        throw e;
      }
    });
    const conn = inst.connection();
    if (jobs.length === 0) return { changes: 0, lastInsertRowid: 0, results: [] };
    release = await mutexFor(inst.filePath).acquire();
    return await conn.enqueue(async () => {
      try {
        await conn.beginImmediate();
        let result: BatchResult;
        try {
          // total_changes(), not the statement's own count, so that triggers and cascades count and the entries add up
          const counters = async () => (await conn.get("SELECT total_changes() AS changes, last_insert_rowid() AS id")) as { changes: number; id: number | bigint };
          const start = await counters();
          let seen = start;
          const results: BatchStatementResult[] = [];
          for (const [i, job] of jobs.entries()) {
            await breathe();
            const prepared = conn.prepareCaller(job.text);
            if (!isOnlyTrivia(prepared.remainder)) {
              throw new LibraryError("INVALID_ARGUMENT", `statements[${i}] holds more than one statement; give each statement its own entry.`, inst.id);
            }
            checkParameterCount(prepared.parameterCount, job.params.length, inst.id);
            let rows: unknown[] | undefined;
            if (prepared.stmt.columns().length > 0) {
              prepared.stmt.setReadBigInts(true);
              rows = prepared.stmt.all(...job.params).map((r) => normalizeRow(r));
            } else {
              prepared.stmt.run(...job.params);
            }
            const now = await counters();
            results.push({ changes: Number(now.changes) - Number(seen.changes), lastInsertRowid: integerToResult(now.id), ...(rows === undefined ? {} : { rows }) });
            seen = now;
          }
          await assertNoNonlocalRules(inst, conn); // inside the transaction: a rule is rolled back with everything else
          await conn.commit();
          result = { changes: Number(seen.changes) - Number(start.changes), lastInsertRowid: integerToResult(seen.id), results };
        } catch (e) {
          conn.rollback();
          throw e;
        }
        await assertOnSandbox(inst, conn);
        return result;
      } finally {
        conn.restoreSettings(false);
      }
    });
  } catch (e) {
    return rethrow(e, inst.id);
  } finally {
    release?.();
  }
}

async function executeJob(inst: DoltLiteInstance, conn: Conn, text: string, params: unknown[]): Promise<ExecuteResult> {
  const first = conn.prepareCaller(text);
  let result: ExecuteResult;
  if (isOnlyTrivia(first.remainder)) {
    checkParameterCount(first.parameterCount, params.length, inst.id);
    result = await executeSingle(conn, first.stmt, params);
    await assertNoNonlocalRules(inst, conn); // backstop: after the fact, the statement already committed
  } else {
    result = await executeMany(inst, conn, first, params);
  }
  await assertOnSandbox(inst, conn);
  return result;
}

/** Backstop (docs/GUARD_DESIGN.md): a workspace never has dolt_nonlocal_tables rules. */
async function assertNoNonlocalRules(inst: DoltLiteInstance, conn: Conn): Promise<void> {
  if (inst.state.owner === undefined) return;
  const rules = await conn.scalar("SELECT count(*) FROM dolt_nonlocal_tables");
  if (Number(rules) > 0) throw new LibraryError("NOT_ALLOWED_IN_WORKSPACE", "dolt_nonlocal_tables has rules, which are not allowed in a workspace.", inst.id);
}

async function executeSingle(conn: Conn, stmt: ReturnType<Conn["prepareCaller"]>["stmt"], params: unknown[]): Promise<ExecuteResult> {
  if (stmt.columns().length > 0) {
    stmt.setReadBigInts(true);
    const before = Number(await conn.scalar("SELECT total_changes()"));
    const rows = (await conn.withRetry(() => stmt.all(...params))).map((r) => normalizeRow(r));
    const after = Number(await conn.scalar("SELECT total_changes()"));
    const lastId = await conn.scalar("SELECT last_insert_rowid()");
    return { changes: after - before, lastInsertRowid: integerToResult(lastId as number | bigint), rows };
  }
  const r = await conn.withRetry(() => stmt.run(...params));
  let id: number | bigint = r.lastInsertRowid;
  // the driver rounds an id beyond 2^53 here (also with setReadBigInts): read the exact one
  if (!Number.isSafeInteger(Number(id))) id = (await conn.scalar("SELECT last_insert_rowid()")) as number | bigint;
  return { changes: Number(r.changes), lastInsertRowid: integerToResult(id) };
}

async function executeMany(inst: DoltLiteInstance, conn: Conn, first: ReturnType<Conn["prepareCaller"]>, params: unknown[]): Promise<ExecuteResult> {
  if (params.length > 0) throw new LibraryError("INVALID_ARGUMENT", "Parameters are only allowed for a single statement.", inst.id);
  await conn.beginImmediate();
  try {
    const before = Number(await conn.scalar("SELECT total_changes()"));
    let current = first;
    for (;;) {
      await breathe();
      current.stmt.run();
      const rest = current.remainder;
      if (isOnlyTrivia(rest)) break;
      current = conn.prepareCaller(rest.slice(skipTrivia(rest)));
    }
    const after = Number(await conn.scalar("SELECT total_changes()"));
    const lastId = await conn.scalar("SELECT last_insert_rowid()");
    await assertNoNonlocalRules(inst, conn); // inside the transaction: a rule is rolled back with everything else
    await conn.commit();
    return { changes: after - before, lastInsertRowid: integerToResult(lastId as number | bigint) };
  } catch (e) {
    conn.rollback();
    throw e;
  }
}
