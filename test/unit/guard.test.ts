import { describe, it, expect } from "../support/t.js";
import {
  WORKSPACE_ALLOWED_DOLT_FUNCTIONS,
  decideBytecode,
  decideLexical,
  explainSupportsGuard,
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

  it("allows other pragma reads and assignments (spec 3.5) and fails closed on unreadable pragmas", () => {
    expect(decideLexical(lexStatementStart("PRAGMA user_version")).allowed).toBe(true);
    expect(decideLexical(lexStatementStart("PRAGMA foreign_keys=1")).allowed).toBe(true);
    const d = decideLexical(lexStatementStart("PRAGMA"));
    expect(d.allowed).toBe(false);
    expect(decideLexical({ kind: "other" }).allowed).toBe(true);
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

  it("recognizes driver support from EXPLAIN rows", () => {
    expect(explainSupportsGuard([fn("dolt_hashof")])).toBe(true);
    expect(explainSupportsGuard([op("Init"), op("Halt")])).toBe(false);
    expect(explainSupportsGuard([fn("abs")])).toBe(false);
    expect(explainSupportsGuard([op("Function", null)])).toBe(false);
  });
});
