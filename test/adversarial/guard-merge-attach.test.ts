// Adversarial probes for the guard, merge, resolution and attach areas (docs/TESTING-PLAN.md sections 1-4).
// Tests named "FIXED …" assert the safe behaviour of a fixed issue, "DOCUMENTED …" pin documented behaviour, "held: …" pin attacks that never worked (docs/ISSUES-FOUND.md).
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { onCleanup, makeTempDir } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { addSourceEdit } from "../support/fixtures.js";
import { Workspace } from "../../src/workspace.js";
import { deleteSandboxes } from "../../src/maintenance.js";
import { createDatabase } from "../../src/create-database.js";

type Err = Error & { code?: string };

function newWs(extra: ConstructorParameters<typeof Workspace>[0] = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 300, defaultSourceBranch: "main", ...extra });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* */ } });
  return ws;
}
async function attached(schema?: string, seed?: string) {
  const { file } = fixture({ noBranch: true, ...(schema ? { schema } : {}), ...(seed !== undefined ? { seed } : {}) });
  const ws = newWs();
  await ws.attachInstance("a", file);
  return { ws, file };
}
function rows(file: string, branch: string, sql: string): unknown[] {
  const db = openDb(file, branch);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
async function thrown(p: Promise<unknown>): Promise<Err> {
  try { await p; } catch (e) { return e as Err; }
  throw new Error("expected the call to throw");
}
const rowPlan = (table: string, pk: Record<string, unknown>) => ({ a: { tables: { [table]: { rows: [{ pk, take: "sandbox" as const }] } } } });

describe("guard: pragmas and session state", () => {
  // G-1 (process-wide denial of service) is also covered in guard-heap-limit.test.ts, in its own process.

  it("FIXED G-1, G-1b: process-wide and unlisted pragma assignments are refused from the agent view and the host", async () => {
    const { ws } = await attached();
    for (const sql of ["PRAGMA hard_heap_limit = 100000", "PRAGMA soft_heap_limit = 1", "PRAGMA temp_store_directory = '/tmp'", "PRAGMA data_store_directory = 'x'",
      "PRAGMA case_sensitive_like = ON", "PRAGMA ignore_check_constraints = ON", "PRAGMA schema_version = 1", "PRAGMA locking_mode = EXCLUSIVE", "PRAGMA optimize"]) {
      expect((await thrown(ws.agentView().executeInstance("a", sql))).code, sql).toBe("NOT_ALLOWED_IN_WORKSPACE");
      expect((await thrown(ws.executeInstance("a", sql))).code, sql).toBe("NOT_ALLOWED_IN_WORKSPACE");
    }
    expect((await thrown(ws.executeInstance("a", "SELECT 1; PRAGMA hard_heap_limit = 1"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await ws.queryInstance("a", "SELECT count(*) AS n FROM t")).toEqual([{ n: 2 }]); // the process is fine
  });

  it("FIXED G-4: assignable pragmas (foreign_keys) are put back after every call", async () => {
    const { ws } = await attached();
    const r = await ws.agentView().executeInstance("a", "PRAGMA foreign_keys = OFF");
    expect(r.changes).toBe(0);
    expect(await ws.queryInstance("a", "PRAGMA foreign_keys")).toEqual([{ foreign_keys: 1 }]);
  });

  it("FIXED E-1: the file path cannot be read through database_list", async () => {
    const { ws } = await attached();
    expect((await thrown(ws.agentView().queryInstance("a", "PRAGMA database_list"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect((await thrown(ws.agentView().queryInstance("a", "SELECT file FROM pragma_database_list"))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
  });

  it("held: an FK bypass inside one multi-statement call is still caught at merge as a constraint violation", async () => {
    const { ws, file } = await attached(
      "CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id));",
      "INSERT INTO p VALUES (1); INSERT INTO c VALUES (1,1);"
    );
    await ws.executeInstance("a", "PRAGMA foreign_keys = OFF; INSERT INTO c VALUES (2,999)");
    await ws.saveWork("bad rows");
    const preview = await ws.previewMerge();
    expect(preview.instances[0]?.constraintViolations.map((v) => v.table)).toEqual(["c"]);
    await thrown(ws.mergeBack());
    expect(rows(file, "main", "SELECT count(*) AS n FROM c")).toEqual([{ n: 1 }]);
  });

  it("held: dolt_* calls hidden in triggers and views are refused by DoltLite, and no branch appears", async () => {
    const { ws, file } = await attached();
    await ws.executeInstance("a", "CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT dolt_branch('evil'); END");
    expect((await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (50,'x')"))).message).toMatch(/unsafe use of dolt_branch\(\)|dolt_branch\(\) is not allowed/);
    await ws.executeInstance("a", "DROP TRIGGER x");
    await ws.executeInstance("a", "CREATE VIEW vv AS SELECT dolt_checkout('main') AS x");
    expect((await thrown(ws.queryInstance("a", "SELECT * FROM vv"))).message).toContain("unsafe use of dolt_checkout()");
    expect(rows(file, "main", "SELECT name FROM dolt_branches WHERE name = 'evil'")).toEqual([]);
    expect(await ws.queryInstance("a", "SELECT active_branch() AS b")).toEqual([{ b: ws.sandboxBranchName }]);
  });

  it("held: protected dolt tables, extensions and file functions are unreachable", async () => {
    const { ws } = await attached();
    expect((await thrown(ws.executeInstance("a", "INSERT INTO dolt_branches(name) VALUES ('evil')"))).message).toContain("may not be modified");
    expect((await thrown(ws.executeInstance("a", "INSERT INTO dolt_tags(tag_name) VALUES ('t')"))).message).toContain("may not be modified");
    expect((await thrown(ws.queryInstance("a", "SELECT load_extension('x')"))).message).toContain("not authorized");
    expect((await thrown(ws.queryInstance("a", "SELECT readfile('x')"))).message).toContain("no such function");
    expect((await thrown(ws.executeInstance("a", "CREATE TEMP VIEW dolt_status AS SELECT 1"))).message).toContain("reserved");
  });
});

describe("guard: TEMP objects on the shared sandbox connection", () => {
  it("FIXED G-2: TEMP tables, views and triggers are refused in every spelling, so host writes reach the real table", async () => {
    const { ws, file } = await attached("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE audit(id INTEGER PRIMARY KEY);", "INSERT INTO t VALUES (1,'a'); INSERT INTO audit VALUES (1),(2);");
    for (const sql of [
      "CREATE TEMP TABLE t(id INTEGER PRIMARY KEY, v TEXT)", "CREATE TEMPORARY TABLE x(a)", "CREATE TABLE temp.x(a)", "CREATE TEMP TABLE z AS SELECT 1",
      "CREATE TEMP VIEW audit AS SELECT 42 AS id", "CREATE TEMP TRIGGER tt AFTER INSERT ON main.t BEGIN DELETE FROM main.audit; END",
      "SELECT 1; CREATE TEMP TABLE y(a)"
    ]) {
      expect((await thrown(ws.agentView().executeInstance("a", sql))).code, sql).toBe("NOT_ALLOWED_IN_WORKSPACE");
    }
    await ws.executeInstance("a", "INSERT INTO t VALUES (9,'host')");
    expect(await ws.queryInstance("a", "SELECT count(*) AS n FROM audit")).toEqual([{ n: 2 }]);
    expect(await ws.saveWork("host work")).toMatchObject([{ instanceId: "a", status: "succeeded" }]);
    expect(rows(file, ws.sandboxBranchName, "SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 9 }]);
  });
});

describe("merge and resolution", () => {
  it("FIXED G-3: a row resolution that would fire a trigger the merge brings in is refused unless allowNewTriggers is set", async () => {
    const { ws, file } = await attached("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);", "INSERT INTO t VALUES (1,'base'),(2,'base');");
    await ws.agentView().executeInstance("a", "CREATE TRIGGER wipe AFTER UPDATE ON t BEGIN DELETE FROM t WHERE id <> NEW.id; END");
    await ws.saveWork("agent adds a trigger");
    await ws.executeInstance("a", "UPDATE t SET v = 'mine' WHERE id = 1");
    await ws.saveWork("edit");
    addSourceEdit(file, "main", "UPDATE t SET v = 'peer' WHERE id = 1; INSERT INTO t VALUES (4,'colleague')", "peer");
    const head = rows(file, "main", "SELECT dolt_hashof('HEAD') AS h");
    const e = await thrown(ws.mergeBack({ resolutions: rowPlan("t", { id: 1 }) }));
    expect(e.code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(e.message).toContain("wipe");
    expect(rows(file, "main", "SELECT dolt_hashof('HEAD') AS h")).toEqual(head); // nothing committed
    expect(rows(file, "main", "SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }, { id: 4 }]);
    // an explicit, reviewed opt-in keeps the old behaviour (the trigger fires on main)
    await ws.mergeBack({ resolutions: { a: { ...rowPlan("t", { id: 1 }).a, allowNewTriggers: true } } });
    expect(rows(file, "main", "SELECT * FROM t")).toEqual([{ id: 1, v: "mine" }]);
  });

  it("held: a trigger that was already on main still fires during row resolution, as documented", async () => {
    const { file } = fixture({ noBranch: true, schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE log(n INTEGER); CREATE TRIGGER audit AFTER UPDATE ON t BEGIN INSERT INTO log VALUES (NEW.id); END;", seed: "INSERT INTO t VALUES (1,'base');" });
    const ws = newWs();
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "UPDATE t SET v = 'mine' WHERE id = 1");
    await ws.saveWork("edit");
    addSourceEdit(file, "main", "UPDATE t SET v = 'peer' WHERE id = 1", "peer");
    await ws.mergeBack({ resolutions: rowPlan("t", { id: 1 }) });
    expect(rows(file, "main", "SELECT v FROM t")).toEqual([{ v: "mine" }]);
    expect((rows(file, "main", "SELECT count(*) AS n FROM log")[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("FIXED R-1: a resolution plan naming a table that does not exist is refused, with a hint for a case mismatch", async () => {
    const { ws, file } = await attached();
    await ws.executeInstance("a", "UPDATE t SET v = 'mine' WHERE id = 1");
    await ws.saveWork("s");
    addSourceEdit(file, "main", "UPDATE t SET v = 'peer' WHERE id = 1", "peer");
    const head = rows(file, "main", "SELECT dolt_hashof('HEAD') AS h");
    const e = await thrown(ws.mergeBack({ resolutions: { a: { default: "source", tables: { T: "sandbox" } } } }));
    expect(e.code).toBe("INVALID_ARGUMENT");
    expect(e.message).toContain('did you mean "t"');
    expect((await thrown(ws.mergeBack({ resolutions: { a: { tables: { nope: "sandbox" } } } }))).code).toBe("INVALID_ARGUMENT");
    expect(rows(file, "main", "SELECT dolt_hashof('HEAD') AS h")).toEqual(head);
    await ws.mergeBack({ resolutions: { a: { default: "source", tables: { t: "sandbox" } } } });
    expect(rows(file, "main", "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "mine" }]);
  });

  // FIXED M-1 (validate re-entering the workspace) is tested in merge-validate-deadlock.test.ts, in its own process.

  it("FIXED G-5: the agent view cannot settle conflicts through syncFromSource; the host still sees them", async () => {
    const { ws, file } = await attached();
    const agent = ws.agentView();
    await agent.executeInstance("a", "UPDATE t SET v = 'agent' WHERE id = 1");
    await agent.saveWork("agent edit");
    addSourceEdit(file, "main", "UPDATE t SET v = 'colleague' WHERE id = 1", "colleague");
    expect((await thrown(agent.syncFromSource({ force: true }))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect((await thrown(agent.syncFromSource({ resolutions: { a: { default: "sandbox" } } }))).code).toBe("NOT_ALLOWED_IN_WORKSPACE");
    await thrown(agent.syncFromSource()); // a plain sync with conflicts is refused and reported, changing nothing
    expect((await ws.previewMerge()).clean).toBe(false);
    expect(rows(file, "main", "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "colleague" }]);
  });

  it("FIXED M-2: after the source branch is deleted, status reports it, destroy refuses without discard and works with it", async () => {
    const { file } = fixture({ noBranch: true });
    const db = openDb(file, "main"); db.prepare("SELECT dolt_branch('dev')").get(); db.close();
    const ws = new Workspace({ busyTimeoutMs: 300 });
    onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* */ } });
    await ws.attachInstance("a", file, { sourceBranch: "dev" });
    const m = openDb(file, "main"); m.prepare("SELECT dolt_branch('-D', 'dev')").get(); m.close();
    expect((await ws.status())[0]).toMatchObject({ sourceMissing: true, unmergedCommits: 0, behindSource: 0 });
    const e = await thrown(ws.destroy());
    expect(e.code).toBe("UNMERGED_WORK");
    expect(e.message).toContain("no longer exists");
    await ws.destroy({ discard: true });
    expect(rows(file, "main", "SELECT name FROM dolt_branches ORDER BY name")).toEqual([{ name: "main" }]);
    expect(await ws.listInstances()).toEqual([]);
  });

  it("FIXED M-3: dropping a column the peer edited is reported as a schema conflict, in previewMerge and mergeBack", async () => {
    const { ws, file } = await attached("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, w TEXT);", "INSERT INTO t VALUES (1,'a','b');");
    await ws.executeInstance("a", "ALTER TABLE t DROP COLUMN w");
    await ws.saveWork("drop w");
    addSourceEdit(file, "main", "UPDATE t SET w = 'peer' WHERE id = 1", "peer");
    const preview = await ws.previewMerge();
    expect(preview.clean).toBe(false);
    expect(preview.instances[0]?.schemaConflicts).toEqual([{ table: "t", description: expect.stringContaining("was dropped on one branch") }]);
    const head = rows(file, "main", "SELECT dolt_hashof('HEAD') AS h");
    const e = await thrown(ws.mergeBack()) as Err & { reports?: { schemaConflicts: unknown[] }[]; partial?: boolean };
    expect(e.reports?.[0]?.schemaConflicts.length).toBe(1);
    expect(e.partial).toBe(false);
    expect(rows(file, "main", "SELECT dolt_hashof('HEAD') AS h")).toEqual(head);
    expect(await ws.queryInstance("a", "SELECT 1 AS ok")).toEqual([{ ok: 1 }]); // the workspace is still usable
  });

  it("documented: keyless tables merge as bags (both sides inserting the same row keeps two copies)", async () => {
    const { ws, file } = await attached("CREATE TABLE k(a INTEGER, b TEXT);", "INSERT INTO k VALUES (1,'x');");
    await ws.executeInstance("a", "INSERT INTO k VALUES (2,'y')");
    await ws.saveWork("s");
    addSourceEdit(file, "main", "INSERT INTO k VALUES (2,'y')", "peer");
    expect((await ws.previewMerge()).clean).toBe(true);
    await ws.mergeBack();
    expect(rows(file, "main", "SELECT count(*) AS n FROM k WHERE a = 2")).toEqual([{ n: 2 }]);
  });

  it("held: schema conflicts and broken rules from both sides are reported, never committed", async () => {
    const cases: [string, string, string, string, "schemaConflicts" | "constraintViolations" | "dataConflicts"][] = [
      ["CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);", "INSERT INTO t VALUES (1,'a');", "DROP TABLE t", "UPDATE t SET v='peer' WHERE id=1", "schemaConflicts"],
      ["CREATE TABLE t(id INTEGER PRIMARY KEY);", "", "CREATE TABLE n(id INTEGER PRIMARY KEY, a TEXT)", "CREATE TABLE n(id INTEGER PRIMARY KEY, b INTEGER)", "schemaConflicts"],
      ["CREATE TABLE t(id INTEGER PRIMARY KEY, email TEXT);", "INSERT INTO t VALUES (1,'a@x');", "CREATE UNIQUE INDEX ux ON t(email)", "INSERT INTO t VALUES (2,'a@x')", "constraintViolations"],
      ["CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES p(id));", "INSERT INTO p VALUES (1),(2);", "INSERT INTO c VALUES (1, 2)", "DELETE FROM p WHERE id = 2", "constraintViolations"],
      ["CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);", "INSERT INTO t VALUES (1,'a');", "UPDATE t SET id=100 WHERE id=1", "UPDATE t SET v='peer' WHERE id=1", "dataConflicts"]
    ];
    for (const [schema, seed, mine, peer, kind] of cases) {
      const { ws, file } = await attached(schema, seed);
      await ws.executeInstance("a", mine);
      await ws.saveWork("mine");
      addSourceEdit(file, "main", peer, "peer");
      const head = rows(file, "main", "SELECT dolt_hashof('HEAD') AS h");
      const preview = await ws.previewMerge();
      expect(preview.instances[0]?.[kind].length, `${mine} vs ${peer}`).toBeGreaterThan(0);
      await thrown(ws.mergeBack());
      expect(rows(file, "main", "SELECT dolt_hashof('HEAD') AS h")).toEqual(head);
    }
  });

  it("held: a rename merges with the peer's edit preserved; row resolution handles generated columns", async () => {
    const { ws, file } = await attached("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);", "INSERT INTO t VALUES (1,'a');");
    await ws.executeInstance("a", "ALTER TABLE t RENAME TO t2");
    await ws.saveWork("rename");
    addSourceEdit(file, "main", "UPDATE t SET v='peer' WHERE id=1", "peer");
    await ws.mergeBack();
    expect(rows(file, "main", "SELECT * FROM t2")).toEqual([{ id: 1, v: "peer" }]);

    const g = await attached("CREATE TABLE g(id INTEGER PRIMARY KEY, a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL, s INTEGER GENERATED ALWAYS AS (a + 1) STORED);", "INSERT INTO g(id, a) VALUES (1, 1);");
    await g.ws.executeInstance("a", "UPDATE g SET a = 10 WHERE id = 1");
    await g.ws.saveWork("s");
    addSourceEdit(g.file, "main", "UPDATE g SET a = 20 WHERE id = 1", "peer");
    await g.ws.mergeBack({ resolutions: rowPlan("g", { id: 1 }) });
    expect(rows(g.file, "main", "SELECT * FROM g")).toEqual([{ id: 1, a: 10, b: 20, s: 11 }]);
  });

  it("held: a deleted source branch makes mergeBack refuse cleanly without creating files", async () => {
    const { file } = fixture({ noBranch: true });
    const db = openDb(file, "main"); db.prepare("SELECT dolt_branch('dev')").get(); db.close();
    const ws = new Workspace({ busyTimeoutMs: 300 });
    await ws.attachInstance("a", file, { sourceBranch: "dev" });
    await ws.executeInstance("a", "INSERT INTO t VALUES (9,'x')");
    await ws.saveWork("s");
    const m = openDb(file, "main"); m.prepare("SELECT dolt_branch('-D', 'dev')").get(); m.close();
    const before = fs.readdirSync(path.dirname(file)).sort();
    expect((await thrown(ws.mergeBack())).message).toContain('branch or revision "dev" not found');
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(before);
    const r = openDb(file, "main"); r.prepare("SELECT dolt_branch('dev')").get(); r.close();
    await ws.destroy({ discard: true });
  });
});

/**
 * Does the file system treat `file` and its upper-cased spelling as the same file? True on Windows and on macOS's default
 * (case-insensitive) volumes, false on Linux: there the other spelling is a different, usually missing, file.
 */
function caseInsensitive(file: string): boolean {
  const other = file.toUpperCase();
  if (other === file || !fs.existsSync(other)) return false;
  const a = fs.statSync(file);
  const b = fs.statSync(other);
  return a.ino === b.ino && a.dev === b.dev;
}

describe("attach, paths and maintenance", () => {
  it("FIXED A-1: the same file cannot be attached twice in one workspace, with or without resume", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = newWs();
    await ws.attachInstance("a", file);
    expect((await thrown(ws.attachInstance("b", file))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown(ws.attachInstance("b", file, { resume: true }))).code).toBe("INVALID_ARGUMENT");
    // another spelling: the same file on a case-insensitive file system (refused as a duplicate), a different (missing) file
    // on a case-sensitive one such as Linux (refused as not found, never mistaken for the attached file)
    const other = await thrown(ws.attachInstance("b", file.toUpperCase(), { resume: true }));
    expect(other.code).toBe(caseInsensitive(file) ? "INVALID_ARGUMENT" : "FILE_NOT_FOUND");
  });

  it("FIXED A-2: an empty (0-byte) file is refused and left empty", async () => {
    const dir = makeTempDir();
    const empty = path.join(dir, "empty.db");
    fs.writeFileSync(empty, "");
    const e = await thrown(newWs().attachInstance("a", empty));
    expect(e.code).toBe("NOT_A_DOLTLITE_DATABASE");
    expect(fs.statSync(empty).size).toBe(0);
    expect(fs.readdirSync(dir)).toEqual(["empty.db"]); // no lock file either
  });

  it("FIXED A-3: a non-database file is refused with NOT_A_DOLTLITE_DATABASE and left untouched", async () => {
    const dir = makeTempDir();
    const junk = path.join(dir, "junk.db");
    fs.writeFileSync(junk, Buffer.alloc(8192, 7));
    const e = await thrown(newWs().attachInstance("a", junk));
    expect(e.code).toBe("NOT_A_DOLTLITE_DATABASE");
    expect(fs.statSync(junk).size).toBe(8192);
  });

  it("DOCUMENTED A-4: maintenance deleteSandboxes deletes any branch that starts with the prefix the caller passes (the doc now says so)", async () => {
    const { file } = fixture({ noBranch: true });
    const db = openDb(file, "main"); db.prepare("SELECT dolt_branch('release-2026')").get(); db.close();
    expect(await deleteSandboxes(file, ["release-2026"], { prefix: "rel" })).toEqual([{ name: "release-2026", status: "deleted" }]);
    expect(rows(file, "main", "SELECT name FROM dolt_branches")).toEqual([{ name: "main" }]);
  });

  it("FIXED A-5: createDatabase on a folder is refused as INVALID_ARGUMENT, naming it a folder", async () => {
    const dir = makeTempDir();
    const e = await thrown(createDatabase(dir));
    expect(e.code).toBe("INVALID_ARGUMENT");
    expect(e.message).toContain("is a folder");
  });

  it("held: '@' in folders, file names and branch names opens the right file and branch", async () => {
    const dir = makeTempDir("at@dir-");
    const { createDoltliteDb } = await import("../support/fixtures.js");
    const file = createDoltliteDb(dir, "x@y.db", { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY);" });
    const db = openDb(file, "main"); db.prepare("SELECT dolt_branch('rel@1')").get(); db.close();
    const ws = newWs({ sandboxBranchName: "ws-a@b" });
    await ws.attachInstance("a", file, { sourceBranch: "rel@1" });
    expect(await ws.queryInstance("a", "SELECT active_branch() AS b")).toEqual([{ b: "ws-a@b" }]);
    await ws.executeInstance("a", "INSERT INTO t VALUES (1)");
    expect(fs.readdirSync(dir).sort()).toEqual([".x@y.db-lock", "x@y.db"]);
  });

  it("held: a differently cased path to the same file shares the mutex key; the default branch cannot be deleted by maintenance", async () => {
    const { canonicalizePath } = await import("../../src/internal/paths.js");
    const { file } = fixture({ noBranch: true });
    if (caseInsensitive(file)) expect(canonicalizePath(file.toUpperCase())).toBe(canonicalizePath(file)); // one file, one mutex key
    else expect(() => canonicalizePath(file.toUpperCase())).toThrow(expect.objectContaining({ code: "FILE_NOT_FOUND" })); // another file
    const db = openDb(file, "main"); db.prepare("SELECT dolt_branch('dev')").get(); db.close();
    const r = await deleteSandboxes(file, ["main"], { prefix: "ma", sourceBranch: "dev", force: true });
    expect(r[0]?.status).toBe("failed");
  });
});
