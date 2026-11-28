import { describe, it, expect } from "../support/t.js";
import { openDb, DatabaseSync } from "../support/driver.js";
import { fixture, commitOn, err, scalar } from "../support/kit.js";
import { observe } from "../support/observe.js";
import { Peer } from "../support/peer.js";

const CONFLICT = { onWs: "UPDATE t SET v='ws' WHERE id=1;", onMain: "UPDATE t SET v='main' WHERE id=1;" };
const DIVERGED = { onWs: "INSERT INTO t VALUES (10,'ws');", onMain: "INSERT INTO t VALUES (3,'main');" };
const win = process.platform === "win32";

describe("[P05] conflicts and the transaction opened by dolt_commit", () => {
  it("[P05] conflicting merge raises 'Merge has N conflict(s)', transaction stays open, dolt_conflicts readable", () => {
    const { file } = fixture(CONFLICT);
    const m = openDb(file, "main");
    try {
      m.exec("BEGIN IMMEDIATE");
      const e = err(() => m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a"));
      expect(String(e?.message)).toMatch(/^Merge has \d+ conflict\(s\)/);
      expect(m.inTransaction).toBe(true);
      expect(m.prepare("SELECT \"table\" AS tbl, num_conflicts FROM dolt_conflicts").all()).toEqual([{ tbl: "t", num_conflicts: 1 }]);
      const cols = (m.prepare("PRAGMA table_info(dolt_conflicts_t)").all() as { name: string }[]).map((c) => c.name);
      observe("P05", { conflictMessage: e?.message, conflictsTableColumns: cols });
      m.exec("ROLLBACK");
    } finally { m.close(); }
  });

  it("[P05] after dolt_commit inside a transaction isTransaction is true; after the follow-up COMMIT a peer writes at once", () => {
    const { file } = fixture(DIVERGED);
    const m = openDb(file, "main");
    const peer = new DatabaseSync(`${file}@ws-a`);
    peer.exec("PRAGMA busy_timeout = 20");
    try {
      m.exec("BEGIN IMMEDIATE");
      m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a");
      m.prepare("SELECT dolt_add('-A')").get();
      m.prepare("SELECT dolt_commit('-m', ?)").get("Merge ws-a into main");
      expect(m.inTransaction).toBe(true);
      const beforeCommit = err(() => peer.exec("INSERT INTO t VALUES (77,'peer')"));
      m.exec("COMMIT");
      expect(m.inTransaction).toBe(false);
      const afterCommit = err(() => peer.exec("INSERT INTO t VALUES (78,'peer')"));
      observe("P05b", { peerBeforeCommit: beforeCommit?.message ?? "ok", peerAfterCommit: afterCommit?.message ?? "ok" });
      // Observed: dolt_commit publishes and begins a fresh transaction that holds no lock yet, so a peer can already
      // write before the follow-up COMMIT. The follow-up COMMIT stays harmless and is kept (D27 item 4).
      expect(afterCommit).toBeUndefined();
    } finally { m.close(); peer.close(); }
  });
});

describe("[P06] dirty working set and --abort", () => {
  it("[P06] whether dolt_merge refuses a dirty working set; whether dolt_merge('--abort') ends the transaction", () => {
    const { file } = fixture(DIVERGED);
    const m = openDb(file, "main");
    try {
      m.exec("INSERT INTO t VALUES (99,'dirty')"); // uncommitted on main
      m.exec("BEGIN IMMEDIATE");
      const e = err(() => m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a"));
      const merging = scalar(m, "SELECT is_merging FROM dolt_merge_status");
      let abortErr: string | undefined;
      let txAfterAbort: boolean | undefined;
      if (!e) {
        const a = err(() => m.prepare("SELECT dolt_merge('--abort')").get());
        abortErr = a?.message;
        txAfterAbort = m.inTransaction;
      }
      observe("P06", { dirtyMergeError: e?.message ?? "none (merge accepted a dirty working set)", isMerging: merging, abortError: abortErr ?? null, inTransactionAfterAbort: txAfterAbort ?? null });
      if (m.inTransaction) m.exec("ROLLBACK");
      expect(typeof (e?.message ?? "none")).toBe("string");
    } finally { m.close(); }
  });

  it("[P06] --abort on a clean prepared merge: does the transaction survive, is HEAD/working restored?", () => {
    const { file } = fixture(DIVERGED);
    const m = openDb(file, "main");
    try {
      const working = scalar(m, "SELECT dolt_hashof_db('WORKING')");
      m.exec("BEGIN IMMEDIATE");
      m.prepare("SELECT dolt_merge('--no-ff','--no-commit',?)").get("ws-a");
      const a = err(() => m.prepare("SELECT dolt_merge('--abort')").get());
      const tx = m.inTransaction;
      if (m.inTransaction) m.exec("ROLLBACK");
      observe("P06b", { abortError: a?.message ?? null, inTransactionAfterAbort: tx, workingRestored: scalar(m, "SELECT dolt_hashof_db('WORKING')") === working });
      expect(scalar(m, "SELECT dolt_hashof_db('WORKING')")).toBe(working);
    } finally { m.close(); }
  });
});

describe("[P07] dirty flag", () => {
  it("[P07] dolt_branches.dirty reflects another connection's uncommitted edit, also inside BEGIN IMMEDIATE", () => {
    const { file } = fixture();
    const a = openDb(file, "ws-a");
    const b = openDb(file, "main");
    try {
      expect(scalar(b, "SELECT dirty FROM dolt_branches WHERE name='ws-a'")).toBe(0);
      a.exec("INSERT INTO t VALUES (5,'uncommitted')");
      expect(scalar(b, "SELECT dirty FROM dolt_branches WHERE name='ws-a'")).toBe(1);
      expect(scalar(b, "SELECT dirty FROM dolt_branches WHERE name='main'")).toBe(0);
      b.exec("BEGIN IMMEDIATE");
      expect(scalar(b, "SELECT dirty FROM dolt_branches WHERE name='ws-a'")).toBe(1);
      b.exec("ROLLBACK");
    } finally { a.close(); b.close(); }
  });
});

describe("[P08] dolt_connect_branch", () => {
  it("[P08] switches branches; a table named like the target branch is untouched (unlike dolt_checkout)", () => {
    const { file } = fixture();
    const m = openDb(file, "main");
    try {
      m.exec("CREATE TABLE feat(id INTEGER PRIMARY KEY); INSERT INTO feat VALUES (1)");
      m.prepare("SELECT dolt_commit('-Am','add feat table')").get();
      m.prepare("SELECT dolt_branch('feat')").get();
      m.exec("INSERT INTO feat VALUES (2)"); // uncommitted
      m.prepare("SELECT dolt_connect_branch(?)").get("feat");
      expect(scalar(m, "SELECT active_branch()")).toBe("feat");
      m.prepare("SELECT dolt_connect_branch(?)").get("main");
      expect(scalar(m, "SELECT active_branch()")).toBe("main");
      expect(scalar(m, "SELECT count(*) FROM feat")).toBe(2);
      // the dangerous alternative: dolt_checkout('feat') on a name that is also a table
      const e = err(() => m.prepare("SELECT dolt_checkout('feat')").get());
      observe("P08", { checkoutOnTableAndBranchName: e?.message ?? "ok", activeAfter: scalar(m, "SELECT active_branch()"), rowsAfter: scalar(m, "SELECT count(*) FROM feat") });
    } finally { m.close(); }
  });
});

describe("[P09] dolt_branch -d / -D", () => {
  it("[P09] refused when unmerged; -D works", () => {
    const { file } = fixture({ onWs: "INSERT INTO t VALUES (10,'ws');" });
    const m = openDb(file, "main");
    try {
      const e = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      expect(String(e?.message)).toContain("not fully merged");
      m.prepare("SELECT dolt_branch('-D', ?)").get("ws-a");
      expect(scalar(m, "SELECT count(*) FROM dolt_branches WHERE name='ws-a'")).toBe(0);
    } finally { m.close(); }
  });

  it("[P09] merged branch: -d works; 'merged' is measured against the deleting connection's branch", () => {
    const { file } = fixture({ onWs: "INSERT INTO t VALUES (10,'ws');" });
    const m = openDb(file, "main");
    try {
      m.prepare("SELECT dolt_branch('other','main')").get(); // other == main's tip, without ws-a's commit
      m.prepare("SELECT dolt_merge('ws-a')").get(); // fast-forward main to ws-a
      m.prepare("SELECT dolt_connect_branch('other')").get();
      const fromOther = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      m.prepare("SELECT dolt_connect_branch('main')").get();
      const fromMain = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      observe("P09b", { deleteFromOtherBranchWhichLacksIt: fromOther?.message ?? "ok", deleteFromMain: fromMain?.message ?? "ok" });
      expect(fromMain).toBeUndefined();
    } finally { m.close(); }
  });

  it("[P09] branch in use by another connection (same process): refused on POSIX, on Windows only if dirty", () => {
    const { file } = fixture();
    const m = openDb(file, "main");
    m.prepare("SELECT dolt_branch('ws-b','main')").get();
    const dirtyConn = openDb(file, "ws-a");
    const cleanConn = openDb(file, "ws-b");
    try {
      dirtyConn.exec("INSERT INTO t VALUES (5,'dirty')");
      const dirty = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      const clean = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-b"));
      observe("P09c", { platform: process.platform, dirtyInUse: dirty?.message ?? "deleted", cleanInUse: clean?.message ?? "deleted" });
      if (win) {
        expect(String(dirty?.message)).toContain("uncommitted changes");
        expect(clean).toBeUndefined(); // Windows: no in-use detection, a clean branch is deleted under the other connection
      } else {
        expect(String(dirty?.message)).toContain("in use in other sessions");
        expect(String(clean?.message)).toContain("in use in other sessions");
      }
    } finally { dirtyConn.close(); cleanConn.close(); m.close(); }
  });

  it("[P09] branch in use by a peer PROCESS", async () => {
    const { file } = fixture();
    const peer = new Peer();
    const m = openDb(file, "main");
    m.prepare("SELECT dolt_branch('ws-b','main')").get();
    try {
      await peer.send("open", { file, branch: "ws-a" });
      await peer.send("exec", { sql: "INSERT INTO t VALUES (5,'dirty')" });
      const dirty = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-a"));
      await peer.send("close");
      await peer.send("open", { file, branch: "ws-b" });
      const clean = err(() => m.prepare("SELECT dolt_branch('-d', ?)").get("ws-b"));
      observe("P09d", { platform: process.platform, dirtyInUsePeerProcess: dirty?.message ?? "deleted", cleanInUsePeerProcess: clean?.message ?? "deleted" });
      if (win) {
        expect(String(dirty?.message)).toContain("uncommitted changes");
        expect(clean).toBeUndefined();
      } else {
        expect(String(dirty?.message)).toContain("in use in other sessions");
        expect(String(clean?.message)).toContain("in use in other sessions");
      }
    } finally { m.close(); await peer.exit(); }
  });
});

describe("[P10] statement counting through sourceSQL", () => {
  it("[P10] sourceSQL of multi-statement input, trailing comments, and CREATE TRIGGER bodies", () => {
    const { file } = fixture();
    const db = openDb(file, "main");
    try {
      const rest = (sql: string) => sql.slice(db.prepare(sql).sourceSQL.length);
      expect(rest("SELECT 1")).toBe("");
      expect(rest("SELECT 1;")).toBe("");
      expect(rest("SELECT 1; SELECT 2").trim()).toBe("SELECT 2");
      expect(rest("SELECT 1; -- trailing").trim()).toBe("-- trailing");
      expect(rest("SELECT 1 /* c */;  ;  ").trim()).toBe(";");
      const trg = "CREATE TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET v='a' WHERE id=new.id; SELECT 1; END;";
      expect(rest(trg)).toBe("");
      expect(db.prepare("SELECT 1 AS a").columns().map((c) => c.name)).toEqual(["a"]);
      expect(db.prepare("INSERT INTO t VALUES (9,'z')").columns()).toEqual([]);
      expect(db.prepare("CREATE TABLE q(a)").columns()).toEqual([]);
      const lead = db.prepare("/* c */ -- x\n SELECT 1").sourceSQL;
      observe("P10", { sourceSQLWithLeadingComments: lead, emptyColumnsForNonRowStatements: true });
    } finally { db.close(); }
  });
});

describe("[P11] bound ref arguments", () => {
  it("[P11] dolt_log, dolt_diff_<t>, dolt_diff_summary, dolt_diff_stat, dolt_patch and scalar functions accept bound arguments", () => {
    const { file } = fixture({ onWs: "INSERT INTO t VALUES (10,'ws');" });
    const m = openDb(file, "main");
    try {
      expect((m.prepare("SELECT * FROM dolt_log(?)").all("main..ws-a") as unknown[]).length).toBe(1);
      expect((m.prepare('SELECT * FROM "dolt_diff_t"(?)').all("main...ws-a") as unknown[]).length).toBe(1);
      expect((m.prepare("SELECT * FROM dolt_diff_summary(?)").all("main...ws-a") as unknown[]).length).toBe(1);
      expect((m.prepare("SELECT * FROM dolt_diff_stat(?)").all("main...ws-a") as unknown[]).length).toBe(1);
      expect((m.prepare("SELECT * FROM dolt_patch(?, ?)").all("main", "ws-a") as unknown[]).length).toBeGreaterThan(0);
      m.prepare("SELECT dolt_branch(?, ?)").get("bound-b", "main");
      expect(scalar(m, "SELECT count(*) FROM dolt_branches WHERE name='bound-b'")).toBe(1);
      m.prepare("SELECT dolt_merge('--no-ff', '-m', ?, ?)").get("Merge ws-a into main", "ws-a");
      expect(scalar(m, "SELECT message FROM dolt_log LIMIT 1")).toBe("Merge ws-a into main");
    } finally { m.close(); }
  });
});

describe("[P12] busy snapshot", () => {
  it("[P12] a read transaction upgrading to a writer after a peer committed: other branch and same branch, error shape recorded", () => {
    const { file } = fixture();
    const a = openDb(file, "main");
    const b = openDb(file, "ws-a");
    const c = openDb(file, "main");
    try {
      a.exec("BEGIN");
      a.prepare("SELECT count(*) FROM t").get(); // establishes the read snapshot
      b.exec("INSERT INTO t VALUES (20,'peer on ws-a')"); // peer commits on another branch
      const other = err(() => a.exec("INSERT INTO t VALUES (21,'late')"));
      if (a.inTransaction) a.exec("ROLLBACK");

      a.exec("BEGIN");
      a.prepare("SELECT count(*) FROM t").get();
      c.exec("INSERT INTO t VALUES (22,'peer on main')"); // peer commits on the SAME branch
      const same = err(() => a.exec("INSERT INTO t VALUES (23,'late')"));
      const shape = { message: same?.message, errcode: same?.errcode, errstr: same?.errstr, code: same?.code };
      if (a.inTransaction) a.exec("ROLLBACK");
      observe("P12", { otherBranchPeer: other?.message ?? "no error", sameBranchPeer: shape });
      expect(same).toBeDefined();
    } finally { a.close(); b.close(); c.close(); }
  });
});

void commitOn;
