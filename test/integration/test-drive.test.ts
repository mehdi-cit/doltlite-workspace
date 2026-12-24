// Defects found by the test drive (test-drive/REPORT.md). Each test failed before its fix.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import * as inspect from "../support/inspect.js";
import {
  DoltLiteInstance, LibraryError, Workspace, WorkspaceOperationError, compactDatabase, compareRevisions, createBranch, createDatabase, doltliteAdapter, listDatabases,
  readConflicts, refusalOf, resolveConflicts, setFaultHook, type ConflictDecision, type ResolutionPlan, type RowConflict
} from "../../src/index.js";

const SCHEMA = "CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE, price INTEGER); INSERT INTO p VALUES (1,'A',100),(2,'B',200),(3,'C',300);";
async function db(schema = SCHEMA, dir = makeTempDir(), name = "p.db"): Promise<string> {
  return createDatabase(path.join(dir, name), { schema, committer: { name: "Test" } });
}
async function on(file: string, branch: string, ...statements: [string, unknown[]?][]): Promise<void> {
  const p = new DoltLiteInstance(file, doltliteAdapter, { branch, committer: { name: "Peer" } });
  try { for (const [sql, params] of statements) await p.execute(sql, params); await p.add(); await p.commit("peer"); } finally { await p.close(); }
}
async function attached(...files: string[]): Promise<Workspace> {
  const w = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await w.destroy({ discard: true }); } catch { /* gone */ } });
  for (const [i, f] of files.entries()) await w.attachInstance("abc"[i] as string, f);
  return w;
}
async function caught(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error("expected a failure");
}
const code = (e: unknown) => (e instanceof LibraryError ? e.code : String(e));
const main = (file: string, sql: string) => inspect.rows(file, "main", sql);
const read = async (w: Workspace) => readConflicts(w, await w.previewMerge({ includeRows: true, rowLimit: 1000 }));
const all = (conflicts: RowConflict[], take: "sandbox" | "source"): ConflictDecision[] => conflicts.map((c) => ({ conflictId: c.conflictId, take }));

describe("a plan with a choice for every row", () => {
  const rows = 1000;
  async function conflicted() {
    const file = await db(`CREATE TABLE r(id INTEGER PRIMARY KEY, v INTEGER, w TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO r SELECT i, 0, 'w' || i FROM n;`);
    const w = await attached(file);
    await w.executeInstance("a", "UPDATE r SET v = 1");
    await w.saveWork("mine");
    await on(file, "main", ["UPDATE r SET v = 2"]);
    return { file, w };
  }
  const third = Array.from({ length: rows }, (_, i) => i + 1).filter((id) => id % 3 === 0);
  const counts = (file: string) => main(file, "SELECT v, count(*) AS n FROM r GROUP BY v ORDER BY v").map((r) => [Number(r.v), Number(r.n)]);

  it("does not write the list of conflicts again for each row (C8: 10,000 rows took 3 minutes and 3.7 GB)", async () => {
    const { file, w } = await conflicted();
    const choices = Array.from({ length: rows }, (_, i) => ({ pk: { id: i + 1 }, take: (i + 1) % 3 === 0 ? ("sandbox" as const) : ("source" as const) }));
    await w.mergeBack({ resolutions: { a: { tables: { r: { rows: choices } } } } });
    expect(counts(file)).toEqual([[1, third.length], [2, rows - third.length]]);
    expect(fs.statSync(file).size).toBeLessThan(5_000_000); // was 35 MB
  });

  it("gives the unnamed rows to the default, whichever side that is", async () => {
    for (const [fallback, take, expected] of [["sandbox", "source", [[1, rows - third.length], [2, third.length]]], ["source", "sandbox", [[1, third.length], [2, rows - third.length]]]] as const) {
      const { file, w } = await conflicted();
      await w.mergeBack({ resolutions: { a: { default: fallback, tables: { r: { rows: third.map((id) => ({ pk: { id }, take })) } } } } });
      expect(counts(file)).toEqual(expected);
    }
  });
});

describe("resolveConflicts applies a decision only to what was decided on", () => {
  async function oneConflict() {
    const file = await db();
    const w = await attached(file);
    await w.executeInstance("a", "UPDATE p SET price = 111 WHERE id = 1");
    await w.executeInstance("a", "UPDATE p SET price = 333 WHERE id = 3");
    await w.saveWork("mine");
    await on(file, "main", ["UPDATE p SET price = 122 WHERE id = 1"]);
    return { file, w, conflicts: await read(w), sandbox: () => inspect.scalar(file, w.sandboxBranchName, "SELECT dolt_hashof('HEAD')") };
  }
  const changes: [string, string][] = [
    ["the source changed the decided row again", "UPDATE p SET price = 999 WHERE id = 1"],
    ["the source changed another column of it", "UPDATE p SET sku = 'new' WHERE id = 1"],
    ["a new conflict appeared", "UPDATE p SET price = 303 WHERE id = 3"],
    ["the conflict is gone", "UPDATE p SET price = 111 WHERE id = 1"]
  ];
  for (const [label, sql] of changes) {
    it(`refuses when ${label}, and changes nothing`, async () => {
      const { file, w, conflicts, sandbox } = await oneConflict();
      const before = sandbox();
      await on(file, "main", [sql]);
      const rows = main(file, "SELECT * FROM p");
      const e = await caught(resolveConflicts(w, conflicts, all(conflicts, "sandbox")));
      expect(e instanceof WorkspaceOperationError && e.conflictsChanged && refusalOf(e)).toBe("conflicts");
      expect(sandbox()).toBe(before);
      expect(main(file, "SELECT * FROM p")).toEqual(rows);
      const again = await read(w); // deciding again works, also with nothing left to decide
      await resolveConflicts(w, again, all(again, "sandbox"));
      expect(main(file, "SELECT price FROM p WHERE id IN (1, 3) ORDER BY id")).toEqual([{ price: 111 }, { price: 333 }]);
    });
  }

  it("syncFromSource({ conflicts }) refuses the same way", async () => {
    const { file, w, conflicts, sandbox } = await oneConflict();
    const before = sandbox();
    await on(file, "main", ["UPDATE p SET price = 303 WHERE id = 3"]);
    const e = await caught(w.syncFromSource({ resolutions: { a: { default: "source" } }, conflicts }));
    expect(e instanceof WorkspaceOperationError && e.conflictsChanged).toBe(true);
    expect(sandbox()).toBe(before);
    expect((await w.syncFromSource({ resolutions: { a: { default: "source" } }, conflicts: await read(w) }))[0]?.status).toBe("succeeded");
  });

  it("changes no database when one of two is refused", async () => {
    const dir = makeTempDir();
    const files = [await db(SCHEMA, dir, "x.db"), await db(SCHEMA, dir, "y.db")] as const;
    const w = await attached(...files);
    for (const id of ["a", "b"]) await w.executeInstance(id, "UPDATE p SET price = 1 WHERE id = 1");
    await w.saveWork("mine");
    for (const f of files) await on(f, "main", ["UPDATE p SET price = 2 WHERE id = 1"]);
    const conflicts = await read(w);
    await on(files[1], "main", ["UPDATE p SET price = 3 WHERE id = 1"]);
    const heads = () => files.map((f) => inspect.scalar(f, w.sandboxBranchName, "SELECT dolt_hashof('HEAD')"));
    const before = heads();
    await caught(resolveConflicts(w, conflicts, all(conflicts, "sandbox")));
    expect(heads()).toEqual(before);
  });

  it("a decision that breaks a constraint changes nothing: the next mergeBack still reports the conflict", async () => {
    const file = await db();
    const w = await attached(file);
    await w.executeInstance("a", "INSERT INTO p VALUES (9, 'S', 1)");
    await w.saveWork("mine");
    await on(file, "main", ["INSERT INTO p VALUES (9, 'T', 2), (8, 'S', 3)"]);
    for (const decide of [(c: RowConflict): ConflictDecision => ({ conflictId: c.conflictId, take: "sandbox" }),
      (c: RowConflict): ConflictDecision => ({ conflictId: c.conflictId, take: "columns", columns: { sku: "sandbox", price: "source" } })]) {
      const conflicts = await read(w);
      const e = await caught(resolveConflicts(w, conflicts, conflicts.map(decide)));
      expect(e instanceof WorkspaceOperationError && !e.partial).toBe(true);
      expect(refusalOf(await caught(w.mergeBack()))).toBe("conflicts");
      expect(await w.queryInstance("a", "SELECT * FROM p WHERE id = 9")).toEqual([{ id: 9, sku: "S", price: 1 }]);
    }
    expect(main(file, "SELECT count(*) AS n FROM p WHERE sku = 'S'")).toEqual([{ n: 1 }]);
  });
});

describe("resolveConflicts keeps values and names exact", () => {
  it("BLOBs, integers above 2^53, and keys without a type", async () => {
    const big = 9007199254740993n;
    const file = await db("CREATE TABLE v(k PRIMARY KEY, n, note TEXT)");
    await on(file, "main", ["INSERT INTO v VALUES (?, ?, 'a'), (?, ?, 'a'), (?, ?, 'a')", [big, big, big + 1n, 0, 1, new Uint8Array([1])]]);
    const w = await attached(file);
    await w.executeBatch("a", [
      { sql: "UPDATE v SET n = ?, note = 'mine' WHERE k = ?", params: [big + 10n, big] },
      { sql: "DELETE FROM v WHERE k = ?", params: [big + 1n] },
      { sql: "UPDATE v SET n = ?, note = 'mine' WHERE k = 1", params: [new Uint8Array([1, 2, 255])] }
    ]);
    await w.saveWork("mine");
    await on(file, "main", ["UPDATE v SET n = 5, note = 'theirs'"]);
    const conflicts = await read(w);
    expect(conflicts.length).toBe(3);
    await resolveConflicts(w, conflicts, conflicts.map((c): ConflictDecision =>
      c.sandbox === null ? { conflictId: c.conflictId, take: "sandbox" } : { conflictId: c.conflictId, take: "columns", columns: { n: "sandbox", note: "source" } }));
    expect(main(file, "SELECT typeof(k) AS tk, CAST(k AS TEXT) AS k, typeof(n) AS tn, CASE typeof(n) WHEN 'blob' THEN hex(n) ELSE CAST(n AS TEXT) END AS n, note FROM v ORDER BY v.k")).toEqual([
      { tk: "integer", k: "1", tn: "blob", n: "0102FF", note: "theirs" },
      { tk: "integer", k: String(big), tn: "integer", n: String(big + 10n), note: "theirs" }
    ]);
  });

  it("columns named like Object.prototype members and like DoltLite's own columns need a choice too", async () => {
    const file = await db("CREATE TABLE c(id INTEGER PRIMARY KEY, constructor TEXT, diff_type TEXT); INSERT INTO c VALUES (1, 'x', 'x');");
    const w = await attached(file);
    await w.executeInstance("a", "UPDATE c SET constructor = 'mine', diff_type = 'mine'");
    await w.saveWork("mine");
    await on(file, "main", ["UPDATE c SET constructor = 'theirs', diff_type = 'theirs'"]);
    const conflicts = await read(w);
    const id = conflicts[0]!.conflictId;
    expect(code(await caught(resolveConflicts(w, conflicts, [{ conflictId: id, take: "columns", columns: { diff_type: "source" } as never }])))).toBe("INVALID_ARGUMENT");
    await resolveConflicts(w, conflicts, [{ conflictId: id, take: "columns", columns: { constructor: "sandbox", diff_type: "source" } as never }]);
    expect(main(file, "SELECT * FROM c")).toEqual([{ id: 1, constructor: "mine", diff_type: "theirs" }]);
  });

  it("works when both sides added a column, and swaps unique values", async () => {
    const file = await db();
    const w = await attached(file);
    await w.executeInstance("a", "ALTER TABLE p ADD COLUMN mine TEXT; UPDATE p SET sku = 't' WHERE id = 1; UPDATE p SET sku = 'A', mine = 'm' WHERE id = 2; UPDATE p SET sku = 'B' WHERE id = 1");
    await w.saveWork("mine");
    await on(file, "main", ["ALTER TABLE p ADD COLUMN theirs TEXT"], ["UPDATE p SET sku = 'X' || id, theirs = 't' WHERE id < 3"]);
    const conflicts = await read(w);
    await resolveConflicts(w, conflicts, all(conflicts, "sandbox"));
    expect(main(file, "SELECT id, sku, mine FROM p WHERE id < 3 ORDER BY id")).toEqual([{ id: 1, sku: "B", mine: null }, { id: 2, sku: "A", mine: "m" }]);
  });
});

describe("a resolution never commits a constraint violation", () => {
  const plans: [string, { force?: boolean; resolutions?: ResolutionPlan }][] = [
    ["force", { force: true }], ["a default", { resolutions: { a: { default: "sandbox" } } }], ["a table choice", { resolutions: { a: { tables: { p: "sandbox" } } } }]
  ];
  for (const [label, options] of plans) {
    it(`mergeBack with ${label}`, async () => {
      const file = await db();
      const w = await attached(file);
      await w.executeInstance("a", "INSERT INTO p VALUES (9, 'S', 1)");
      await w.saveWork("mine");
      await on(file, "main", ["INSERT INTO p VALUES (9, 'T', 2), (8, 'S', 3)"]);
      const before = inspect.scalar(file, "main", "SELECT dolt_hashof('HEAD')");
      expect(refusalOf(await caught(w.mergeBack(options)))).toBe("constraints");
      expect(inspect.scalar(file, "main", "SELECT dolt_hashof('HEAD')")).toBe(before);
      expect(inspect.scalar(file, "main", "PRAGMA integrity_check")).toBe("ok");
    });
  }
});

describe("the guard looks into stored SQL and unsafe diff tables", () => {
  it("refuses version-control calls in triggers, views, defaults and checks", async () => {
    const w = await attached(await db());
    const agent = w.agentView();
    for (const sql of [
      "CREATE TRIGGER t AFTER INSERT ON p BEGIN SELECT dolt_checkout('main'); END",
      "CREATE TRIGGER t AFTER INSERT ON p BEGIN SELECT \"DOLT_Reset\" /* x */ ('--hard'); END",
      "CREATE VIEW v AS SELECT [dolt_commit]('-Am', 'x')",
      "CREATE TABLE d(a DEFAULT (dolt_branch('x')))",
      "ALTER TABLE p ADD COLUMN z TEXT DEFAULT (dolt_gc())"
    ]) expect(code(await caught(agent.executeInstance("a", sql))), sql).toBe("NOT_ALLOWED_IN_WORKSPACE");
    for (const sql of [
      "CREATE VIEW ok1 AS SELECT * FROM dolt_log('main')", "CREATE VIEW ok2 AS SELECT dolt_hashof('HEAD') AS h, 'dolt_checkout' AS note",
      "CREATE TRIGGER ok3 AFTER INSERT ON p BEGIN UPDATE p SET price = 1 WHERE id = new.id; END"
    ]) await agent.executeInstance("a", sql);
  });

  it("tables called stat and summary: diff says that rows are unavailable, and SQL cannot reach the unsafe form", async () => {
    const w = await attached(await db("CREATE TABLE stat(id INTEGER PRIMARY KEY, a TEXT); CREATE TABLE summary(id INTEGER PRIMARY KEY, a TEXT);"));
    await w.executeInstance("a", "INSERT INTO stat VALUES (1, 'x'); INSERT INTO summary VALUES (1, 'x')");
    const [d] = await w.diff({ includeRows: true, includeUncommitted: true });
    expect(d!.tables.map((t) => [t.name, t.rowsUnavailable, t.rows, t.stat?.rows_added])).toEqual([["stat", true, undefined, 1], ["summary", true, undefined, 1]]);
    for (const sql of [
      "SELECT * FROM dolt_diff_stat", "SELECT * FROM main.[Dolt_Diff_Stat] WHERE to_commit = 'WORKING'", "SELECT * FROM 'dolt_diff_summary'", "SELECT * FROM dolt_diff_stat()",
      "PRAGMA table_info(dolt_diff_stat)"
    ]) expect(code(await caught(w.queryInstance("a", sql))), sql).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect((await w.queryInstance("a", "SELECT dolt_diff_stat.rows_added FROM dolt_diff_stat('HEAD', 'WORKING')")).length).toBe(2);
    await w.saveWork("rows");
    expect((await w.diff({ includeRows: true }))[0]!.tables.every((t) => t.rowsUnavailable === true)).toBe(true);
    await w.destroy({ discard: true });
  });
});

describe("options and arguments", () => {
  it("refuses a misspelled option instead of ignoring it", async () => {
    const file = await db();
    const w = await attached(file);
    await w.executeInstance("a", "UPDATE p SET price = 1 WHERE id = 1");
    await w.saveWork("mine");
    const x = (o: object) => o as never;
    const calls: [string, () => unknown][] = [
      ["mergeBack", () => w.mergeBack(x({ validat: () => ["no"] }))], ["plan", () => w.mergeBack({ resolutions: { a: x({ table: {} }) } })],
      ["plan rows", () => w.mergeBack({ resolutions: { a: { tables: { p: x({ row: [] }) } } } })], ["plan row", () => w.mergeBack({ resolutions: { a: { tables: { p: { rows: [x({ pk: { id: 1 }, taek: "source" })] } } } } })],
      ["previewMerge", () => w.previewMerge(x({ includRows: true }))], ["sync", () => w.syncFromSource(x({ forc: true }))], ["diff", () => w.diff(x({ incldeRows: true }))],
      ["log", () => w.log(x({ limt: 1 }))], ["destroy", () => w.destroy(x({ discrad: true }))], ["detach", () => w.detachInstance("a", x({ kep: true }))],
      ["attach", () => w.attachInstance("z", file, x({ resum: true }))], ["batch", () => w.executeBatch("a", [x({ sql: "SELECT 1", param: [] })])],
      ["workspace", () => new Workspace(x({ sandboxBranch: "ws-x" }))], ["create", () => createDatabase(path.join(path.dirname(file), "n.db"), x({ schem: "" }))],
      ["compare", () => compareRevisions(file, "main", "main", x({ tabels: [] }))], ["branch", () => createBranch(file, "b", x({ from: "main", prefx: "" }))],
      ["null", () => w.diff(null as never)], ["tables text", () => w.diff({ tables: "p" as never })], ["resolve", () => resolveConflicts(w, {} as never, [])], ["read", () => readConflicts(w, {} as never)],
      ["validate result", () => w.mergeBack({ validate: () => "no" as never })]
    ];
    for (const [label, call] of calls) expect(code(await caught((async () => call())())), label).toBe("INVALID_ARGUMENT");
    expect(main(file, "SELECT price FROM p WHERE id = 1")).toEqual([{ price: 100 }]);
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.endsWith(".db"))).toEqual(["p.db"]);
  });

  it("refuses a NUL in a path and a sandbox name DoltLite would refuse, and leaves nothing behind", async () => {
    const file = await db();
    const dir = path.dirname(file);
    const files = () => fs.readdirSync(dir).filter((n) => n !== ".p.db-lock"); // DoltLite's own lock file
    const before = files();
    expect(code(await caught(createDatabase(path.join(dir, "a\0b"))))).toBe("INVALID_ARGUMENT");
    for (const name of ["ws-a b", "ws-a[b]", "ws-a\0", "ws-\u{1F600}"]) {
      const e = await caught((async () => new Workspace({ defaultSourceBranch: "main", sandboxBranchName: name }).attachInstance("a", file))());
      expect(code(e), name).toBe("INVALID_SANDBOX_NAME");
    }
    expect(files()).toEqual(before);
  });
});

describe("diff, comparison and housekeeping", () => {
  it("diff rows have the columns their own commits had, whatever main or the uncommitted state has", async () => {
    const file = await db("CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT); INSERT INTO t VALUES (1,'x'); CREATE TABLE u(id INTEGER PRIMARY KEY, b TEXT, c TEXT); INSERT INTO u VALUES (1,'b','c')");
    await createBranch(file, "dev", { from: "main" });
    await on(file, "dev", ["ALTER TABLE t ADD COLUMN extra TEXT"], ["UPDATE t SET extra = 'keep'"]);
    const w = new Workspace({ defaultSourceBranch: "dev" });
    onCleanup(() => w.destroy({ discard: true }));
    await w.attachInstance("a", file);
    const rowsOf = async (uncommitted: boolean) => Object.fromEntries((await w.diff({ includeRows: true, includeUncommitted: true }))[0]!.tables.filter((t) => (t.uncommitted === true) === uncommitted).map((t) => [t.name, t.rows]));
    await w.executeInstance("a", "DROP TABLE t");
    expect((await rowsOf(true)).t).toMatchObject([{ from_id: 1, from_a: "x", from_extra: "keep", to_extra: null, to_commit: "WORKING", diff_type: "removed" }]);
    await w.executeInstance("a", "UPDATE u SET c = 'C2'");
    await w.saveWork("dropped t, changed u.c");
    await w.executeInstance("a", "ALTER TABLE u DROP COLUMN c");
    expect(await rowsOf(false)).toMatchObject({ t: [{ from_id: 1, from_a: "x", from_extra: "keep", diff_type: "removed" }], u: [{ from_id: 1, from_c: "c", to_c: "C2", diff_type: "modified" }] });
    expect((await rowsOf(true)).u).toMatchObject([{ from_c: "C2", to_c: null }]);
  });

  it("diff rows keep the values of a dropped column, committed and uncommitted", async () => {
    const w = await attached(await db());
    await w.executeInstance("a", "ALTER TABLE p DROP COLUMN price; UPDATE p SET sku = 'Z' WHERE id = 1; DELETE FROM p WHERE id = 2");
    const rowsOf = async (o: object) => (await w.diff({ includeRows: true, ...o }))[0]!.tables[0]!.rows as Record<string, unknown>[];
    const pick = (rows: Record<string, unknown>[]) => rows.filter((r) => r.from_id !== 3).map((r) => [r.from_id, r.from_sku, r.from_price, r.to_sku, r.to_price]);
    const expected = [[1, "A", 100, "Z", null], [2, "B", 200, null, null]];
    expect(pick(await rowsOf({ includeUncommitted: true }))).toEqual(expected);
    await w.saveWork("dropped");
    expect(pick(await rowsOf({}))).toEqual(expected);
  });

  it("compareRevisions with a table that was called stat", async () => {
    const file = await db("CREATE TABLE stat(id INTEGER PRIMARY KEY, a TEXT); INSERT INTO stat VALUES (1, 'x')");
    await createBranch(file, "b", { from: "main" });
    await on(file, "b", ["ALTER TABLE stat RENAME TO figures"], ["UPDATE figures SET a = 'y'"]);
    const r = await compareRevisions(file, "main", "b", { includeRows: true });
    expect(r.tables.map((t) => [t.name, t.previousName, t.rowsModified, t.rowsUnavailable])).toEqual([["figures", "stat", 1, true]]);
  });

  it("a changed primary key is a schema conflict", async () => {
    const file = await db("CREATE TABLE t(id INTEGER PRIMARY KEY, k INTEGER); INSERT INTO t VALUES (1, 1)");
    const w = await attached(file);
    await w.executeInstance("a", "CREATE TABLE t2(id INTEGER, k INTEGER, PRIMARY KEY(id, k)); INSERT INTO t2 SELECT * FROM t; DROP TABLE t; ALTER TABLE t2 RENAME TO t");
    await w.saveWork("key");
    await on(file, "main", ["INSERT INTO t VALUES (2, 2)"]);
    expect((await w.previewMerge()).instances[0]!.schemaConflicts[0]!.table).toBe("t");
    const e = await caught(w.mergeBack());
    expect(refusalOf(e)).toBe("schema");
    expect((e as WorkspaceOperationError).reports[0]!.schemaConflicts[0]!.table).toBe("t");
  });

  it("listDatabases skips compaction's temporary file and leaves the folder and the temporary folder as they were", async () => {
    const file = await db();
    fs.copyFileSync(file, `${file}-gc-tmp`);
    const lock = path.join(path.dirname(file), ".p.db-lock");
    fs.rmSync(lock, { force: true });
    const before = fs.readdirSync(path.dirname(file));
    expect(await listDatabases(path.dirname(file))).toEqual({ databases: [{ name: "p.db", path: file }], problems: [] });
    expect(fs.readdirSync(path.dirname(file))).toEqual(before);
  });

  it("compactDatabase removes the record of a sandbox that no longer exists", async () => {
    const file = await db();
    await on(file, "main", ["SELECT dolt_tag('doltlite-workspace/source/ws-gone', 'HEAD', '-m', '{\"v\":1,\"sources\":[\"main\"]}')"], ["UPDATE p SET price = 1"]);
    const w = await attached(file);
    await w.close();
    await compactDatabase(file);
    expect(main(file, "SELECT tag_name FROM dolt_tags")).toEqual([{ tag_name: `doltlite-workspace/source/${w.sandboxBranchName}` }]);
  });
});

describe("many callers", () => {
  it("timers run while queued work of many workspaces is done", async () => {
    const files = await Promise.all(Array.from({ length: 12 }, () => db()));
    const workspaces = await Promise.all(files.map((f) => attached(f)));
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 1);
    await Promise.all(workspaces.map(async (w, i) => {
      // work until the timer has run often enough: a fast machine needs more statements for that. Without turns it never does, and the limit ends it
      for (let n = 0; n < 5 || (turns < 5 && n < 500); n++) await w.executeInstance("a", "UPDATE p SET price = ?", [i * 1000 + n]);
      await w.saveWork("work");
      await w.mergeBack();
    }));
    clearInterval(timer);
    expect(turns).toBeGreaterThanOrEqual(5); // a count, not a duration: neither a busy nor a fast machine must fail it
  });

  it("files are prepared in path order whatever the attach order", async () => {
    const dir = makeTempDir();
    const [x, y] = [await db(SCHEMA, dir, "x.db"), await db(SCHEMA, dir, "y.db")];
    const w = await attached(y, x);
    for (const id of ["a", "b"]) await w.executeInstance(id, "UPDATE p SET price = 1");
    await w.saveWork("mine");
    const points: string[] = [];
    setFaultHook(w, (p) => { points.push(p); });
    expect((await w.mergeBack()).map((o) => o.instanceId)).toEqual(["a", "b"]);
    expect(points.filter((p) => p.startsWith("afterPrepare"))).toEqual(["afterPrepare:b", "afterPrepare:a"]);
  });
});
