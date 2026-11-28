import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { openDb, DatabaseSync } from "../support/driver.js";

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
const SEED = "INSERT INTO t VALUES (1,'base'),(2,'base');";
const scalar = (db: ReturnType<typeof openDb>, sql: string, ...p: unknown[]) =>
  Object.values((db.prepare(sql).get(...p) ?? {}) as Record<string, unknown>)[0];

function setup(extraOnWs: string, extraOnMain = "") {
  const dir = makeTempDir();
  const file = createDoltliteDb(dir, "g.db", { schema: SCHEMA, seed: SEED });
  const ws = openDb(file, "main");
  ws.prepare("SELECT dolt_branch('ws-a','main')").get();
  ws.close();
  const w = openDb(file, "ws-a");
  w.exec(extraOnWs);
  w.prepare("SELECT dolt_commit('-Am','ws work')").get();
  w.close();
  if (extraOnMain) {
    const m = openDb(file, "main");
    m.exec(extraOnMain);
    m.prepare("SELECT dolt_commit('-Am','main work')").get();
    m.close();
  }
  return file;
}

describe("[P01] GATE: dolt_merge('--no-ff','--no-commit') inside BEGIN IMMEDIATE", () => {
  for (const [label, onMain] of [
    ["fast-forwardable", ""],
    ["diverged", "INSERT INTO t VALUES (3,'main');"]
  ] as const) {
    it(`[P01] ${label}: HEAD unchanged, rows visible, add+commit gives a two-parent merge commit`, () => {
      const file = setup("INSERT INTO t VALUES (10,'ws');", onMain);
      const m = openDb(file, "main");
      try {
        const headBefore = scalar(m, "SELECT dolt_hashof('HEAD')");
        m.exec("BEGIN IMMEDIATE");
        m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a");
        expect(m.inTransaction).toBe(true);
        expect(scalar(m, "SELECT dolt_hashof('HEAD')")).toBe(headBefore);
        expect(scalar(m, "SELECT count(*) FROM t WHERE id = 10")).toBe(1);
        m.prepare("SELECT dolt_add('-A')").get();
        const hash = scalar(m, "SELECT dolt_commit('-m', ?)", "Merge ws-a into main");
        expect(String(hash)).toMatch(/^[0-9a-f]{40}$/);
        m.exec("COMMIT");
        expect(scalar(m, "SELECT dolt_hashof('HEAD')")).toBe(hash);
        const parents = m.prepare("SELECT parent_hash FROM dolt_commit_ancestors WHERE commit_hash = ? ORDER BY parent_index").all(hash);
        expect(parents).toHaveLength(2);
        expect(m.prepare("SELECT count(*) c FROM t").get()).toEqual({ c: onMain ? 4 : 3 });
      } finally {
        m.close();
      }
    });
  }
});

describe("[P02] GATE: authorizer support", () => {
  it("[P02] DatabaseSync exposes setAuthorizer", () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "a.db", { schema: SCHEMA });
    const db = openDb(file, "main");
    try {
      expect(typeof (db as unknown as { setAuthorizer?: unknown }).setAuthorizer).toBe("function");
    } finally {
      db.close();
    }
  });
});

describe("[P03] GATE: BEGIN IMMEDIATE takes the write lock at once", () => {
  it("[P03] a write on another connection (other branch, same file) fails busy immediately", () => {
    const file = setup("INSERT INTO t VALUES (10,'ws');");
    const a = openDb(file, "main");
    const b = new DatabaseSync(`${file}@ws-a`);
    b.exec("PRAGMA busy_timeout = 20");
    try {
      a.exec("BEGIN IMMEDIATE");
      const start = Date.now();
      let err: { errcode?: number; message?: string } | undefined;
      try {
        b.exec("INSERT INTO t VALUES (11,'peer')");
      } catch (e) {
        err = e as { errcode?: number };
      }
      expect(err).toBeDefined();
      expect(err?.errcode).toBe(5);
      expect(Date.now() - start).toBeLessThan(1000);
      a.exec("ROLLBACK");
      b.exec("INSERT INTO t VALUES (11,'peer')"); // works after release
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("[P04] GATE: ROLLBACK of a prepared conflicting merge changes nothing", () => {
  it("[P04] source HEAD and working set unchanged, no violations or conflicts remain", () => {
    const file = setup("UPDATE t SET v='ws' WHERE id=1;", "UPDATE t SET v='main' WHERE id=1;");
    const m = openDb(file, "main");
    try {
      const head = scalar(m, "SELECT dolt_hashof('HEAD')");
      const working = scalar(m, "SELECT dolt_hashof_db('WORKING')");
      m.exec("BEGIN IMMEDIATE");
      let msg = "";
      try {
        m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a");
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("conflict");
      expect(m.inTransaction).toBe(true);
      expect(scalar(m, "SELECT count(*) FROM dolt_conflicts")).toBe(1);
      m.exec("ROLLBACK");
      expect(scalar(m, "SELECT dolt_hashof('HEAD')")).toBe(head);
      expect(scalar(m, "SELECT dolt_hashof_db('WORKING')")).toBe(working);
      expect(scalar(m, "SELECT count(*) FROM dolt_conflicts")).toBe(0);
      expect(scalar(m, "SELECT count(*) FROM dolt_constraint_violations")).toBe(0);
      expect(scalar(m, "SELECT dirty FROM dolt_branches WHERE name='main'")).toBe(0);
      expect(m.prepare("SELECT v FROM t WHERE id=1").get()).toEqual({ v: "main" });
    } finally {
      m.close();
    }
  });
});
