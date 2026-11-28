import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";
import { toJsonValue } from "../../src/internal/json.js";
import type { WorkspaceOptions } from "../../src/types.js";

type Err = Error & { code?: string; errcode?: number; instanceId?: string; retryable?: boolean };

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

async function attached(options: WorkspaceOptions = {}, schema?: string, seed?: string) {
  const { file } = fixture({ noBranch: true, ...(schema ? { schema } : {}), ...(seed ? { seed } : {}) });
  const ws = newWs(options);
  await ws.attachInstance("a", file);
  return { ws, file };
}

async function thrown(p: Promise<unknown>): Promise<Err> {
  try { await p; } catch (e) { return e as Err; }
  throw new Error("expected the call to throw");
}

describe("queryInstance (D9, D26, T18, T27)", () => {
  it("returns native rows and reads under query_only", async () => {
    const { ws } = await attached();
    expect(await ws.queryInstance("a", "SELECT id, v FROM t ORDER BY id")).toEqual([{ id: 1, v: "base" }, { id: 2, v: "base" }]);
    expect(await ws.queryInstance("a", "SELECT v FROM t WHERE id = ?", [2])).toEqual([{ v: "base" }]);
    expect(await ws.getInstance("a").query("SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]);
  });

  it("[T18][T27] refuses writes with 'attempt to write a readonly database', and query_only is off again afterwards, also after an error", async () => {
    const { ws, file } = await attached();
    const e1 = await thrown(ws.queryInstance("a", "INSERT INTO t VALUES (9,'x')"));
    expect(e1.message).toContain("attempt to write a readonly database");
    expect(e1.instanceId).toBe("a");
    expect(e1.retryable).toBe(false);
    const e2 = await thrown(ws.queryInstance("a", "SELECT * FROM no_such_table"));
    expect(e2.message).toContain("no such table: no_such_table");
    expect(e2.errcode).toBe(1);
    await ws.executeInstance("a", "INSERT INTO t VALUES (9,'ok')"); // would fail if query_only stayed on
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT count(*) AS c FROM t WHERE id = 9")).toEqual([{ c: 1 }]);
  });

  it("[T27] query_only also blocks every dolt_* write on a standalone instance (no guard there)", async () => {
    const { file } = fixture({ noBranch: true });
    const { DoltLiteInstance } = await import("../../src/instance.js");
    const { doltliteAdapter } = await import("../../src/adapter/doltlite-adapter.js");
    const inst = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    onCleanup(() => inst.close());
    for (const sql of ["SELECT dolt_commit('-Am','x','--allow-empty')", "SELECT dolt_branch('qq')", "SELECT dolt_add('-A')", "SELECT dolt_tag('tt')", "SELECT dolt_gc()"]) {
      expect((await thrown(inst.query(sql))).message).toContain("attempt to write a readonly database");
    }
  });

  it("accepts exactly one statement", async () => {
    const { ws } = await attached();
    for (const sql of ["SELECT 1; SELECT 2", "SELECT 1; /* c */ SELECT 2", "SELECT 1; DELETE FROM t"]) {
      expect((await thrown(ws.queryInstance("a", sql))).code).toBe("INVALID_ARGUMENT");
    }
    // the escape D26 describes: the guard refuses the pragma before anything runs
    expect((await thrown(ws.queryInstance("a", "PRAGMA query_only=0; DELETE FROM t"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await ws.queryInstance("a", "SELECT 1 AS one;  -- trailing")).toEqual([{ one: 1 }]);
    expect(await ws.queryInstance("a", "/* lead */ SELECT 2 AS two")).toEqual([{ two: 2 }]);
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t")).toEqual([{ c: 2 }]); // the DELETE never ran
  });

  it("validates its arguments", async () => {
    const { ws } = await attached();
    expect((await thrown(ws.queryInstance("a", ""))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.queryInstance("a", "  -- nothing\n ; "))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.queryInstance("a", 5 as unknown as string))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.queryInstance("a", "SELECT ?", "x" as unknown as unknown[]))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.queryInstance("zzz", "SELECT 1"))).code).toBe("INVALID_ARGUMENT");
  });

  it("returns integers as numbers when safe and bigint otherwise, and BLOBs as Uint8Array (D31, T35)", async () => {
    const { ws } = await attached({}, "CREATE TABLE b(id INTEGER PRIMARY KEY, n INTEGER, img BLOB);", "SELECT 1;");
    await ws.executeInstance("a", "INSERT INTO b VALUES (?, ?, ?)", [1, 9007199254740993n, new Uint8Array([0, 1, 2, 255])]);
    await ws.executeInstance("a", "INSERT INTO b VALUES (2, 5, NULL)");
    const rows = (await ws.queryInstance("a", "SELECT id, n, img FROM b ORDER BY id")) as Record<string, unknown>[];
    expect(rows[0]?.id).toBe(1);
    expect(rows[0]?.n).toBe(9007199254740993n);
    expect(rows[0]?.img instanceof Uint8Array).toBe(true);
    expect(rows[1]?.n).toBe(5);
    expect(rows[1]?.img).toBe(null);
    const json = toJsonValue(rows) as Record<string, unknown>[];
    expect(json[0]).toEqual({ id: 1, n: "9007199254740993", img: { $base64: "AAEC/w==" } });
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });
});

describe("executeInstance (D13, D34)", () => {
  it("runs a single statement with parameters and reports changes and lastInsertRowid", async () => {
    const { ws, file } = await attached();
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [5, "five"])).toEqual({ changes: 1, lastInsertRowid: 5 });
    expect(await ws.executeInstance("a", "UPDATE t SET v = 'x' WHERE id > ?", [1])).toMatchObject({ changes: 2 });
    expect(await ws.executeInstance("a", "DELETE FROM t WHERE id = 99")).toMatchObject({ changes: 0 });
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT id, v FROM t ORDER BY id")).toEqual([{ id: 1, v: "base" }, { id: 2, v: "x" }, { id: 5, v: "x" }]);
    expect(await ws.getInstance("a").execute("INSERT INTO t VALUES (6,'six')")).toEqual({ changes: 1, lastInsertRowid: 6 });
  });

  it("detects statements that return rows from the column list and returns native rows", async () => {
    const { ws } = await attached();
    const sel = await ws.executeInstance("a", "SELECT id, v FROM t WHERE id = ?", [2]);
    expect(sel.rows).toEqual([{ id: 2, v: "base" }]);
    expect(sel.changes).toBe(0);
    const ret = await ws.executeInstance("a", "INSERT INTO t VALUES (7, 'seven') RETURNING id, v");
    expect(ret.rows).toEqual([{ id: 7, v: "seven" }]);
    expect(ret.changes).toBe(1);
    expect(ret.lastInsertRowid).toBe(7);
    expect("rows" in (await ws.executeInstance("a", "DELETE FROM t WHERE id = 7"))).toBe(false);
  });

  it("[T11] runs several statements atomically without rows; changes comes from total_changes", async () => {
    const { ws, file } = await attached();
    const r = await ws.executeInstance("a", "INSERT INTO t VALUES (10,'a'); INSERT INTO t VALUES (11,'b'); UPDATE t SET v = 'z' WHERE id >= 10; SELECT 1;");
    expect(r).toEqual({ changes: 4, lastInsertRowid: 11 });
    expect("rows" in r).toBe(false);
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT v FROM t WHERE id >= 10")).toEqual([{ v: "z" }, { v: "z" }]);
  });

  it("rolls back the whole string when a statement fails, and leaves no transaction open", async () => {
    const { ws, file } = await attached();
    const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (20,'ok'); INSERT INTO t VALUES (21, NULL); INSERT INTO t VALUES (22,'never')"));
    expect(e.message).toContain("NOT NULL");
    expect(e.instanceId).toBe("a");
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT count(*) AS c FROM t WHERE id >= 20")).toEqual([{ c: 0 }]);
    expect(ws.getInstance("a").connection().isTransaction).toBe(false);
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (23,'after')")).toMatchObject({ changes: 1 });
  });

  it("[T28] a refused later statement rolls back the earlier ones", async () => {
    const { ws, file } = await attached();
    const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (30,'x'); SELECT dolt_commit('-Am','sneaky')"));
    expect(e.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(inspect.rows(file, ws.sandboxBranchName, "SELECT count(*) AS c FROM t WHERE id = 30")).toEqual([{ c: 0 }]);
    expect(inspect.log(file, `main..${ws.sandboxBranchName}`).length).toBe(0);
  });

  it("[T11] accepts CREATE TRIGGER ... BEGIN ... END, alone and inside a multi-statement call, and the trigger works", async () => {
    const { ws } = await attached({}, "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE audit(n INTEGER);", "SELECT 1;");
    await ws.executeInstance("a", "CREATE TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO audit VALUES (new.id); UPDATE audit SET n = n + 1000 WHERE n = new.id; END;");
    await ws.executeInstance("a", "CREATE TRIGGER trg2 AFTER DELETE ON t BEGIN INSERT INTO audit VALUES (-old.id); END; INSERT INTO t VALUES (1, 'x')");
    expect(await ws.queryInstance("a", "SELECT n FROM audit")).toEqual([{ n: 1001 }]);
    await ws.executeInstance("a", "DELETE FROM t WHERE id = 1");
    expect(await ws.queryInstance("a", "SELECT n FROM audit ORDER BY n")).toEqual([{ n: -1 }, { n: 1001 }]);
  });

  it("refuses parameters for several statements, non-array params and empty input", async () => {
    const { ws } = await attached();
    expect((await thrown(ws.executeInstance("a", "SELECT ?; SELECT 2", [1]))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.executeInstance("a", "SELECT 1", 7 as unknown as unknown[]))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.executeInstance("a", "  "))).code).toBe("INVALID_ARGUMENT");
    expect(ws.getInstance("a").connection().isTransaction).toBe(false);
  });

  it("passes the raw DoltLite error through with instanceId and retryable attached", async () => {
    const { ws } = await attached();
    const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (1, 'duplicate key')"));
    expect(e.message).toContain("UNIQUE constraint failed");
    expect((e.errcode ?? 0) & 0xff).toBe(19); // SQLITE_CONSTRAINT (the extended code, 1555, is exposed in errcode)
    expect(e.instanceId).toBe("a");
    expect(e.retryable).toBe(false);
  });

  it("[T12] a busy write fails with retryable: true after busyTimeoutMs; the call can be repeated once the peer is gone", async () => {
    const { ws, file } = await attached({ busyTimeoutMs: 300 });
    const peer = openDb(file, "main");
    peer.exec("BEGIN IMMEDIATE");
    const t0 = Date.now();
    const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (40,'busy')"));
    expect(Date.now() - t0 >= 250).toBe(true);
    expect(e.retryable).toBe(true);
    expect(e.errcode).toBe(5);
    peer.exec("ROLLBACK");
    peer.close();
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (40,'now')")).toMatchObject({ changes: 1 });
  });
});

describe("the execution guard through the library (T28, D26, D39)", () => {
  const denied: [string, string][] = [
    ["SELECT dolt_checkout('main')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT DOLT_CHECKOUT('main')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_connect_branch('main')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_branch('-D', 'other')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_commit('-Am', 'x')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_cherry_pick('x')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_add('-A')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_reset('--hard')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["SELECT dolt_config('user.name', 'evil')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["INSERT INTO dolt_nonlocal_tables VALUES ('t','main',NULL,'immediate')", "NOT_ALLOWED_IN_WORKSPACE"],
    ["DELETE FROM dolt_workspace_t", "NOT_ALLOWED_IN_WORKSPACE"],
    ["ATTACH 'x.db' AS x", "NOT_ALLOWED_IN_WORKSPACE"],
    ["PRAGMA query_only=0", "NOT_ALLOWED_IN_WORKSPACE"],
    ["PRAGMA writable_schema=1", "NOT_ALLOWED_IN_WORKSPACE"],
    ["VACUUM", "NOT_ALLOWED_IN_WORKSPACE"],
    ["VACUUM INTO 'escaped-copy.db'", "NOT_ALLOWED_IN_WORKSPACE"],
    ["BEGIN", "TRANSACTION_CONTROL_NOT_ALLOWED"],
    ["SAVEPOINT x", "TRANSACTION_CONTROL_NOT_ALLOWED"],
    ["COMMIT", "TRANSACTION_CONTROL_NOT_ALLOWED"]
  ];

  it("refuses every escape attempt through executeInstance, queryInstance and getInstance(id).execute, and changes nothing", async () => {
    const { ws, file } = await attached();
    const before = { branches: inspect.branches(file), main: inspect.branchHead(file, "main"), sandbox: inspect.branchHead(file, ws.sandboxBranchName), dirty: inspect.isDirty(file, ws.sandboxBranchName) };
    for (const [sql, code] of denied) {
      expect((await thrown(ws.executeInstance("a", sql))).code).toBe(code);
      expect((await thrown(ws.queryInstance("a", sql))).code).toBe(code);
      expect((await thrown(ws.getInstance("a").execute(sql))).code).toBe(code);
    }
    expect((await thrown(ws.getInstance("a").query("SELECT dolt_checkout('main')"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await ws.queryInstance("a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
    expect(await ws.queryInstance("a", "PRAGMA query_only")).toEqual([{ query_only: 1 }]); // a query runs under query_only
    expect(await ws.executeInstance("a", "SELECT 1 AS one")).toMatchObject({ rows: [{ one: 1 }] });
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (500,'still writable')")).toMatchObject({ changes: 1 });
    await ws.executeInstance("a", "DELETE FROM t WHERE id = 500");
    expect({ branches: inspect.branches(file), main: inspect.branchHead(file, "main"), sandbox: inspect.branchHead(file, ws.sandboxBranchName), dirty: inspect.isDirty(file, ws.sandboxBranchName) }).toEqual(before);
  });

  it("allows the read-only dolt_ functions, system table reads, dolt_ignore/dolt_docs writes and pragma reads", async () => {
    const { ws } = await attached();
    expect(((await ws.queryInstance("a", "SELECT dolt_hashof('HEAD') AS h")) as { h: string }[])[0]?.h.length).toBe(40);
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM dolt_log")).toEqual([{ c: 2 }]);
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM dolt_status")).toEqual([{ c: 0 }]);
    expect(await ws.queryInstance("a", "SELECT dolt_version() IS NOT NULL AS v")).toEqual([{ v: 1 }]);
    await ws.executeInstance("a", "INSERT INTO dolt_ignore VALUES ('tmp_%', 1)");
    await ws.executeInstance("a", "INSERT INTO dolt_docs VALUES ('NOTES.md', 'x')");
    expect(await ws.queryInstance("a", "SELECT pattern FROM dolt_ignore")).toEqual([{ pattern: "tmp_%" }]);
    expect(await ws.queryInstance("a", "PRAGMA user_version")).toEqual([{ user_version: 0 }]);
  });

  it("puts a connection that left the sandbox branch back and throws (D26)", async () => {
    const { ws } = await attached();
    const conn = ws.getInstance("a").connection();
    await conn.enqueue(() => conn.run("SELECT dolt_connect_branch(?)", ["main"])); // simulate a guard bypass
    const e = await thrown(ws.executeInstance("a", "SELECT 1"));
    expect(e.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(e.message).toContain("left its sandbox branch");
    expect(await ws.queryInstance("a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
    expect(ws.getInstance("a").connection()).not.toBe(conn);
  });

  it("a LibraryError carries the instance id", async () => {
    const { ws } = await attached();
    const e = (await thrown(ws.executeInstance("a", "SELECT dolt_checkout('main')"))) as unknown as LibraryError;
    expect(e.instanceId).toBe("a");
  });
});
