import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import type { MergeBackOptions } from "../../src/types.js";

const T3 = { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);", seed: "INSERT INTO t VALUES (1,'base'),(2,'base'),(3,'base');" };

async function world(o: { schema?: string; seed?: string; sandbox: string; source: string } & { name?: string }) {
  const { file } = fixture({ noBranch: true, name: o.name ?? "w.db", schema: o.schema ?? T3.schema, seed: o.seed ?? T3.seed });
  const other = fixture({ noBranch: true, name: "clean.db" }).file;
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  await ws.attachInstance("a", file);
  await ws.attachInstance("b", other);
  await ws.executeInstance("a", o.sandbox);
  await ws.executeInstance("b", "INSERT INTO t VALUES (50,'clean b')");
  await ws.saveWork("sandbox work");
  const peer = openDb(file, "main");
  peer.exec(o.source);
  peer.prepare("SELECT dolt_commit('-Am','source work')").get();
  peer.close();
  return { ws, file, other };
}

const CONFLICT_ALL = {
  sandbox: "UPDATE t SET v='sb' || id; INSERT INTO t VALUES (10,'sandbox only')",
  source: "UPDATE t SET v='src' || id; INSERT INTO t VALUES (100,'source only')"
};

const rowsOf = (file: string, sql = "SELECT id, v FROM t ORDER BY id") => inspect.rows(file, "main", sql);

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

describe("table-level resolutions and force (T04, D3a, D3b)", () => {
  it("[T04] a table choice of sandbox takes the sandbox rows; non-conflicting source edits are kept (D3b)", async () => {
    const { ws, file, other } = await world(CONFLICT_ALL);
    const outcomes = await ws.mergeBack({ resolutions: { a: { tables: { t: "sandbox" } } } });
    expect(outcomes.map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
    expect(rowsOf(file)).toEqual([{ id: 1, v: "sb1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
    expect(rowsOf(other, "SELECT v FROM t WHERE id = 50")).toEqual([{ v: "clean b" }]);
    expect(inspect.isDirty(file, "main")).toBe(false);
  });

  it("[T04] a table choice of source keeps the source rows and still brings in the sandbox's other changes", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    await ws.mergeBack({ resolutions: { a: { tables: { t: "source" } } } });
    expect(rowsOf(file)).toEqual([{ id: 1, v: "src1" }, { id: 2, v: "src2" }, { id: 3, v: "src3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
  });

  it("the instance default applies to every conflicted table without its own choice", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    await ws.mergeBack({ resolutions: { a: { default: "source" } } });
    expect(rowsOf(file, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
  });

  it("[T04] force: true lets the sandbox win on conflicting rows only (D3b)", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    await ws.mergeBack({ force: true });
    expect(rowsOf(file)).toEqual([{ id: 1, v: "sb1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
  });

  it("[T04] explicit resolutions take precedence over force", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    await ws.mergeBack({ force: true, resolutions: { a: { tables: { t: "source" } } } });
    expect(rowsOf(file, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
    const w2 = await world({ ...CONFLICT_ALL, name: "w2.db" });
    await w2.ws.mergeBack({ force: true, resolutions: { a: { default: "source" } } });
    expect(rowsOf(w2.file, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
  });

  it("without a plan the conflict still blocks, and a plan naming a table that does not exist is refused (ISSUE R-1)", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    const err = await thrown<WorkspaceOperationError>(ws.mergeBack());
    expect(err.reports[0]?.dataConflicts).toEqual([{ table: "t", count: 3 }]);
    const unknown = await thrown<LibraryError>(ws.mergeBack({ resolutions: { a: { tables: { other_table: "sandbox" } } } }));
    expect(unknown.code).toBe("INVALID_ARGUMENT");
    expect(unknown.message).toContain('"other_table", which does not exist');
    expect(rowsOf(file, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
  });

  it("validates the plan before anything runs: unknown instance, bad side, malformed table choice", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    const before = inspect.branchHead(file, "main");
    const bad: MergeBackOptions[] = [
      { resolutions: { nope: { default: "sandbox" } } },
      { resolutions: { a: { default: "ours" as unknown as "sandbox" } } },
      { resolutions: { a: { tables: { t: "theirs" as unknown as "sandbox" } } } },
      { resolutions: { a: { tables: { t: {} as unknown as { rows: [] } } } } },
      { resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "x" as unknown as "sandbox" }] } } } } }
    ];
    for (const options of bad) expect((await thrown<LibraryError>(ws.mergeBack(options))).code).toBe("INVALID_ARGUMENT");
    expect(inspect.branchHead(file, "main")).toBe(before);
    expect((await thrown<LibraryError>(ws.mergeBack("x" as unknown as MergeBackOptions))).code).toBe("INVALID_ARGUMENT");
  });
});

describe("row-level resolutions (T34, D30)", () => {
  it("[T34] both sides modified: named rows follow their choice, unnamed rows follow the default, and the rest still blocks", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    const rows = [{ pk: { id: 1 }, take: "sandbox" as const }, { pk: { id: 2 }, take: "source" as const }];
    const blocked = await thrown<WorkspaceOperationError>(ws.mergeBack({ resolutions: { a: { tables: { t: { rows } } } } }));
    expect(blocked.reports[0]?.dataConflicts).toEqual([{ table: "t", count: 1 }]); // id 3 is unnamed and has no default
    expect(rowsOf(file, "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "src1" }]);
    await ws.mergeBack({ resolutions: { a: { default: "sandbox", tables: { t: { rows } } } } });
    expect(rowsOf(file)).toEqual([{ id: 1, v: "sb1" }, { id: 2, v: "src2" }, { id: 3, v: "sb3" }, { id: 10, v: "sandbox only" }, { id: 100, v: "source only" }]);
  });

  it("[T34] unnamed rows follow force when nothing else says otherwise", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    await ws.mergeBack({ force: true, resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "source" }] } } } } });
    expect(rowsOf(file, "SELECT id, v FROM t WHERE id <= 3 ORDER BY id")).toEqual([{ id: 1, v: "src1" }, { id: 2, v: "sb2" }, { id: 3, v: "sb3" }]);
  });

  it("[T34] the source removed a row the sandbox changed: take the sandbox re-inserts it, take the source keeps it deleted", async () => {
    const mk = () => ({ sandbox: "UPDATE t SET v='sandbox edit' WHERE id = 1", source: "DELETE FROM t WHERE id = 1" });
    const a = await world({ ...mk(), name: "a.db" });
    await a.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } } });
    expect(rowsOf(a.file, "SELECT id, v FROM t WHERE id = 1")).toEqual([{ id: 1, v: "sandbox edit" }]);
    const b = await world({ ...mk(), name: "b.db" });
    await b.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "source" }] } } } } });
    expect(rowsOf(b.file, "SELECT id FROM t WHERE id = 1")).toEqual([]);
  });

  it("[T34] the sandbox removed a row the source changed: take the sandbox deletes it, take the source keeps the source row", async () => {
    const mk = () => ({ sandbox: "DELETE FROM t WHERE id = 1", source: "UPDATE t SET v='source edit' WHERE id = 1" });
    const a = await world({ ...mk(), name: "a.db" });
    await a.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } } });
    expect(rowsOf(a.file, "SELECT id FROM t WHERE id = 1")).toEqual([]);
    const b = await world({ ...mk(), name: "b.db" });
    await b.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "source" }] } } } } });
    expect(rowsOf(b.file, "SELECT id, v FROM t WHERE id = 1")).toEqual([{ id: 1, v: "source edit" }]);
  });

  it("[T34] a user column whose name collides with a conflict-table column is mapped by position", async () => {
    const schema = "CREATE TABLE t(id INTEGER PRIMARY KEY, diff_type TEXT NOT NULL, our_diff_type_1 TEXT);";
    const seed = "INSERT INTO t VALUES (1,'base','x');";
    const { ws, file } = await world({ schema, seed, sandbox: "UPDATE t SET diff_type='sb', our_diff_type_1='sbx' WHERE id=1", source: "UPDATE t SET diff_type='src', our_diff_type_1='srcx' WHERE id=1" });
    await ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } } });
    expect(rowsOf(file, "SELECT diff_type, our_diff_type_1 FROM t")).toEqual([{ diff_type: "sb", our_diff_type_1: "sbx" }]);
  });

  it("[T34] a keyless table cannot be resolved row by row (INVALID_ARGUMENT), but table-level works", async () => {
    const schema = "CREATE TABLE t(a TEXT, b TEXT);";
    const seed = "INSERT INTO t VALUES ('k','base');";
    const mk = (name: string) => world({ schema, seed, name, sandbox: "UPDATE t SET b='sb'", source: "UPDATE t SET b='src'" });
    const a = await mk("a.db");
    const before = inspect.branchHead(a.file, "main");
    const err = await thrown<LibraryError>(a.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { a: "k" }, take: "sandbox" }] } } } } }));
    expect(err.code).toBe("INVALID_ARGUMENT");
    expect(err.message).toContain("no primary key");
    expect(inspect.branchHead(a.file, "main")).toBe(before);
    expect(inspect.isDirty(a.file, "main")).toBe(false);
    await a.ws.mergeBack({ resolutions: { a: { tables: { t: "sandbox" } } } });
    expect(rowsOf(a.file, "SELECT b FROM t")).toEqual([{ b: "sb" }]);
  });

  it("[T34] a pk that matches no conflict row, a wrong pk shape and a duplicate are INVALID_ARGUMENT and change nothing", async () => {
    const { ws, file } = await world(CONFLICT_ALL);
    const before = inspect.branchHead(file, "main");
    const cases = [
      [{ pk: { id: 999 }, take: "sandbox" as const }],
      [{ pk: { id: 1, extra: 2 }, take: "sandbox" as const }],
      [{ pk: {}, take: "sandbox" as const }],
      [{ pk: { id: 1 }, take: "sandbox" as const }, { pk: { id: 1 }, take: "source" as const }]
    ];
    for (const rows of cases) {
      const err = await thrown<LibraryError>(ws.mergeBack({ resolutions: { a: { tables: { t: { rows } } } } }));
      expect(err.code).toBe("INVALID_ARGUMENT");
      expect(inspect.branchHead(file, "main")).toBe(before);
      expect(inspect.isDirty(file, "main")).toBe(false);
    }
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (300,'connections are free')")).toMatchObject({ changes: 1 });
  });

  it("[T34] composite and text primary keys, BLOBs and large integers are carried over exactly", async () => {
    const schema = "CREATE TABLE t(region TEXT NOT NULL, n INTEGER NOT NULL, big INTEGER, img BLOB, PRIMARY KEY(region, n));";
    const seed = "INSERT INTO t VALUES ('eu',1,1,x'00'),('us',2,2,x'00');";
    const { ws, file } = await world({
      schema, seed,
      sandbox: "UPDATE t SET big = 9007199254740993, img = x'0aff' WHERE region='eu'; UPDATE t SET big = 20 WHERE region='us'",
      source: "UPDATE t SET big = 111, img = x'ff' WHERE region='eu'; UPDATE t SET big = 222 WHERE region='us'"
    });
    await ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { region: "eu", n: 1 }, take: "sandbox" }, { pk: { region: "us", n: 2 }, take: "source" }] } } } } });
    const rows = inspect.rows(file, "main", "SELECT region, n, big, img FROM t ORDER BY region");
    expect(rows[0]?.big).toBe(9007199254740992); // the inspect reader is not in big-int mode
    expect(inspect.rows(file, "main", "SELECT CAST(big AS TEXT) AS s, hex(img) AS h FROM t WHERE region='eu'")).toEqual([{ s: "9007199254740993", h: "0AFF" }]);
    expect(inspect.rows(file, "main", "SELECT big FROM t WHERE region='us'")).toEqual([{ big: 222 }]);
  });

  it("[D30] writing the real table fires the user's triggers (documented, not prevented)", async () => {
    const schema = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE audit(note TEXT); CREATE TRIGGER trg AFTER UPDATE ON t BEGIN INSERT INTO audit VALUES ('updated ' || new.id); END;";
    const mk = (name: string) => world({ schema, seed: "INSERT INTO t VALUES (1,'base');", name, sandbox: "UPDATE t SET v='sb' WHERE id=1", source: "UPDATE t SET v='src' WHERE id=1" });
    // the sandbox's own update and the source's own update each fired the trigger once
    const keep = await mk("keep.db");
    await keep.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "source" }] } } } } });
    expect(rowsOf(keep.file, "SELECT note FROM audit")).toHaveLength(2);
    // taking the sandbox's row writes the real table, which fires the trigger one more time
    const take = await mk("take.db");
    await take.ws.mergeBack({ resolutions: { a: { tables: { t: { rows: [{ pk: { id: 1 }, take: "sandbox" }] } } } } });
    expect(rowsOf(take.file, "SELECT note FROM audit")).toHaveLength(3);
  });
});
