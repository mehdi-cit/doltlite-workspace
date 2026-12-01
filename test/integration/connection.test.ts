import { describe, it, expect } from "../support/t.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { Conn } from "../../src/internal/connection.js";
import { isOnlyTrivia } from "../../src/internal/sql.js";
import type { LibraryError } from "../../src/errors.js";

function open(file: string, branch: string, extra: { guarded?: boolean; busyTimeoutMs?: number; committer?: { name: string; email?: string } } = {}): Conn {
  return Conn.open({ adapter: doltliteAdapter, filePath: file, branch, busyTimeoutMs: extra.busyTimeoutMs ?? 500, guarded: extra.guarded ?? true, committer: extra.committer });
}

function refusal(conn: Conn, sql: string): LibraryError | undefined {
  try { conn.prepareCaller(sql); return undefined; } catch (e) { return e as LibraryError; }
}

describe("doltliteAdapter on a real file", () => {
  it("opens <file>@<branch>, maps isTransaction, columns(), sourceSQL and big-int reads", () => {
    const { file } = fixture();
    const conn = doltliteAdapter.open(`${file}@ws-a`);
    try {
      expect(conn.isTransaction).toBe(false);
      conn.exec("BEGIN IMMEDIATE");
      expect(conn.isTransaction).toBe(true);
      conn.exec("ROLLBACK");
      const s = conn.prepare("SELECT active_branch() AS b, 9007199254740993 AS big");
      expect(s.columns().map((c) => c.name)).toEqual(["b", "big"]);
      expect(s.sourceSQL).toBe("SELECT active_branch() AS b, 9007199254740993 AS big");
      expect(s.get()).toEqual({ b: "ws-a", big: 9007199254740992 });
      s.setReadBigInts(true);
      expect(s.get()).toEqual({ b: "ws-a", big: 9007199254740993n });
      expect(conn.prepare("INSERT INTO t VALUES (9,'z')").columns()).toEqual([]);
      expect(conn.prepare("INSERT INTO t VALUES (9,'z')").run()).toEqual({ changes: 1, lastInsertRowid: 9 });
    } finally { conn.close(); }
  });

  it("opens read-only", () => {
    const { file } = fixture();
    const conn = doltliteAdapter.open(file, { readOnly: true });
    try {
      expect(conn.prepare("SELECT count(*) AS c FROM t").get()).toEqual({ c: 2 });
      expect(() => conn.exec("INSERT INTO t VALUES (9,'z')")).toThrow();
    } finally { conn.close(); }
  });
});

describe("Conn with the real driver: execution guard", () => {
  it("[T28] refuses every denied action and leaves the connection on its branch", () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      const denied: [string, string][] = [
        ["SELECT dolt_checkout('main')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT DOLT_CHECKOUT('main')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT /* x */ \"dolt_connect_branch\"('main')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT dolt_branch('-D', 'ws-a')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT CASE WHEN 1 THEN dolt_commit('-Am','x') END", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT dolt_cherry_pick('abc')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT dolt_config('user.name','x')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["SELECT dolt_reset('--hard')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["INSERT INTO dolt_nonlocal_tables VALUES ('t','main',NULL,'immediate')", "NOT_ALLOWED_IN_WORKSPACE"],
        ["DELETE FROM dolt_nonlocal_tables", "NOT_ALLOWED_IN_WORKSPACE"],
        ["DELETE FROM dolt_workspace_t", "NOT_ALLOWED_IN_WORKSPACE"],
        ["ATTACH 'other.db' AS o", "NOT_ALLOWED_IN_WORKSPACE"],
        ["DETACH o", "NOT_ALLOWED_IN_WORKSPACE"],
        ["PRAGMA query_only=0", "NOT_ALLOWED_IN_WORKSPACE"],
        ["PRAGMA main.busy_timeout = 1", "NOT_ALLOWED_IN_WORKSPACE"],
        ["PRAGMA trusted_schema(1)", "NOT_ALLOWED_IN_WORKSPACE"],
        ["EXPLAIN PRAGMA writable_schema=1", "NOT_ALLOWED_IN_WORKSPACE"],
        ["BEGIN", "TRANSACTION_CONTROL_NOT_ALLOWED"],
        ["BEGIN IMMEDIATE", "TRANSACTION_CONTROL_NOT_ALLOWED"],
        ["COMMIT", "TRANSACTION_CONTROL_NOT_ALLOWED"],
        ["ROLLBACK", "TRANSACTION_CONTROL_NOT_ALLOWED"],
        ["SAVEPOINT x", "TRANSACTION_CONTROL_NOT_ALLOWED"],
        ["RELEASE x", "TRANSACTION_CONTROL_NOT_ALLOWED"]
      ];
      for (const [sql, code] of denied) expect(refusal(conn, sql)?.code).toBe(code);
      // the refused pragmas were never applied
      expect(inspect.rows(file, "ws-a", "SELECT 1")).toHaveLength(1);
      const probe = conn.rawStatement("PRAGMA query_only").get() as Record<string, number>;
      expect(Object.values(probe)[0]).toBe(0);
      const bt = conn.rawStatement("PRAGMA busy_timeout").get() as Record<string, number>;
      expect(Object.values(bt)[0]).toBe(50);
      expect(inspect.branches(file).map((b) => b.name)).toEqual(["main", "ws-a"]);
    } finally { conn.close(); }
  });

  it("[T28] allows the read-only dolt_ functions, system table reads, ordinary SQL and triggers with BEGIN ... END", () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      const allowed = [
        "SELECT dolt_hashof('HEAD')", "SELECT dolt_hashof_table('t')", "SELECT dolt_hashof_db('WORKING')", "SELECT dolt_hashof_catalog()",
        "SELECT dolt_hashof_index('x')", "SELECT dolt_merge_base('main','ws-a')", "SELECT dolt_version()",
        "SELECT * FROM dolt_log", "SELECT * FROM dolt_status", "SELECT * FROM dolt_log('main..ws-a')", 'SELECT * FROM "dolt_diff_t"',
        "SELECT * FROM dolt_workspace_t", "SELECT count(*), json_extract('{}','$.a') FROM t", "SELECT active_branch()",
        "INSERT INTO t VALUES (7,'x')", "UPDATE t SET v='y'", "CREATE TABLE u(a)", "INSERT INTO dolt_ignore VALUES ('x%',1)",
        "INSERT INTO dolt_docs VALUES ('NOTES.md','x')", "PRAGMA user_version", "PRAGMA query_only", "PRAGMA table_info(t)",
        "PRAGMA foreign_keys=1", "CREATE TRIGGER trg AFTER INSERT ON t BEGIN UPDATE t SET v='a' WHERE id=new.id; SELECT 1; END;",
        "CREATE VIEW vv AS SELECT * FROM t"
      ];
      for (const sql of allowed) expect(refusal(conn, sql)).toBeUndefined();
    } finally { conn.close(); }
  });

  it("[T28] guard off: an internal statement may switch branches; a refused caller statement did not", async () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      expect(refusal(conn, "SELECT dolt_connect_branch('main')")?.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
      expect(await conn.scalar("SELECT active_branch()")).toBe("ws-a");
      await conn.run("SELECT dolt_connect_branch(?)", ["main"]);
      expect(await conn.scalar("SELECT active_branch()")).toBe("main");
    } finally { conn.close(); }
  });

  it("a standalone (unguarded) connection accepts what the guard refuses", async () => {
    const { file } = fixture();
    const conn = open(file, "ws-a", { guarded: false });
    try {
      const { stmt } = conn.prepareCaller("SELECT dolt_connect_branch('main')");
      stmt.get();
      expect(await conn.scalar("SELECT active_branch()")).toBe("main");
    } finally { conn.close(); }
  });

  it("restoreSettings undoes pragma changes made behind the guard's back", () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      conn.rawStatement("PRAGMA writable_schema=1").run();
      conn.rawStatement("PRAGMA query_only=1").run();
      conn.rawStatement("PRAGMA busy_timeout=1").run();
      conn.restoreSettings(false);
      const v = (name: string) => Object.values(conn.rawStatement(`PRAGMA ${name}`).get() as Record<string, number>)[0];
      expect([v("writable_schema"), v("query_only"), v("busy_timeout")]).toEqual([0, 0, 50]);
      conn.restoreSettings(true);
      expect(v("query_only")).toBe(1);
    } finally { conn.close(); }
  });

  it("statement counting uses the real sourceSQL, including trigger bodies and comments (T11)", () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      expect(isOnlyTrivia(conn.prepareCaller("SELECT 1").remainder)).toBe(true);
      expect(isOnlyTrivia(conn.prepareCaller("SELECT 1; -- done").remainder)).toBe(true);
      expect(isOnlyTrivia(conn.prepareCaller("SELECT 1; SELECT 2").remainder)).toBe(false);
      expect(isOnlyTrivia(conn.prepareCaller("/* c */ -- x\n SELECT 1;").remainder)).toBe(true);
      const trg = "CREATE TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET v='a' WHERE id=new.id; SELECT 1; END;";
      expect(conn.prepareCaller(trg).remainder).toBe("");
      expect(isOnlyTrivia(conn.prepareCaller(trg + " SELECT 2").remainder)).toBe(false);
    } finally { conn.close(); }
  });
});

describe("Conn with the real driver: committer, busy handling", () => {
  it("[T23] the committer is applied to commits made on the connection", async () => {
    const { file } = fixture();
    const conn = open(file, "ws-a", { committer: { name: "Agent One", email: "agent.one@example.invalid" } });
    try {
      await conn.run("INSERT INTO t VALUES (3,'x')");
      await conn.scalar("SELECT dolt_commit('-Am', ?)", ["by agent"]);
    } finally { conn.close(); }
    expect(inspect.rows(file, "ws-a", "SELECT committer, email FROM dolt_log LIMIT 1")).toEqual([{ committer: "Agent One", email: "agent.one@example.invalid" }]);
  });

  it("[T12] a busy BEGIN IMMEDIATE waits asynchronously (the event loop is never blocked for the whole timeout) and then fails with a retryable error", async () => {
    const { file } = fixture();
    const peer = openDb(file, "main");
    peer.exec("BEGIN IMMEDIATE");
    // A blocking implementation would stall the loop for the whole busyTimeoutMs; the native wait is a 50 ms slice (D33, C-8).
    // The thresholds leave a wide margin so CPU contention from parallel test processes cannot make this flaky.
    const timeoutMs = 1500;
    const conn = open(file, "ws-a", { busyTimeoutMs: timeoutMs });
    let ticks = 0;
    let last = Date.now();
    let maxGap = 0;
    const timer = setInterval(() => { ticks++; const now = Date.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 20);
    const t0 = Date.now();
    let err: (Error & { errcode?: number }) | undefined;
    try { await conn.beginImmediate(); } catch (e) { err = e as Error; }
    const elapsed = Date.now() - t0;
    clearInterval(timer);
    try {
      expect(err?.errcode).toBe(5);
      expect(elapsed >= timeoutMs - 100).toBe(true); // it really waited
      expect(ticks >= 3).toBe(true); // the loop ran while it waited
      expect(maxGap < timeoutMs * 0.6).toBe(true); // and was never blocked for anything near the whole timeout
    } finally { peer.exec("ROLLBACK"); peer.close(); conn.close(); }
  });

  it("[T12] a busy BEGIN IMMEDIATE succeeds once the peer releases within busyTimeoutMs", async () => {
    const { file } = fixture();
    const peer = openDb(file, "main");
    peer.exec("BEGIN IMMEDIATE");
    const conn = open(file, "ws-a", { busyTimeoutMs: 3000 });
    setTimeout(() => peer.exec("ROLLBACK"), 150);
    try {
      await conn.beginImmediate();
      expect(conn.isTransaction).toBe(true);
      conn.rollback();
    } finally { peer.close(); conn.close(); }
  });

  it("COMMIT waits with the full timeout and releases the lock", async () => {
    const { file } = fixture();
    const conn = open(file, "ws-a");
    try {
      await conn.beginImmediate();
      await conn.run("INSERT INTO t VALUES (4,'x')");
      await conn.commit();
      expect(conn.isTransaction).toBe(false);
      expect(inspect.rows(file, "ws-a", "SELECT count(*) AS c FROM t")).toEqual([{ c: 3 }]);
    } finally { conn.close(); }
  });
});
