// Execution guard decisions (spec 3.5, D26, D39), implemented without an authorizer: docs/GUARD_DESIGN.md.
// Pure functions only: no SQL is run here (trap 10).
import type { LibraryErrorCode } from "../errors.js";
import { skipTrivia } from "./sql.js";

/** D39: the dolt_* functions callers may use through query/execute on a workspace. Everything else dolt_* is refused. */
export const WORKSPACE_ALLOWED_DOLT_FUNCTIONS: readonly string[] = Object.freeze([
  "dolt_hashof",
  "dolt_hashof_table",
  "dolt_hashof_index",
  "dolt_hashof_db",
  "dolt_hashof_catalog",
  "dolt_merge_base",
  "dolt_version"
]);

const ALLOWED = new Set(WORKSPACE_ALLOWED_DOLT_FUNCTIONS);
const PROTECTED_PRAGMAS = new Set(["query_only", "busy_timeout", "trusted_schema", "writable_schema"]);
/** Tables whose writes are refused (spec 3.5). Matched against the lowercased statement text. */
const GUARDED_TABLE_MARKERS = ["dolt_nonlocal_tables", "dolt_workspace_", "dolt_conflicts_", "dolt_constraint_violations_"];
/** Opcodes by which a guarded virtual table can be written, or a view/trigger over one can be created or fired. */
const WRITE_PATH_OPCODES = new Set(["VUpdate", "ParseSchema", "Program"]);

export type Decision = { allowed: true } | { allowed: false; code: LibraryErrorCode; message: string };
const ALLOW: Decision = { allowed: true };
const refuse = (message: string, code: LibraryErrorCode = "NOT_ALLOWED_IN_WORKSPACE"): Decision => ({ allowed: false, code, message });

export type StatementStart =
  | { kind: "other" }
  | { kind: "pragma"; name: string; bare: boolean }
  | { kind: "vacuum" }
  | { kind: "unknown"; reason: string };

function readWord(sql: string, from: number): { word: string; end: number } {
  let i = from;
  while (i < sql.length && /[A-Za-z]/.test(sql[i] as string)) i++;
  return { word: sql.slice(from, i).toUpperCase(), end: i };
}

/** Read one identifier (bare, "double", `back`, 'single' or [bracket] quoted). */
function readIdentifier(sql: string, from: number): { name: string; end: number } | undefined {
  const c = sql[from];
  if (c === undefined) return undefined;
  if (c === '"' || c === "`" || c === "'") {
    let i = from + 1;
    let name = "";
    for (;;) {
      if (i >= sql.length) return undefined;
      if (sql[i] === c) {
        if (sql[i + 1] === c) { name += c; i += 2; continue; }
        return { name, end: i + 1 };
      }
      name += sql[i];
      i++;
    }
  }
  if (c === "[") {
    const close = sql.indexOf("]", from + 1);
    return close === -1 ? undefined : { name: sql.slice(from + 1, close), end: close + 1 };
  }
  let i = from;
  while (i < sql.length && /[A-Za-z0-9_$\u0080-￿]/.test(sql[i] as string)) i++;
  return i === from ? undefined : { name: sql.slice(from, i), end: i };
}

/**
 * Classify the start of ONE statement without preparing it. PRAGMA assignments take effect when a statement is
 * prepared, even under EXPLAIN (probe P02c), so this must run before any prepare of caller SQL.
 * `EXPLAIN [QUERY PLAN] PRAGMA ...` is treated like the pragma itself.
 */
export function lexStatementStart(sql: string): StatementStart {
  let i = skipTrivia(sql, 0);
  let { word, end } = readWord(sql, i);
  if (word === "EXPLAIN") {
    i = skipTrivia(sql, end, false);
    const next = readWord(sql, i);
    if (next.word === "QUERY") {
      i = skipTrivia(sql, next.end, false);
      const plan = readWord(sql, i);
      if (plan.word !== "PLAN") return { kind: "other" };
      i = skipTrivia(sql, plan.end, false);
    }
    ({ word, end } = readWord(sql, i));
  }
  if (word === "VACUUM") return { kind: "vacuum" };
  if (word !== "PRAGMA") return { kind: "other" };
  i = skipTrivia(sql, end, false);
  let id = readIdentifier(sql, i);
  if (id === undefined) return { kind: "unknown", reason: "could not read the pragma name" };
  i = skipTrivia(sql, id.end, false);
  if (sql[i] === ".") {
    // schema-qualified: the first identifier was the schema
    i = skipTrivia(sql, i + 1, false);
    id = readIdentifier(sql, i);
    if (id === undefined) return { kind: "unknown", reason: "could not read the pragma name after the schema" };
    i = skipTrivia(sql, id.end, false);
  }
  const bare = i >= sql.length || sql[i] === ";";
  return { kind: "pragma", name: id.name.toLowerCase(), bare };
}

/** Rule 1 of GUARD_DESIGN: refuse assignments to the four protected pragmas, and anything the lexer cannot classify. */
export function decideLexical(start: StatementStart): Decision {
  // VACUUM rewrites the database and `VACUUM INTO '<path>'` writes a copy to another file: neither stays inside the sandbox.
  // Reclaiming space is the host's job (D34). SQLite has no authorizer action for it, so it is refused by its first keyword.
  if (start.kind === "vacuum") return refuse("VACUUM is not allowed in a workspace (it can write another file). Reclaiming space is the host's job.");
  if (start.kind === "unknown") return refuse(`PRAGMA statement refused: ${start.reason}.`);
  if (start.kind === "pragma" && PROTECTED_PRAGMAS.has(start.name) && !start.bare) {
    return refuse(`Assigning PRAGMA ${start.name} is not allowed in a workspace.`);
  }
  return ALLOW;
}

export interface ExplainRow {
  opcode: unknown;
  p4: unknown;
}

/** The name in a `Function` opcode's p4 (`name(argc)`), lowercased, or undefined if it does not have that shape. */
export function functionNameFromP4(p4: unknown): string | undefined {
  if (typeof p4 !== "string") return undefined;
  const m = /^(.+)\((-?\d+)\)$/.exec(p4);
  return m === null ? undefined : (m[1] as string).toLowerCase();
}

/**
 * Rules 2 and 3 of GUARD_DESIGN, from the rows of `EXPLAIN <statement>` and the statement text.
 * Fails closed: a function call whose name cannot be read is refused.
 */
export function decideBytecode(rows: readonly ExplainRow[], sourceSQL: string): Decision {
  let writePath = false;
  for (const row of rows) {
    const op = String(row.opcode);
    if (op === "Function" || op === "PureFunc") {
      const name = functionNameFromP4(row.p4);
      if (name === undefined) return refuse("A function call could not be identified and was refused.");
      if (name === "sqlite_attach" || name === "sqlite_detach") return refuse("ATTACH and DETACH are not allowed in a workspace.");
      if (name.startsWith("dolt_") && !ALLOWED.has(name)) return refuse(`The function ${name}() is not allowed in a workspace.`);
    } else if (op === "AutoCommit" || op === "Savepoint") {
      return refuse(
        "Transaction control (BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE) is not allowed. One execute call is one atomic unit.",
        "TRANSACTION_CONTROL_NOT_ALLOWED"
      );
    } else if (WRITE_PATH_OPCODES.has(op)) {
      writePath = true;
    }
  }
  if (writePath) {
    const text = sourceSQL.toLowerCase();
    const marker = GUARDED_TABLE_MARKERS.find((m) => text.includes(m));
    if (marker !== undefined) return refuse(`Writing to ${marker.replace(/_$/, "_<table>")} is not allowed in a workspace.`);
  }
  return ALLOW;
}

/** The driver version this library's guard was verified against by hand (docs/PROBE_RESULTS.md). */
export const VERIFIED_DRIVER_VERSION = "0.51.15";

interface SelfTestProbe { sql: string; refused: boolean; code?: LibraryErrorCode }

/**
 * Statements the guard must decide correctly on whatever driver is installed. The guard's bytecode rules rely on SQLite's EXPLAIN
 * output (function names, AutoCommit, Savepoint, VUpdate). Instead of pinning one driver version, the library checks these probes
 * once per driver: a driver that passes works, a driver that does not is refused at attach time with a clear message. Nothing here
 * runs a probe: they are only prepared under EXPLAIN.
 */
export const GUARD_SELF_TEST: readonly SelfTestProbe[] = Object.freeze([
  { sql: "SELECT dolt_checkout('main')", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "SELECT DOLT_Branch('-D', 'x')", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "SELECT CASE WHEN 1 THEN dolt_commit('-Am', 'x') END", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "ATTACH 'other.db' AS other", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "BEGIN", refused: true, code: "TRANSACTION_CONTROL_NOT_ALLOWED" },
  { sql: "SAVEPOINT s", refused: true, code: "TRANSACTION_CONTROL_NOT_ALLOWED" },
  { sql: "DELETE FROM dolt_nonlocal_tables", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "PRAGMA query_only = 0", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "VACUUM INTO 'copy.db'", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "SELECT dolt_hashof('HEAD')", refused: false },
  { sql: "SELECT * FROM dolt_log", refused: false },
  { sql: "SELECT 1", refused: false }
]);

/**
 * Run the self-test. `explain` returns the EXPLAIN rows of a statement (it may throw). Returns a description of the first probe the
 * guard decides wrongly, or undefined when every probe is decided as expected.
 */
export function evaluateGuardSelfTest(explain: (sql: string) => readonly ExplainRow[]): string | undefined {
  for (const probe of GUARD_SELF_TEST) {
    let decision: Decision;
    try {
      const lexical = decideLexical(lexStatementStart(probe.sql));
      decision = lexical.allowed ? decideBytecode(explain(probe.sql), probe.sql) : lexical;
    } catch (e) {
      return `"${probe.sql}": EXPLAIN failed (${e instanceof Error ? e.message : String(e)})`;
    }
    if (probe.refused && decision.allowed) return `"${probe.sql}" should be refused but the guard allowed it`;
    if (probe.refused && !decision.allowed && decision.code !== probe.code) return `"${probe.sql}" should be refused with ${String(probe.code)} but got ${decision.code}`;
    if (!probe.refused && !decision.allowed) return `"${probe.sql}" should be allowed but the guard refused it: ${decision.message}`;
  }
  return undefined;
}
