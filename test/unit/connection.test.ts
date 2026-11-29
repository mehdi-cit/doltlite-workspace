import { describe, it, expect } from "../support/t.js";
import { FakeDriver, dbError } from "../support/fake-driver.js";
import { Conn, type ConnOptions } from "../../src/internal/connection.js";
import { LibraryError } from "../../src/errors.js";
import { VERIFIED_DRIVER_VERSION } from "../../src/internal/guard.js";
import type { Clock } from "../../src/internal/busy.js";

function clock(): Clock & { slept: number[] } {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } };
}

function open(driver: FakeDriver, extra: Partial<ConnOptions> = {}): Conn {
  return Conn.open({ adapter: driver, filePath: "/data/a@b.db", branch: "ws-feature/x@y", busyTimeoutMs: 5000, guarded: true, ...extra });
}

const explainOf = (fnName: string) => (sql: string) =>
  sql.startsWith("EXPLAIN") && sql.includes(fnName) && !sql.includes("dolt_hashof('HEAD')") ? [{ opcode: "Function", p4: `${fnName}(1)` }] : undefined;

describe("Conn open", () => {
  it("opens <file>@<branch> from separate fields, sets the busy slice and the committer (trap 21)", () => {
    const d = new FakeDriver();
    const c = open(d, { committer: { name: "Agent One", email: "a@example.invalid" } });
    expect(d.opened[0]?.target).toBe("/data/a@b.db@ws-feature/x@y");
    expect(d.calls.find((x) => x.sql.startsWith("PRAGMA busy_timeout"))?.sql).toBe("PRAGMA busy_timeout = 100");
    expect(d.calls.filter((x) => x.sql.includes("dolt_config")).map((x) => [x.sql, x.params])).toEqual([
      ["SELECT dolt_config('user.name', ?)", ["Agent One"]],
      ["SELECT dolt_config('user.email', ?)", ["a@example.invalid"]]
    ]);
    c.close();
  });

  it("applies only the name when no email is given, and nothing when no committer", () => {
    const d = new FakeDriver();
    open(d, { committer: { name: "N" } });
    expect(d.sqls.filter((s) => s.includes("dolt_config"))).toHaveLength(1);
    const d2 = new FakeDriver();
    open(d2);
    expect(d2.sqls.filter((s) => s.includes("dolt_config"))).toHaveLength(0);
  });

  it("uses a short busy slice for small timeouts and passes readOnly to the adapter, without a committer", () => {
    const d = new FakeDriver();
    open(d, { busyTimeoutMs: 40, readOnly: true, guarded: false, committer: { name: "N" } });
    expect(d.sqls).toContain("PRAGMA busy_timeout = 40");
    expect(d.opened[0]?.options).toEqual({ readOnly: true });
    expect(d.sqls.some((s) => s.includes("dolt_config"))).toBe(false);
  });

  it("validates busyTimeoutMs before opening anything", () => {
    const d = new FakeDriver();
    expect(() => open(d, { busyTimeoutMs: -5 })).toThrow();
    expect(() => open(d, { busyTimeoutMs: 1.5 })).toThrow();
    expect(d.opened).toHaveLength(0);
  });

  it("throws UNSUPPORTED_DRIVER with an actionable message, and closes the connection, when the driver fails the guard self-test", () => {
    const d = new FakeDriver((sql) => {
      if (sql === "SELECT dolt_version()") return [{ "dolt_version()": "9.9.9-future" }];
      return sql.startsWith("EXPLAIN") ? [{ opcode: "Init", p4: null }] : undefined;
    });
    let err: LibraryError | undefined;
    try { open(d); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("UNSUPPORTED_DRIVER");
    expect(err?.message).toContain("DoltLite 9.9.9-future");
    expect(err?.message).toContain("SELECT dolt_checkout('main')");
    expect(err?.message).toContain(`verified with @dolthub/doltlite ${VERIFIED_DRIVER_VERSION}`);
    expect(err?.message).toContain("npm run test:probes");
    expect(d.connections[0]?.closed).toBe(true);
  });

  it("the self-test runs once per driver, and a failure is not remembered (a fixed installation works without a restart)", () => {
    const d = new FakeDriver();
    open(d);
    const probes = () => d.prepared.filter((s) => s.startsWith("EXPLAIN")).length;
    const first = probes();
    expect(first >= 10).toBe(true);
    open(d);
    expect(probes()).toBe(first);
    let broken = true;
    const flaky = new FakeDriver((sql) => (broken && sql.startsWith("EXPLAIN") ? [{ opcode: "Init", p4: null }] : undefined));
    expect(() => open(flaky)).toThrow();
    broken = false;
    expect(open(flaky).isClosed).toBe(false);
  });

  it("closes the connection and rethrows when setup fails", () => {
    const d = new FakeDriver((sql) => { if (sql.startsWith("PRAGMA busy_timeout")) throw new Error("setup failed"); return undefined; });
    expect(() => open(d)).toThrow("setup failed");
    expect(d.connections[0]?.closed).toBe(true);
  });

  it("an unguarded (standalone) connection runs no capability check", () => {
    const d = new FakeDriver();
    open(d, { guarded: false });
    expect(d.sqls.some((s) => s.startsWith("EXPLAIN"))).toBe(false);
  });
});

describe("Conn caller SQL and the guard", () => {
  it("vets a guarded statement through EXPLAIN of its own source text and returns the remainder", () => {
    const d = new FakeDriver();
    const c = open(d);
    const r = c.prepareCaller("SELECT 1; SELECT 2");
    expect(r.sourceSQL).toBe("SELECT 1;");
    expect(r.remainder).toBe(" SELECT 2");
    expect(d.prepared).toContain("EXPLAIN SELECT 1;");
  });

  it("refuses a guarded dolt_checkout with NOT_ALLOWED_IN_WORKSPACE", () => {
    const d = new FakeDriver(explainOf("dolt_checkout"));
    const c = open(d);
    let err: LibraryError | undefined;
    try { c.prepareCaller("SELECT dolt_checkout('main')"); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(err?.message).toContain("dolt_checkout");
  });

  it("refuses transaction control with its own code", () => {
    const d = new FakeDriver((sql) => (sql === "EXPLAIN BEGIN" ? [{ opcode: "AutoCommit", p4: null }] : undefined));
    const c = open(d);
    let err: LibraryError | undefined;
    try { c.prepareCaller("BEGIN"); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("TRANSACTION_CONTROL_NOT_ALLOWED");
  });

  it("checks pragmas lexically BEFORE preparing anything (prepare would apply the assignment)", () => {
    const d = new FakeDriver();
    const c = open(d);
    const before = d.prepared.length;
    let err: LibraryError | undefined;
    try { c.prepareCaller("EXPLAIN /* x */ PRAGMA query_only = 0"); } catch (e) { err = e as LibraryError; }
    expect(err?.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(d.prepared.length).toBe(before);
    expect(() => c.prepareCaller("PRAGMA")).toThrow();
    expect(d.prepared.length).toBe(before);
    c.prepareCaller("PRAGMA query_only");
  });

  it("a standalone connection has no guard: everything is prepared and no EXPLAIN runs", () => {
    const d = new FakeDriver(explainOf("dolt_checkout"));
    const c = open(d, { guarded: false });
    const r = c.prepareCaller("SELECT dolt_checkout('main')");
    expect(r.sourceSQL).toBe("SELECT dolt_checkout('main')");
    c.prepareCaller("PRAGMA query_only=0");
    expect(d.prepared.some((s) => s.startsWith("EXPLAIN"))).toBe(false);
  });

  it("remainder falls back when the driver's sourceSQL has leading comments stripped", () => {
    const d = new FakeDriver();
    const c = open(d, { guarded: false });
    // the fake reports "SELECT 1;" even though the input has a leading comment
    const r = c.prepareCaller("/* c */ SELECT 1; SELECT 2");
    expect(r.remainder).toBe(" SELECT 2");
  });

  it("never caches caller statements, but caches internal ones", async () => {
    const d = new FakeDriver();
    const c = open(d);
    c.prepareCaller("SELECT 7");
    c.prepareCaller("SELECT 7");
    expect(d.prepared.filter((s) => s === "SELECT 7")).toHaveLength(2);
    await c.all("SELECT 8");
    await c.all("SELECT 8");
    expect(d.prepared.filter((s) => s === "SELECT 8")).toHaveLength(1);
  });

  it("rawStatement prepares without any vetting", () => {
    const d = new FakeDriver();
    const c = open(d);
    c.rawStatement("SELECT 1");
    expect(d.prepared).toContain("SELECT 1");
  });
});

describe("Conn internal helpers", () => {
  it("normalizes bigint cells and offers get and scalar", async () => {
    const d = new FakeDriver((sql) => (sql === "SELECT x" ? [{ a: 5n, b: 2n ** 60n }] : undefined));
    const c = open(d);
    expect(await c.all("SELECT x")).toEqual([{ a: 5, b: 2n ** 60n }]);
    expect(await c.get("SELECT x")).toEqual({ a: 5, b: 2n ** 60n });
    expect(await c.scalar("SELECT x")).toBe(5);
    expect(await c.get("SELECT none")).toBeUndefined();
    expect(await c.scalar("SELECT none")).toBeUndefined();
  });

  it("binds parameters for run", async () => {
    const d = new FakeDriver();
    const c = open(d);
    await c.run("INSERT INTO t VALUES (?, ?)", [1, "x"]);
    expect(d.calls.filter((x) => x.kind === "run").at(-1)?.params).toEqual([1, "x"]);
  });

  it("retries a busy read outside a transaction, asynchronously", async () => {
    let n = 0;
    const d = new FakeDriver((sql) => { if (sql === "SELECT busy" && ++n < 3) throw dbError(5, "database is locked"); return n >= 3 && sql === "SELECT busy" ? [{ v: 1 }] : undefined; });
    const clk = clock();
    const c = open(d, { clock: clk });
    expect(await c.scalar("SELECT busy")).toBe(1);
    expect(clk.slept).toEqual([5, 10]);
  });

  it("does not retry inside a transaction and reports the busy error", async () => {
    const d = new FakeDriver((sql) => { if (sql === "SELECT busy") throw dbError(5, "database is locked"); return undefined; });
    const clk = clock();
    const c = open(d, { clock: clk });
    await c.beginImmediate();
    expect(c.isTransaction).toBe(true);
    await expect(c.all("SELECT busy")).rejects.toThrow("database is locked");
    expect(clk.slept).toEqual([]);
    c.rollback();
    expect(c.isTransaction).toBe(false);
  });

  it("beginImmediate retries busy errors until the lock is free, then gives up with a retryable error", async () => {
    let n = 0;
    const d = new FakeDriver((sql) => { if (sql === "BEGIN IMMEDIATE" && ++n < 3) throw dbError(5, "database is locked"); return undefined; });
    const c = open(d, { clock: clock() });
    await c.beginImmediate();
    expect(n).toBe(3);
    c.rollback();
    const d2 = new FakeDriver((sql) => { if (sql === "BEGIN IMMEDIATE") throw dbError(5, "database is locked"); return undefined; });
    const c2 = open(d2, { clock: clock(), busyTimeoutMs: 200 });
    await expect(c2.beginImmediate()).rejects.toMatchObject({ errcode: 5 });
  });

  it("COMMIT raises the native timeout to the full value for that statement only, also when COMMIT fails", async () => {
    const d = new FakeDriver();
    const c = open(d);
    await c.beginImmediate();
    await c.commit();
    const sqls = d.sqls.slice(d.sqls.indexOf("BEGIN IMMEDIATE"));
    expect(sqls).toEqual(["BEGIN IMMEDIATE", "PRAGMA busy_timeout = 5000", "COMMIT", "PRAGMA busy_timeout = 100"]);
    const d2 = new FakeDriver((sql) => { if (sql === "COMMIT") throw dbError(5, "database is locked"); return undefined; });
    const c2 = open(d2);
    await expect(c2.commit()).rejects.toThrow();
    expect(d2.sqls.at(-1)).toBe("PRAGMA busy_timeout = 100");
  });

  it("rollback does nothing when no transaction is open", () => {
    const d = new FakeDriver();
    const c = open(d);
    c.rollback();
    expect(d.sqls).not.toContain("ROLLBACK");
  });

  it("restoreSettings puts back query_only, busy slice and the baseline pragmas (guarded)", () => {
    const d = new FakeDriver();
    const c = open(d);
    const start = d.sqls.length;
    c.restoreSettings(true);
    expect(d.sqls.slice(start)).toEqual(["PRAGMA query_only = 1", "PRAGMA busy_timeout = 100", "PRAGMA trusted_schema = 0", "PRAGMA writable_schema = 0", "PRAGMA foreign_keys = 0", "PRAGMA defer_foreign_keys = 0", "SELECT type, name FROM sqlite_temp_master WHERE type IN ('trigger', 'view', 'table')"]);
    const u = open(new FakeDriver(), { guarded: false });
    const d2 = new FakeDriver();
    const c2 = open(d2, { guarded: false });
    c2.restoreSettings(false);
    expect(d2.sqls.at(-1)).toBe("PRAGMA query_only = 0");
    u.close();
  });

  it("restoreSettings keeps a baseline of 1 if the connection started with it", () => {
    const d = new FakeDriver((sql) => (/^PRAGMA (trusted_schema|writable_schema|foreign_keys)$/.test(sql) ? [{ v: 1 }] : undefined));
    const c = open(d);
    c.restoreSettings(false);
    expect(d.sqls).toContain("PRAGMA foreign_keys = 1");
    expect(d.sqls).toContain("PRAGMA trusted_schema = 1");
    expect(d.sqls).toContain("PRAGMA writable_schema = 1");
  });

  it("exec runs library SQL and close is idempotent", async () => {
    const d = new FakeDriver();
    const c = open(d);
    await c.exec("CREATE TABLE x(a)");
    expect(d.sqls).toContain("CREATE TABLE x(a)");
    expect(c.isClosed).toBe(false);
    c.close();
    c.close();
    expect(c.isClosed).toBe(true);
  });

  it("enqueue runs jobs one at a time, a transaction job holds the queue across awaits", async () => {
    const d = new FakeDriver();
    const c = open(d);
    const log: string[] = [];
    const tx = c.enqueue(async () => { await c.beginImmediate(); log.push("tx-begin"); await Promise.resolve(); c.rollback(); log.push("tx-end"); });
    const read = c.enqueue(() => { log.push(`read tx=${c.isTransaction}`); });
    await Promise.all([tx, read]);
    expect(log).toEqual(["tx-begin", "tx-end", "read tx=false"]);
  });
});
