import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { openDb, DatabaseSync } from "../support/driver.js";
import { fixture, err, scalar, SCHEMA, SEED, type Row } from "../support/kit.js";
import { makeTempDir } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { createStockSqliteDb } from "../support/fixtures-stock.js";
import { observe } from "../support/observe.js";

const win = process.platform === "win32";

describe("[P13] read-only connection on another branch", () => {
  it("[P13] sees uncommitted rows, does not block a writer, and whether it blocks dolt_branch('-d')", () => {
    const { file } = fixture();
    const w = openDb(file, "ws-a");
    w.exec("INSERT INTO t VALUES (5,'uncommitted')");
    const ro = openDb(file, "ws-a", { readOnly: true });
    const m = openDb(file, "main");
    m.prepare("SELECT dolt_branch('ws-b','main')").get();
    try {
      expect(scalar(ro, "SELECT count(*) FROM t WHERE id=5")).toBe(1);
      // a writer is not blocked by the idle read-only connection
      const writeErr = err(() => w.exec("INSERT INTO t VALUES (6,'more')"));
      expect(writeErr).toBeUndefined();
      const dirtyDelete = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      ro.close();
      const roClean = openDb(file, "ws-b", { readOnly: true });
      const cleanDelete = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-b"));
      roClean.close();
      observe("P13", { platform: process.platform, readerSeesUncommitted: true, writerBlockedByReader: false, deleteDirtyBranchWithReader: dirtyDelete?.message ?? "deleted", deleteCleanBranchWithReader: cleanDelete?.message ?? "deleted" });
    } finally { w.close(); m.close(); try { ro.close(); } catch { /* already closed */ } }
  });

  it("[P13] a writer's COMMIT waits for an open read transaction on a read-only connection (up to its busy timeout)", () => {
    const { file } = fixture();
    const ro = openDb(file, "main", { readOnly: true });
    const w = openDb(file, "main");
    try {
      ro.exec("BEGIN");
      ro.prepare("SELECT count(*) FROM t").get();
      w.exec("BEGIN IMMEDIATE");
      w.exec("INSERT INTO t VALUES (30,'x')");
      const t0 = Date.now();
      const e = err(() => w.exec("COMMIT"));
      const ms = Date.now() - t0;
      if (w.inTransaction) w.exec("ROLLBACK");
      ro.exec("ROLLBACK");
      observe("P13b", { commitWithOpenReader: e?.message ?? "ok", ms });
    } finally { ro.close(); w.close(); }
  });
});

describe("[P14] engine and fresh files", () => {
  it("[P14] doltlite_engine() is prolly for DoltLite and orig for stock; fresh file has default branch main and an initial commit", () => {
    const dir = makeTempDir();
    const dl = createDoltliteDb(dir, "d.db", { schema: SCHEMA });
    const stockPath = createStockSqliteDb(dir, "s.db");
    const a = openDb(dl);
    const s = openDb(stockPath);
    try {
      expect(scalar(a, "SELECT doltlite_engine()")).toBe("prolly");
      expect(scalar(s, "SELECT doltlite_engine()")).toBe("orig");
      expect(scalar(a, "SELECT active_branch()")).toBe("main");
      expect(scalar(a, "SELECT dolt_default_branch()")).toBe("main");
      const msgs = (a.prepare("SELECT message FROM dolt_log ORDER BY date").all() as Row[]).map((r) => r.message);
      const stockErr = err(() => s.prepare("SELECT dolt_hashof('HEAD')").get());
      observe("P14", { logMessagesOfFreshFilePlusSeed: msgs, stockDoltCall: stockErr?.message });
      expect(msgs.length).toBe(2);
      expect(String(stockErr?.message)).toContain("not available on stock SQLite");
    } finally { a.close(); s.close(); }
  });

  it("[P14] opening a missing path through the driver creates a file (so the library must check existence itself)", () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "missing.db");
    const db = new DatabaseSync(missing);
    try {
      db.exec("PRAGMA user_version");
      db.close();
      observe("P14b", { fileExistsAfterOpenAndRead: fs.existsSync(missing) });
    } finally { try { db.close(); } catch { /* closed */ } }
  });
});

describe("[P15] committer identity", () => {
  it("[P15] dolt_config user.name/user.email are applied to commits and merge commits; other keys error", () => {
    const { file } = fixture({ onWs: "INSERT INTO t VALUES (10,'ws');", onMain: "INSERT INTO t VALUES (3,'main');" });
    const m = openDb(file, "main");
    try {
      m.prepare("SELECT dolt_config('user.name', ?)").get("Agent One");
      m.prepare("SELECT dolt_config('user.email', ?)").get("agent.one@example.invalid");
      m.exec("INSERT INTO t VALUES (40,'by agent')");
      m.prepare("SELECT dolt_commit('-Am', ?)").get("agent commit");
      m.exec("BEGIN IMMEDIATE");
      m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a");
      m.prepare("SELECT dolt_add('-A')").get();
      m.prepare("SELECT dolt_commit('-m', ?)").get("Merge ws-a into main");
      m.exec("COMMIT");
      const rows = m.prepare("SELECT message, committer, email FROM dolt_log LIMIT 2").all() as Row[];
      const bad = err(() => m.prepare("SELECT dolt_config('user.other', 'x')").get());
      observe("P15", { topTwoCommits: rows, badKey: bad?.message });
      expect(rows[0]).toEqual({ message: "Merge ws-a into main", committer: "Agent One", email: "agent.one@example.invalid" });
      expect(rows[1]).toEqual({ message: "agent commit", committer: "Agent One", email: "agent.one@example.invalid" });
      expect(bad).toBeDefined();
    } finally { m.close(); }
  });
});

describe("[P16] dolt_commit results and dolt_status", () => {
  it("[P16] hash on success, 0 for --skip-empty with nothing staged, dolt_status columns", () => {
    const { file } = fixture();
    const db = openDb(file, "ws-a");
    try {
      expect(scalar(db, "SELECT dolt_commit('-A','--skip-empty','-m',?)", "nothing")).toBe(0);
      db.exec("INSERT INTO t VALUES (50,'x'); CREATE TABLE brand_new(a)");
      const st = db.prepare("SELECT * FROM dolt_status ORDER BY table_name").all() as Row[];
      expect(Object.keys(st[0] ?? {})).toEqual(["table_name", "staged", "status"]);
      expect(st.map((r) => [r.table_name, r.staged, r.status])).toEqual([["brand_new", 0, "new table"], ["t", 0, "modified"]]);
      const h = scalar(db, "SELECT dolt_commit('-A','--skip-empty','-m',?)", "real");
      expect(String(h)).toMatch(/^[0-9a-f]{40}$/);
      const empty = err(() => db.prepare("SELECT dolt_commit('-m','x')").get());
      observe("P16", { statusRows: st, commitWithNothingStagedNoSkip: empty?.message });
    } finally { db.close(); }
  });
});

describe("[P17] peer-deleted branch", () => {
  it("[P17] writing on a connection whose branch a peer deleted fails naming the branch; dolt_connect_branch recovers", () => {
    const { file } = fixture();
    const a = openDb(file, "ws-a");
    const m = openDb(file, "main");
    try {
      m.prepare("SELECT dolt_branch('-D', ?)").get("ws-a");
      const readOk = err(() => a.prepare("SELECT count(*) FROM t").get());
      const writeErr = err(() => a.exec("INSERT INTO t VALUES (60,'x')"));
      expect(readOk).toBeUndefined();
      expect(String(writeErr?.message)).toContain("ws-a");
      a.prepare("SELECT dolt_connect_branch('main')").get();
      expect(scalar(a, "SELECT active_branch()")).toBe("main");
      observe("P17", { writeError: writeErr?.message });
    } finally { a.close(); m.close(); }
  });
});

describe("[P18] data_version (informational)", () => {
  it("[P18] whether PRAGMA data_version changes on a peer's commit, branch creation, or tag", () => {
    const { file } = fixture();
    const a = openDb(file, "main");
    const b = openDb(file, "ws-a");
    try {
      const v0 = scalar(a, "PRAGMA data_version");
      b.exec("INSERT INTO t VALUES (70,'peer')");
      const v1 = scalar(a, "PRAGMA data_version");
      b.prepare("SELECT dolt_commit('-Am','peer commit')").get();
      const v2 = scalar(a, "PRAGMA data_version");
      b.prepare("SELECT dolt_branch('peer-branch')").get();
      const v3 = scalar(a, "PRAGMA data_version");
      b.prepare("SELECT dolt_tag('peer-tag')").get();
      const v4 = scalar(a, "PRAGMA data_version");
      observe("P18", { initial: v0, afterPeerAutocommitWrite: v1, afterPeerDoltCommit: v2, afterPeerBranch: v3, afterPeerTag: v4 });
    } finally { a.close(); b.close(); }
  });
});

describe("[P19] query_only", () => {
  it("[P19] query_only refuses dolt_commit, dolt_branch, dolt_add and an INSERT with 'attempt to write a readonly database'", () => {
    const { file } = fixture();
    const db = openDb(file, "ws-a");
    try {
      db.exec("PRAGMA query_only=1");
      const msgs: Record<string, string | undefined> = {};
      for (const [k, sql] of [
        ["insert", "INSERT INTO t VALUES (80,'x')"], ["commit", "SELECT dolt_commit('-Am','x','--allow-empty')"],
        ["branch", "SELECT dolt_branch('qq')"], ["add", "SELECT dolt_add('-A')"], ["tag", "SELECT dolt_tag('qt')"],
        ["merge", "SELECT dolt_merge('main')"], ["reset", "SELECT dolt_reset('--hard')"]
      ] as const) {
        msgs[k] = err(() => db.prepare(sql).get())?.message;
        expect(msgs[k]).toContain("attempt to write a readonly database");
      }
      expect(scalar(db, "SELECT count(*) FROM t")).toBe(2);
      db.exec("PRAGMA query_only=0");
      expect(err(() => db.exec("INSERT INTO t VALUES (81,'ok')"))).toBeUndefined();
      observe("P19", msgs);
    } finally { db.close(); }
  });
});

describe("[P20] ignored tables", () => {
  it("[P20] a dolt_ignore'd table with content: dolt_status empty, dolt_hashof_db WORKING differs from HEAD", () => {
    const { file } = fixture();
    const db = openDb(file, "ws-a");
    try {
      db.exec("INSERT INTO dolt_ignore VALUES ('scratch_%', 1)");
      db.prepare("SELECT dolt_commit('-Am', ?)").get("ignore rule");
      expect(scalar(db, "SELECT dolt_hashof_db('WORKING')")).toBe(scalar(db, "SELECT dolt_hashof_db('HEAD')"));
      db.exec("CREATE TABLE scratch_a(id INTEGER PRIMARY KEY); INSERT INTO scratch_a VALUES (1)");
      expect(scalar(db, "SELECT count(*) FROM dolt_status")).toBe(0);
      expect(scalar(db, "SELECT dolt_hashof_db('WORKING')")).not.toBe(scalar(db, "SELECT dolt_hashof_db('HEAD')"));
      expect(scalar(db, "SELECT dolt_commit('-A','--skip-empty','-m',?)", "x")).toBe(0);
      observe("P20", { dirtyFlag: scalar(db, "SELECT dirty FROM dolt_branches WHERE name='ws-a'") });
    } finally { db.close(); }
  });
});

describe("[P21] per-row conflict resolution mechanics", () => {
  const conflict = { onWs: "UPDATE t SET v='ws' WHERE id=1; UPDATE t SET v='ws2' WHERE id=2;", onMain: "UPDATE t SET v='main' WHERE id=1; UPDATE t SET v='main2' WHERE id=2;" };

  it("[P21] DELETE from dolt_conflicts_<t> keeps ours; writing their values then deleting takes theirs; commit succeeds", () => {
    const { file } = fixture(conflict);
    const m = openDb(file, "main");
    try {
      m.exec("BEGIN IMMEDIATE");
      err(() => m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a"));
      const cols = (m.prepare("PRAGMA table_xinfo(dolt_conflicts_t)").all() as { name: string }[]).map((c) => c.name);
      const rows = m.prepare("SELECT * FROM dolt_conflicts_t ORDER BY base_id").all() as Row[];
      expect(rows).toHaveLength(2);
      const r1 = rows[0] as Row; const r2 = rows[1] as Row;
      // id 1: keep ours
      m.prepare("DELETE FROM dolt_conflicts_t WHERE dolt_conflict_id = ?").run(r1.dolt_conflict_id);
      // id 2: take theirs
      m.prepare("UPDATE t SET v = ? WHERE id = ?").run(r2.their_v, r2.base_id);
      m.prepare("DELETE FROM dolt_conflicts_t WHERE dolt_conflict_id = ?").run(r2.dolt_conflict_id);
      expect(scalar(m, "SELECT count(*) FROM dolt_conflicts")).toBe(0);
      m.prepare("SELECT dolt_add('-A')").get();
      m.prepare("SELECT dolt_commit('-m', ?)").get("Merge ws-a into main");
      m.exec("COMMIT");
      expect(m.prepare("SELECT id, v FROM t ORDER BY id").all()).toEqual([{ id: 1, v: "main" }, { id: 2, v: "ws2" }]);
      observe("P21", { conflictTableColumns: cols, firstConflictRow: { ...r1, dolt_conflict_id: "<bytes>" }, diffTypes: [r1.our_diff_type, r1.their_diff_type] });
    } finally { m.close(); }
  });

  it("[P21] one side removed: their_diff_type/our_diff_type values; keyless table; column-name collision gets a numeric suffix", () => {
    const dir = makeTempDir();
    const file = createDoltliteDb(dir, "c.db", {
      schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, diff_type TEXT); CREATE TABLE k(a TEXT, b TEXT);",
      seed: "INSERT INTO t VALUES (1,'base','x'); INSERT INTO k VALUES ('a','b');"
    });
    const m0 = openDb(file, "main");
    m0.prepare("SELECT dolt_branch('ws-a','main')").get();
    m0.exec("UPDATE t SET v='main' WHERE id=1; UPDATE k SET b='main'");
    m0.prepare("SELECT dolt_commit('-Am','main')").get();
    m0.close();
    const w = openDb(file, "ws-a");
    w.exec("DELETE FROM t WHERE id=1; UPDATE k SET b='ws'");
    w.prepare("SELECT dolt_commit('-Am','ws')").get();
    w.close();
    const m = openDb(file, "main");
    try {
      m.exec("BEGIN IMMEDIATE");
      const e = err(() => m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a"));
      const tcols = (m.prepare("PRAGMA table_xinfo(dolt_conflicts_t)").all() as { cid: number; name: string }[]).map((c) => c.name);
      const kcols = (m.prepare("PRAGMA table_xinfo(dolt_conflicts_k)").all() as { cid: number; name: string }[]).map((c) => c.name);
      const trow = m.prepare("SELECT * FROM dolt_conflicts_t").all() as Row[];
      const keyless = m.prepare("SELECT count(*) c FROM dolt_conflicts_k").get();
      observe("P21b", { mergeError: e?.message, conflictsTColumns: tcols, conflictsKColumns: kcols, removedRowDiffTypes: trow.map((r) => ({ our: r.our_diff_type, their: r.their_diff_type })), keylessConflicts: keyless });
      m.exec("ROLLBACK");
      expect(new Set(tcols).size).toBe(tcols.length); // names stay unique: a colliding user column gets a numeric suffix
      expect(tcols.some((c) => /_\d+$/.test(c))).toBe(true);
    } finally { m.close(); }
  });
});

describe("[P22] BLOB and integers above 2^53", () => {
  it("[P22] big-int reading returns bigint, BLOBs return Uint8Array, nothing lost", () => {
    const { file } = fixture({ schema: "CREATE TABLE b(id INTEGER PRIMARY KEY, n INTEGER, img BLOB);", seed: "SELECT 1;" });
    const db = openDb(file, "main");
    try {
      db.prepare("INSERT INTO b VALUES (?,?,?)").run(1, 9007199254740993n, new Uint8Array([0, 1, 2, 255]));
      const st = db.prepare("SELECT n, img, 5 AS small FROM b WHERE id = 1");
      const plain = st.get() as Row;
      st.setReadBigInts(true);
      const big = st.get() as Row;
      observe("P22", { plainNumberType: typeof plain.n, plainValue: String(plain.n), bigType: typeof big.n, bigValue: String(big.n), smallWithBigMode: typeof big.small, blobType: Object.prototype.toString.call(big.img), blobIsUint8Array: big.img instanceof Uint8Array });
      expect(typeof big.n).toBe("bigint");
      expect(big.n).toBe(9007199254740993n);
      expect(Array.from(big.img as Uint8Array)).toEqual([0, 1, 2, 255]);
      expect(typeof big.small).toBe("bigint"); // in big-int mode every integer is bigint; the library converts the safe ones
    } finally { db.close(); }
  });
});

describe("[P23] paths and branch names", () => {
  it("[P23] a Windows path containing a space and an '@', and branch names with '/' and '@', open the right file and branch", () => {
    const base = makeTempDir();
    const dir = path.join(base, "my dir @v2");
    fs.mkdirSync(dir);
    const file = createDoltliteDb(dir, "we@ird name.db", { schema: SCHEMA, seed: SEED });
    const m = openDb(file, "main");
    m.prepare("SELECT dolt_branch(?, 'main')").get("ws-feature/x@y");
    m.prepare("SELECT dolt_branch(?, 'main')").get("ws-plain");
    m.close();
    const f = openDb(file, "ws-feature/x@y");
    const p = openDb(file, "ws-plain");
    try {
      expect(scalar(f, "SELECT active_branch()")).toBe("ws-feature/x@y");
      expect(scalar(p, "SELECT active_branch()")).toBe("ws-plain");
      f.exec("INSERT INTO t VALUES (90,'on slash branch')");
      expect(scalar(p, "SELECT count(*) FROM t WHERE id=90")).toBe(0);
      expect(scalar(f, "SELECT count(*) FROM t WHERE id=90")).toBe(1);
      observe("P23", { platform: process.platform, path: "dir with space and @, file name with @ and space", branchNames: ["ws-feature/x@y"] });
    } finally { f.close(); p.close(); }
  });
});

void win;
