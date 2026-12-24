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
/**
 * Pragmas are allowlisted (ISSUES G-1, G-1b, G-4). Several pragmas change process-wide state (`hard_heap_limit`,
 * `temp_store_directory`, ...), others outlive the call on the connection the host shares with an agent, and some bare forms
 * have side effects (`optimize`, `incremental_vacuum`). So only these three lists are accepted; everything else is refused.
 */
/** Pragmas that may be read in their bare form (`PRAGMA name`): no side effects. */
export const READABLE_PRAGMAS: ReadonlySet<string> = new Set([
  "analysis_limit", "application_id", "auto_vacuum", "automatic_index", "busy_timeout", "cache_size", "cache_spill", "cell_size_check",
  "checkpoint_fullfsync", "collation_list", "compile_options", "data_version", "defer_foreign_keys", "encoding", "foreign_key_check",
  "foreign_keys", "freelist_count", "fullfsync", "function_list", "hard_heap_limit", "ignore_check_constraints", "integrity_check",
  "journal_mode", "journal_size_limit", "legacy_alter_table", "locking_mode", "max_page_count", "mmap_size", "module_list", "page_count",
  "page_size", "pragma_list", "query_only", "quick_check", "read_uncommitted", "recursive_triggers", "reverse_unordered_selects",
  "schema_version", "secure_delete", "soft_heap_limit", "synchronous", "table_list", "temp_store", "threads", "trusted_schema",
  "user_version", "wal_autocheckpoint", "writable_schema"
]);
/** Pragmas whose argument names what to read (`PRAGMA table_info(t)`): read-only in every form. */
export const ARGUMENT_READ_PRAGMAS: ReadonlySet<string> = new Set([
  "foreign_key_check", "foreign_key_list", "index_info", "index_list", "index_xinfo", "integrity_check", "quick_check", "table_info",
  "table_list", "table_xinfo"
]);
/** Pragmas a caller may assign. The library puts them back to the connection's own value after every call (Conn.restoreSettings). */
export const ASSIGNABLE_PRAGMAS: ReadonlySet<string> = new Set(["foreign_keys", "defer_foreign_keys"]);
/** Statement text that reveals the database file path (`PRAGMA database_list`, `pragma_database_list`), which the agent view hides (ISSUE E-1). */
const PATH_REVEALING_MARKERS = ["database_list"];
/** Tables whose writes are refused (spec 3.5). Matched against the lowercased statement text. */
const GUARDED_TABLE_MARKERS = ["dolt_nonlocal_tables", "dolt_workspace_", "dolt_conflicts_", "dolt_constraint_violations_"];
/** Opcodes by which a guarded virtual table can be written, or a view/trigger over one can be created or fired. */
const WRITE_PATH_OPCODES = new Set(["VUpdate", "ParseSchema", "Program"]);

/** The dolt_* names that may be followed by "(" in stored SQL: read-only table functions, and system tables one can insert into. */
const STORED_CALLABLE = /^dolt_(?:diff|diff_.+|log|patch|schema_diff|history_.+|at_.+|blame_.+|docs|ignore|tests)$/;
/** Reading these without arguments means the row diff of a table called "stat" or "summary", which can crash the process (sql.ts, hasNoRowDiff). */
const NEEDS_ARGUMENTS = new Set(["dolt_diff_stat", "dolt_diff_summary"]);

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

/** Every identifier of a statement (quoted ones too, comments skipped) with the significant text that follows it. */
function* identifiers(sql: string): Generator<{ name: string; next: string | undefined; emptyCall: boolean }> {
  let i = 0;
  for (;;) {
    i = skipTrivia(sql, i);
    if (i >= sql.length) return;
    const id = readIdentifier(sql, i);
    if (id === undefined) { i++; continue; }
    const after = skipTrivia(sql, id.end, false);
    yield { name: id.name.toLowerCase(), next: sql[after], emptyCall: sql[after] === "(" && sql[skipTrivia(sql, after + 1, false)] === ")" };
    i = id.end;
  }
}

/** Rule 1 of GUARD_DESIGN: pragmas only from the allowlists above, and refuse anything the lexer cannot classify. */
export function decideLexical(start: StatementStart): Decision {
  // VACUUM rewrites the database and `VACUUM INTO '<path>'` writes a copy to another file: neither stays inside the sandbox.
  // Reclaiming space is the host's job (D34). SQLite has no authorizer action for it, so it is refused by its first keyword.
  if (start.kind === "vacuum") return refuse("VACUUM is not allowed in a workspace (it can write another file). Reclaiming space is the host's job.");
  if (start.kind === "unknown") return refuse(`PRAGMA statement refused: ${start.reason}.`);
  if (start.kind !== "pragma") return ALLOW;
  const { name, bare } = start;
  if (PATH_REVEALING_MARKERS.includes(name)) return refuse(`PRAGMA ${name} is not allowed in a workspace (it reveals the database file path).`);
  if (ASSIGNABLE_PRAGMAS.has(name) || ARGUMENT_READ_PRAGMAS.has(name)) return ALLOW;
  if (bare && READABLE_PRAGMAS.has(name)) return ALLOW;
  if (READABLE_PRAGMAS.has(name)) return refuse(`Assigning PRAGMA ${name} is not allowed in a workspace (reading it is).`);
  return refuse(`PRAGMA ${name} is not allowed in a workspace. Allowed: reading ${[...READABLE_PRAGMAS].join(", ")}; ${[...ARGUMENT_READ_PRAGMAS].join(", ")} with an argument; assigning ${[...ASSIGNABLE_PRAGMAS].join(", ")}.`);
}

export interface ExplainRow {
  opcode: unknown;
  p1?: unknown;
  p2?: unknown;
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
  let tempWrite = false;
  let storesSchema = false;
  for (const row of rows) {
    const op = String(row.opcode);
    if (op === "Function" || op === "PureFunc") {
      const name = functionNameFromP4(row.p4);
      if (name === undefined) return refuse("A function call could not be identified and was refused.");
      if (name === "sqlite_attach" || name === "sqlite_detach") return refuse("ATTACH and DETACH are not allowed in a workspace.");
      if (name.startsWith("dolt_") && !ALLOWED.has(name)) return refuse(`The function ${name}() is not allowed in a workspace.`);
    } else if (op === "SetCookie" && Number(row.p1) === 1) {
      // the schema of database 1, the TEMP database, changes: CREATE TEMP TABLE / VIEW / TRIGGER (or CREATE ... temp.x). Such
      // objects would outlive the call on the connection the host shares with an agent, shadow real tables and fire inside the
      // host's statements (ISSUE G-2). ALTER TABLE on a real table also opens the temp schema, but only bumps the cookie of
      // database 0, so it stays allowed. Decided after the loop, so transaction control keeps its own error code.
      tempWrite = true;
    } else if (op === "AutoCommit" || op === "Savepoint") {
      return refuse(
        "Transaction control (BEGIN, COMMIT, ROLLBACK, SAVEPOINT, RELEASE) is not allowed. One execute call is one atomic unit.",
        "TRANSACTION_CONTROL_NOT_ALLOWED"
      );
    } else if (WRITE_PATH_OPCODES.has(op)) {
      writePath = true;
      if (op === "ParseSchema") storesSchema = true;
    }
  }
  if (tempWrite) {
    return refuse("TEMP tables, views and triggers are not allowed in a workspace: they would outlive this call on a shared connection. Create a real table in the sandbox instead.");
  }
  const lowered = sourceSQL.toLowerCase();
  if (lowered.includes("dolt_")) {
    for (const { name, next, emptyCall } of identifiers(sourceSQL)) {
      if (NEEDS_ARGUMENTS.has(name) && next !== "." && (next !== "(" || emptyCall)) {
        return refuse(`${name} can only be used with its arguments (${name}(from, to)) in a workspace. The row changes of a table called "${name.slice("dolt_diff_".length)}" cannot be read: DoltLite does not support that name.`);
      }
      // a trigger, view, default or check runs later, on any connection, also after a merge: EXPLAIN shows no call in it now
      if (storesSchema && next === "(" && name.startsWith("dolt_") && !ALLOWED.has(name) && !STORED_CALLABLE.test(name)) {
        return refuse(`The function ${name}() is not allowed in a workspace, also not inside a trigger, a view or a table definition.`);
      }
    }
  }
  const pathMarker = PATH_REVEALING_MARKERS.find((m) => lowered.includes(m));
  if (pathMarker !== undefined) return refuse(`Reading ${pathMarker} is not allowed in a workspace (it reveals the database file path).`);
  if (writePath) {
    const text = lowered;
    const marker = GUARDED_TABLE_MARKERS.find((m) => text.includes(m));
    if (marker !== undefined) return refuse(`Writing to ${marker.replace(/_$/, "_<table>")} is not allowed in a workspace.`);
  }
  return ALLOW;
}

/** How many parameters a statement takes: the highest index of its `Variable` opcodes (`?2` alone takes two). ISSUE D-4. */
export function parameterCountFrom(rows: readonly ExplainRow[]): number {
  let max = 0;
  for (const row of rows) if (String(row.opcode) === "Variable") max = Math.max(max, Number(row.p1) || 0);
  return max;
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
  { sql: "PRAGMA hard_heap_limit = 1", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "SELECT * FROM pragma_database_list", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "VACUUM INTO 'copy.db'", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "CREATE TEMP TABLE guard_probe(a)", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
  { sql: "CREATE VIEW guard_probe AS SELECT dolt_checkout('main')", refused: true, code: "NOT_ALLOWED_IN_WORKSPACE" },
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
