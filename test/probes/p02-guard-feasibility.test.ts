// P02 (GATE, redefined by DEVIATIONS 1): the driver has no setAuthorizer, so the execution guard is built on
// EXPLAIN bytecode inspection plus a lexical pragma pre-check. These probes pin down what that design relies on.
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { openDb } from "../support/driver.js";
import { fixture, explain, err, scalar, type Row } from "../support/kit.js";
import { observe } from "../support/observe.js";

function ops(rows: Row[]): string[] {
  return rows.map((r) => String(r.opcode));
}
function funcs(rows: Row[]): string[] {
  return rows.filter((r) => r.opcode === "Function" || r.opcode === "PureFunc").map((r) => String(r.p4).replace(/\(-?\d+\)$/, ""));
}

describe("[P02] guard feasibility without setAuthorizer", () => {
  it("[P02] the driver has no setAuthorizer and no authorizer constants (the spec requirement is replaced, DEVIATIONS 1)", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      expect((db as unknown as Record<string, unknown>).setAuthorizer).toBeUndefined();
      observe("P02", { setAuthorizer: typeof (db as unknown as Record<string, unknown>).setAuthorizer });
    } finally { db.close(); }
  });

  it("[P02a] EXPLAIN names every called function (lowercased), through case, quoting, CASE and subqueries, without running it", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      expect(funcs(explain(db, "SELECT dolt_checkout('ws-a')"))).toEqual(["dolt_checkout"]);
      expect(funcs(explain(db, "SELECT DOLT_Checkout('ws-a')"))).toEqual(["dolt_checkout"]);
      expect(funcs(explain(db, "SELECT /* c */ \"dolt_branch\"('zz')"))).toEqual(["dolt_branch"]);
      expect(funcs(explain(db, "SELECT CASE WHEN 1 THEN dolt_branch('-D','ws-a') END"))).toEqual(["dolt_branch"]);
      expect(funcs(explain(db, "SELECT * FROM t WHERE id IN (SELECT length(dolt_hashof('HEAD')))"))).toContain("dolt_hashof");
      expect(scalar(db, "SELECT active_branch()")).toBe("main");
      expect(scalar(db, "SELECT count(*) FROM dolt_branches")).toBe(2);
    } finally { db.close(); }
  });

  it("[P02b] transaction control, savepoints, ATTACH and DETACH are visible in the bytecode; plain DML shows none", () => {
    const { file, dir } = fixture();
    const db = openDb(file, "main");
    try {
      for (const s of ["BEGIN", "BEGIN IMMEDIATE", "COMMIT", "END", "ROLLBACK"]) expect(ops(explain(db, s))).toContain("AutoCommit");
      for (const s of ["SAVEPOINT a", "RELEASE a", "ROLLBACK TO a"]) expect(ops(explain(db, s))).toContain("Savepoint");
      expect(funcs(explain(db, `ATTACH '${dir.split(path.sep).join("/")}/x.db' AS x`))).toEqual(["sqlite_attach"]);
      expect(funcs(explain(db, "DETACH x"))).toEqual(["sqlite_detach"]);
      for (const s of ["INSERT INTO t VALUES (9,'z')", "UPDATE t SET v='q'", "DELETE FROM t", "SELECT * FROM t", "CREATE TABLE u(a)"]) {
        const o = ops(explain(db, s));
        expect(o).not.toContain("AutoCommit");
        expect(o).not.toContain("Savepoint");
      }
    } finally { db.close(); }
  });

  it("[P02c] PRAGMA assignments take effect at PREPARE time, even under EXPLAIN, so they need a lexical pre-check", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      expect(scalar(db, "PRAGMA query_only")).toBe(0);
      db.prepare("EXPLAIN PRAGMA query_only=1");
      const afterExplain = scalar(db, "PRAGMA query_only");
      db.prepare("PRAGMA query_only=0");
      db.prepare("PRAGMA busy_timeout=777");
      const bt = scalar(db, "PRAGMA busy_timeout");
      const tv = err(() => db.prepare("SELECT * FROM pragma_query_only(0)").all());
      observe("P02c", { queryOnlyAfterExplainPragmaAssign: afterExplain, busyTimeoutAfterPrepareOnly: bt, tableValuedWithArg: tv?.message });
      expect(afterExplain).toBe(1);
      expect(bt).toBe(777);
      expect(tv?.message).toContain("too many arguments");
      // a read has a ResultRow, an assignment has none
      expect(ops(explain(db, "PRAGMA user_version"))).toContain("ResultRow");
    } finally { db.close(); }
  });

  it("[P02d] writes to virtual tables show VUpdate but not the table name; a trigger body is not expanded", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      const nl = explain(db, "INSERT INTO dolt_nonlocal_tables VALUES ('a','b','c','immediate')").filter((r) => r.opcode === "VUpdate");
      const ig = explain(db, "INSERT INTO dolt_ignore VALUES ('x%',1)").filter((r) => r.opcode === "VUpdate");
      expect(nl).toHaveLength(1);
      expect(ig).toHaveLength(1);
      observe("P02d", { nonlocalP4: String(nl[0]?.p4), ignoreP4: String(ig[0]?.p4) });
      db.exec("CREATE VIEW v AS SELECT * FROM dolt_nonlocal_tables");
      const mk = ops(explain(db, "CREATE TRIGGER tv INSTEAD OF INSERT ON v BEGIN INSERT INTO dolt_nonlocal_tables VALUES (new.table_name,new.target_ref,new.ref_table,new.options); END"));
      expect(mk).toContain("ParseSchema");
      expect(mk).not.toContain("VUpdate");
      db.exec("CREATE TABLE trg_t(a); CREATE TRIGGER trg AFTER INSERT ON trg_t BEGIN SELECT 1; END");
      expect(ops(explain(db, "INSERT INTO trg_t VALUES (1)"))).toContain("Program");
    } finally { db.close(); }
  });

  it("[P02e] createFunction cannot shadow built-in dolt_* functions (the built-in still runs)", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      let called = 0;
      db.createFunction("dolt_checkout", () => { called++; throw new Error("blocked"); });
      db.prepare("SELECT dolt_checkout('ws-a')").get();
      observe("P02e", { overrideCalled: called, branchAfter: scalar(db, "SELECT active_branch()") });
      expect(called).toBe(0);
      expect(scalar(db, "SELECT active_branch()")).toBe("ws-a");
    } finally { db.close(); }
  });

  it("[P02f] dolt_* commands in a trigger or view are inert: creation is accepted but any use is refused (direct-only)", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      db.exec("CREATE TRIGGER bad AFTER INSERT ON t BEGIN SELECT dolt_branch('zz'); END");
      db.exec("CREATE VIEW bv AS SELECT dolt_checkout('ws-a')");
      const e1 = err(() => db.prepare("INSERT INTO t VALUES (50,'x')").run());
      const e2 = err(() => db.prepare("SELECT * FROM bv").all());
      observe("P02f", { trigger: e1?.message, view: e2?.message });
      expect(String(e1?.message)).toContain("unsafe use of");
      expect(String(e2?.message)).toContain("unsafe use of");
      expect(scalar(db, "SELECT count(*) FROM dolt_branches")).toBe(2);
      expect(scalar(db, "SELECT active_branch()")).toBe("main");
    } finally { db.close(); }
  });
});
