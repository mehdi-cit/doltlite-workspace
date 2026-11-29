import { describe, it, expect } from "../support/t.js";
import {
  WORKSPACE_ALLOWED_DOLT_FUNCTIONS,
  decideBytecode,
  decideLexical,
  evaluateGuardSelfTest,
  GUARD_SELF_TEST,
  functionNameFromP4,
  lexStatementStart,
  type ExplainRow
} from "../../src/internal/guard.js";

const fn = (name: string, argc = 1): ExplainRow => ({ opcode: "Function", p4: `${name}(${argc})` });
const op = (opcode: string, p4: unknown = null): ExplainRow => ({ opcode, p4 });
const decide = (rows: ExplainRow[], sql = "SELECT 1") => decideBytecode(rows, sql);

describe("[T28] guard: lexical pragma check", () => {
  const cases: [string, ReturnType<typeof lexStatementStart>][] = [
    ["SELECT 1", { kind: "other" }],
    ["", { kind: "other" }],
    ["PRAGMA query_only", { kind: "pragma", name: "query_only", bare: true }],
    ["pragma query_only;", { kind: "pragma", name: "query_only", bare: true }],
    ["PRAGMA query_only=0", { kind: "pragma", name: "query_only", bare: false }],
    ["PRAGMA query_only = 0 ;", { kind: "pragma", name: "query_only", bare: false }],
    ["PRAGMA query_only(0)", { kind: "pragma", name: "query_only", bare: false }],
    ["PRAGMA main.query_only=0", { kind: "pragma", name: "query_only", bare: false }],
    ['PRAGMA "Query_Only"=0', { kind: "pragma", name: "query_only", bare: false }],
    ["PRAGMA [busy_timeout] = 9", { kind: "pragma", name: "busy_timeout", bare: false }],
    ["PRAGMA `trusted_schema`=1", { kind: "pragma", name: "trusted_schema", bare: false }],
    ["PRAGMA 'writable_schema'=1", { kind: "pragma", name: "writable_schema", bare: false }],
    ["  /* c */ -- x\n PRAGMA writable_schema = 1", { kind: "pragma", name: "writable_schema", bare: false }],
    ["; ; PRAGMA busy_timeout=1", { kind: "pragma", name: "busy_timeout", bare: false }],
    ["EXPLAIN PRAGMA query_only=0", { kind: "pragma", name: "query_only", bare: false }],
    ["EXPLAIN QUERY PLAN PRAGMA query_only=0", { kind: "pragma", name: "query_only", bare: false }],
    ["EXPLAIN QUERY PLAN SELECT 1", { kind: "other" }],
    ["EXPLAIN QUERY x", { kind: "other" }],
    ["EXPLAIN SELECT 1", { kind: "other" }],
    ["VACUUM", { kind: "vacuum" }],
    ["vacuum;", { kind: "vacuum" }],
    ["VACUUM INTO 'C:/elsewhere/copy.db'", { kind: "vacuum" }],
    ["  /* c */ Vacuum main INTO 'x'", { kind: "vacuum" }],
    ["EXPLAIN VACUUM INTO 'x'", { kind: "vacuum" }],
    ["SELECT 'VACUUM INTO x'", { kind: "other" }],
    ["CREATE TABLE vacuum_log(a)", { kind: "other" }],
    ["PRAGMA table_info(t)", { kind: "pragma", name: "table_info", bare: false }],
    ["PRAGMA", { kind: "unknown", reason: "could not read the pragma name" }],
    ['PRAGMA "unterminated', { kind: "unknown", reason: "could not read the pragma name" }],
    ["PRAGMA [open", { kind: "unknown", reason: "could not read the pragma name" }],
    ["PRAGMA main.", { kind: "unknown", reason: "could not read the pragma name after the schema" }],
    ['PRAGMA "a""b" = 1', { kind: "pragma", name: 'a"b', bare: false }]
  ];
  for (const [sql, expected] of cases) {
    it(`classifies ${JSON.stringify(sql)}`, () => {
      expect(lexStatementStart(sql)).toEqual(expected);
    });
  }

  it("refuses the four protected pragmas unless they are a bare read", () => {
    for (const name of ["query_only", "busy_timeout", "trusted_schema", "writable_schema"]) {
      expect(decideLexical(lexStatementStart(`PRAGMA ${name}`)).allowed).toBe(true);
      expect(decideLexical(lexStatementStart(`PRAGMA ${name}=1`)).allowed).toBe(false);
      expect(decideLexical(lexStatementStart(`PRAGMA ${name}(1)`)).allowed).toBe(false);
    }
  });

  it("refuses VACUUM in every form (it can write another file), but not statements that merely mention it", () => {
    for (const sql of ["VACUUM", "vacuum;", "VACUUM main", "VACUUM INTO 'x.db'", "/* c */ VACUUM INTO 'x'", "EXPLAIN VACUUM INTO 'x'"]) {
      const d = decideLexical(lexStatementStart(sql));
      expect(d.allowed).toBe(false);
      if (!d.allowed) { expect(d.code).toBe("NOT_ALLOWED_IN_WORKSPACE"); expect(d.message).toContain("VACUUM"); }
    }
    for (const sql of ["SELECT 'VACUUM'", "CREATE TABLE vacuum_log(a)", "SELECT * FROM vacuums"]) expect(decideLexical(lexStatementStart(sql)).allowed).toBe(true);
  });

  it("allows allowlisted pragma reads and assignments only, and fails closed on unreadable pragmas", () => {
    expect(decideLexical(lexStatementStart("PRAGMA user_version")).allowed).toBe(true);
    expect(decideLexical(lexStatementStart("PRAGMA foreign_keys=1")).allowed).toBe(true);
    expect(decideLexical(lexStatementStart("PRAGMA defer_foreign_keys = ON")).allowed).toBe(true);
    expect(decideLexical(lexStatementStart("PRAGMA main.table_info(t)")).allowed).toBe(true);
    expect(decideLexical(lexStatementStart("PRAGMA integrity_check(5)")).allowed).toBe(true);
    const d = decideLexical(lexStatementStart("PRAGMA"));
    expect(d.allowed).toBe(false);
    expect(decideLexical({ kind: "other" }).allowed).toBe(true);
  });

  it("[ISSUES G-1, G-1b, G-4, E-1] refuses every pragma outside the allowlists, including bare forms with side effects", () => {
    const refused = [
      "PRAGMA hard_heap_limit = 1", "PRAGMA soft_heap_limit=1", "PRAGMA temp_store_directory = '/tmp'", "PRAGMA data_store_directory = 'x'",
      "PRAGMA case_sensitive_like = ON", "PRAGMA ignore_check_constraints = 1", "PRAGMA user_version = 5", "PRAGMA application_id = 1",
      "PRAGMA schema_version = 1", "PRAGMA locking_mode = EXCLUSIVE", "PRAGMA journal_mode = OFF", "PRAGMA max_page_count(1)",
      "PRAGMA optimize", "PRAGMA incremental_vacuum", "PRAGMA shrink_memory", "PRAGMA wal_checkpoint", "PRAGMA database_list",
      "PRAGMA no_such_pragma", "PRAGMA temp.cache_size = 1", "EXPLAIN PRAGMA hard_heap_limit = 1"
    ];
    for (const sql of refused) {
      const d = decideLexical(lexStatementStart(sql));
      expect(d.allowed, sql).toBe(false);
      if (!d.allowed) expect(d.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    }
    for (const sql of ["PRAGMA hard_heap_limit", "PRAGMA journal_mode", "PRAGMA table_list", "PRAGMA foreign_key_check(t)"]) {
      expect(decideLexical(lexStatementStart(sql)).allowed, sql).toBe(true);
    }
  });

  it("[ISSUE E-1] refuses reading the database file path through pragma_database_list", () => {
    expect(decideBytecode([], "SELECT file FROM pragma_database_list").allowed).toBe(false);
    expect(decideBytecode([], "SELECT * FROM PRAGMA_DATABASE_LIST").allowed).toBe(false);
  });
});

describe("[T28] guard: bytecode rules", () => {
  it("allows every allowlisted dolt_ function", () => {
    expect(WORKSPACE_ALLOWED_DOLT_FUNCTIONS).toHaveLength(7);
    for (const name of WORKSPACE_ALLOWED_DOLT_FUNCTIONS) expect(decide([fn(name)]).allowed).toBe(true);
  });

  it("refuses dolt_ commands outside the allowlist, in any case, and future ones", () => {
    const refused = [
      "dolt_checkout", "dolt_connect_branch", "dolt_branch", "dolt_commit", "dolt_add", "dolt_reset", "dolt_merge",
      "dolt_tag", "dolt_cherry_pick", "dolt_revert", "dolt_rebase", "dolt_clean", "dolt_config", "dolt_gc",
      "dolt_conflicts_resolve", "dolt_verify_constraints", "dolt_default_branch", "dolt_newthing", "dolt_commit_all"
    ];
    for (const name of refused) {
      for (const variant of [name, name.toUpperCase(), name[0]?.toUpperCase() + name.slice(1)]) {
        const d = decide([fn(variant, -1)]);
        expect(d.allowed).toBe(false);
        if (!d.allowed) {
          expect(d.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
          expect(d.message).toContain(name);
        }
      }
    }
  });

  it("allows other functions, including ones that only look similar", () => {
    for (const name of ["count", "json_extract", "active_branch", "doltlite_engine", "dolthash", "length", "abs"]) {
      expect(decide([fn(name)]).allowed).toBe(true);
    }
    expect(decide([op("PureFunc", "abs(1)")]).allowed).toBe(true);
    expect(decide([op("PureFunc", "dolt_branch(1)")]).allowed).toBe(false);
  });

  it("refuses ATTACH and DETACH", () => {
    expect(decide([fn("sqlite_attach", 3)]).allowed).toBe(false);
    expect(decide([fn("sqlite_detach", 1)]).allowed).toBe(false);
  });

  it("refuses transaction control and savepoints with TRANSACTION_CONTROL_NOT_ALLOWED", () => {
    for (const opcode of ["AutoCommit", "Savepoint"]) {
      const d = decide([op("Init"), op(opcode, "a")]);
      expect(d.allowed).toBe(false);
      if (!d.allowed) expect(d.code).toBe("TRANSACTION_CONTROL_NOT_ALLOWED");
    }
  });

  it("fails closed when a function call cannot be identified", () => {
    for (const p4 of [null, "", "noargc", 42]) expect(decide([op("Function", p4)]).allowed).toBe(false);
    expect(functionNameFromP4("Dolt_Hashof(1)")).toBe("dolt_hashof");
    expect(functionNameFromP4("f(-1)")).toBe("f");
    expect(functionNameFromP4(undefined)).toBeUndefined();
  });

  it("writes to dolt_docs, dolt_ignore and dolt_tests stay allowed", () => {
    for (const t of ["dolt_docs", "dolt_ignore", "dolt_tests", "orders"]) {
      expect(decide([op("VUpdate", "vtab:1")], `INSERT INTO ${t} VALUES (1)`).allowed).toBe(true);
    }
  });

  it("refuses writes to dolt_nonlocal_tables, dolt_workspace_x, dolt_conflicts_x, dolt_constraint_violations_x", () => {
    for (const t of ["dolt_nonlocal_tables", "dolt_workspace_x", "dolt_conflicts_x", "dolt_constraint_violations_x", "DOLT_NONLOCAL_TABLES", '"dolt_workspace_users"']) {
      const d = decide([op("VUpdate", "vtab:1")], `DELETE FROM ${t}`);
      expect(d.allowed).toBe(false);
      if (!d.allowed) expect(d.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    }
  });

  it("refuses creating views and triggers over a guarded table, and firing programs that mention one", () => {
    expect(decide([op("ParseSchema")], "CREATE TRIGGER x INSTEAD OF INSERT ON v BEGIN INSERT INTO dolt_nonlocal_tables VALUES (1); END").allowed).toBe(false);
    expect(decide([op("Program")], "INSERT INTO v SELECT * FROM dolt_workspace_t").allowed).toBe(false);
  });

  it("allows reads of the guarded tables and ordinary schema changes", () => {
    expect(decide([op("VOpen", "vtab:1"), op("VFilter")], "SELECT * FROM dolt_workspace_t").allowed).toBe(true);
    expect(decide([op("OpenRead")], "SELECT * FROM dolt_conflicts_t").allowed).toBe(true);
    expect(decide([op("ParseSchema")], "CREATE TABLE u(a)").allowed).toBe(true);
    expect(decide([op("Program")], "INSERT INTO t VALUES (1)").allowed).toBe(true);
    expect(decide([], "INSERT INTO t SELECT * FROM dolt_workspace_t").allowed).toBe(true);
  });

  it("the self-test passes when EXPLAIN behaves like SQLite's", () => {
    const rows = (sql: string): ExplainRow[] => {
      const upper = sql.toUpperCase();
      if (/^(BEGIN|COMMIT)/.test(upper)) return [op("AutoCommit")];
      if (/^SAVEPOINT/.test(upper)) return [op("Savepoint", "s")];
      if (/^ATTACH/.test(upper)) return [fn("sqlite_attach", 3)];
      if (/^DELETE FROM DOLT_NONLOCAL/.test(upper)) return [op("VUpdate", "vtab:1")];
      if (/^CREATE TEMP/.test(upper)) return [{ opcode: "SetCookie", p1: 1, p2: 1, p4: null }];
      return [...sql.matchAll(/\b([A-Za-z_]+)\(/g)].filter((m) => !["CASE", "case"].includes(m[1] as string)).map((m) => fn((m[1] as string).toLowerCase(), 1));
    };
    expect(evaluateGuardSelfTest(rows)).toBeUndefined();
    expect(GUARD_SELF_TEST.length >= 10).toBe(true);
  });

  it("[ISSUE G-2] refuses a change to the TEMP schema, but keeps BEGIN's own code and allows ALTER on real tables", () => {
    const temp: ExplainRow = { opcode: "SetCookie", p1: 1, p2: 1, p4: null };
    expect(decide([temp]).allowed).toBe(false);
    expect(decide([{ opcode: "SetCookie", p1: 0, p2: 1, p4: null }, { opcode: "Transaction", p1: 1, p2: 1, p4: null }]).allowed).toBe(true); // ALTER TABLE on main
    const begin = decide([temp, op("AutoCommit")]);
    expect(begin.allowed === false && begin.code).toBe("TRANSACTION_CONTROL_NOT_ALLOWED");
  });

  it("the self-test names the first probe that is decided wrongly: a driver that hides function names, transaction control or writes", () => {
    const none = (): ExplainRow[] => [op("Init"), op("Halt")];
    expect(evaluateGuardSelfTest(none)).toContain("should be refused but the guard allowed it");
    const noTx = (sql: string): ExplainRow[] => (/^(BEGIN|SAVEPOINT)/i.test(sql) ? [op("Init")] : /dolt_|ATTACH/i.test(sql) ? [fn(/ATTACH/i.test(sql) ? "sqlite_attach" : "dolt_checkout", 1)] : [op("VUpdate")]);
    expect(evaluateGuardSelfTest(noTx)).toContain("BEGIN");
    const overRefuses = (sql: string): ExplainRow[] => (/dolt_hashof/.test(sql) ? [fn("dolt_checkout", 1)] : /BEGIN/.test(sql) ? [op("AutoCommit")] : /SAVEPOINT/.test(sql) ? [op("Savepoint")] : /ATTACH/.test(sql) ? [fn("sqlite_attach", 3)] : /nonlocal/.test(sql) ? [op("VUpdate")] : [fn("dolt_checkout", 1)]);
    expect(evaluateGuardSelfTest(overRefuses)).toContain("should be allowed but the guard refused it");
  });

  it("a failing EXPLAIN is reported as a failed probe, not thrown", () => {
    expect(evaluateGuardSelfTest(() => { throw new Error("syntax error near EXPLAIN"); })).toContain("EXPLAIN failed (syntax error near EXPLAIN)");
  });
});
