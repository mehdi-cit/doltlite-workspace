// R4: compareRevisions.
import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { commitOn, fixture } from "../support/kit.js";
import * as inspect from "../support/inspect.js";
import { LibraryError, compareRevisions, createBranch } from "../../src/index.js";

const SCHEMA = `CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE gone(id INTEGER PRIMARY KEY); CREATE TABLE ren(id INTEGER PRIMARY KEY, v TEXT);
CREATE TABLE pk(a INT, b INT, PRIMARY KEY(a)); CREATE TABLE stat(id INTEGER PRIMARY KEY); CREATE TABLE "we ird""t"(id INTEGER PRIMARY KEY); CREATE TABLE same(id INTEGER PRIMARY KEY); CREATE TABLE ix(id INTEGER PRIMARY KEY, a);`;
const SEED = "INSERT INTO t VALUES (1,'a'),(2,'b'),(3,'c'); INSERT INTO gone VALUES (1),(2); INSERT INTO ren VALUES (1,'x'),(2,'y'); INSERT INTO pk VALUES (1,1);";

async function build(): Promise<string> {
  const { file } = fixture({ noBranch: true, schema: SCHEMA, seed: SEED });
  await createBranch(file, "A", { from: "main" });
  await createBranch(file, "B", { from: "main" });
  commitOn(file, "A", "INSERT INTO t VALUES (4,'onA')", "A");
  commitOn(file, "B", `UPDATE t SET v='z' WHERE id=1; DELETE FROM t WHERE id=3; DROP TABLE gone; ALTER TABLE ren RENAME TO ren2; UPDATE ren2 SET v='q' WHERE id=1;
    DROP TABLE pk; CREATE TABLE pk(a INT, b INT, PRIMARY KEY(a,b)); INSERT INTO pk VALUES (1,1); INSERT INTO stat VALUES (1); INSERT INTO "we ird""t" VALUES (1);
    CREATE TABLE fresh(id INTEGER PRIMARY KEY); CREATE INDEX i1 ON ix(a); CREATE VIEW vw AS SELECT 1 a; CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END`, "B");
  return file;
}

describe("compareRevisions", () => {
  it("reports rows and schema per table, both directions, without changing the file", async () => {
    const file = await build();
    const bytes = fs.readFileSync(file);
    const ab = await compareRevisions(file, "A", "B", { includeRows: true });
    expect(ab.before).toEqual({ revision: "A", commit: inspect.branchHead(file, "A") });
    expect(ab.identical).toBe(false);
    const brief = (c: typeof ab) => Object.fromEntries(c.tables.map((t) => [t.name, [t.change, t.rowsAdded, t.rowsRemoved, t.rowsModified, t.schemaChanged]]));
    expect(brief(ab)).toEqual({
      fresh: ["added", 0, 0, 0, true], gone: ["removed", 0, 2, 0, true], ix: ["modified", 0, 0, 0, true], pk: ["modified", 1, 1, 0, true],
      ren2: ["renamed", 0, 0, 1, true], stat: ["modified", 1, 0, 0, false], t: ["modified", 0, 2, 1, false], 'we ird"t': ["modified", 1, 0, 0, false]
    });
    const table = (n: string) => ab.tables.find((t) => t.name === n);
    expect(table("ren2")?.previousName).toBe("ren");
    expect(table("pk")?.primaryKeyChanged).toBe(true);
    expect(table("stat")?.rowsUnavailable).toBe(true);
    expect(table("stat")?.rows).toBeUndefined();
    const types = (rows: unknown[] | undefined) => (rows as { diff_type: string }[]).map((r) => r.diff_type).sort();
    expect(types(table("t")?.rows)).toEqual(["modified", "removed", "removed"]);
    expect(types(table("ren2")?.rows)).toEqual(["modified"]);
    expect((table("t")?.rows as Record<string, unknown>[]).find((r) => r.diff_type === "modified")).toMatchObject({ from_v: "a", to_v: "z" });
    expect(ab.schema.map((s) => [s.kind, s.name, s.change])).toEqual([
      ["table", "fresh", "added"], ["table", "gone", "removed"], ["index", "i1", "added"], ["table", "pk", "modified"], ["table", "ren2", "renamed"], ["trigger", "tr", "added"], ["view", "vw", "added"]
    ]);
    const gone = ab.schema.find((s) => s.name === "gone");
    expect([gone?.before?.startsWith("CREATE TABLE gone"), gone?.after]).toEqual([true, null]);

    const ba = await compareRevisions(file, "B", "A");
    for (const t of ba.tables) {
      const other = ab.tables.find((x) => x.name === t.name || x.previousName === t.name);
      expect([t.rowsAdded, t.rowsRemoved, t.rowsModified]).toEqual([other?.rowsRemoved, other?.rowsAdded, other?.rowsModified]);
    }
    expect(ba.tables.length).toBe(ab.tables.length);
    expect(ba.tables.every((t) => t.rows === undefined)).toBe(true);
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it("a branch with itself has no difference; commits and sandboxes can be compared; uncommitted edits are not included", async () => {
    const { file } = fixture({ onWs: "INSERT INTO t VALUES (3,'s')" });
    const main = String(inspect.branchHead(file, "main"));
    expect(await compareRevisions(file, "main", "main")).toEqual({ before: { revision: "main", commit: main }, after: { revision: "main", commit: main }, identical: true, tables: [], schema: [] });
    expect((await compareRevisions(file, main, "ws-a")).tables.map((t) => t.rowsAdded)).toEqual([1]);
  });

  it("limits rows and tables, and refuses unknown revisions and bad options", async () => {
    const { file } = fixture({ noBranch: true });
    await createBranch(file, "big", { from: "main" });
    commitOn(file, "big", "WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<509) INSERT INTO t SELECT i,'x' FROM n; CREATE TABLE u(id INTEGER PRIMARY KEY)", "big");
    const rows = async (o: object) => (await compareRevisions(file, "main", "big", { includeRows: true, tables: ["t"], ...o })).tables;
    expect((await rows({})).map((t) => [t.name, t.rowsAdded, t.rows?.length])).toEqual([["t", 500, 100]]);
    const id = (t: { rows?: unknown[] } | undefined) => (t?.rows as { to_id: number }[]).map((r) => r.to_id);
    expect([...id((await rows({ limit: 2 }))[0]), ...id((await rows({ limit: 2, offset: 2 }))[0])]).toEqual(id((await rows({ limit: 4 }))[0]));
    const code = (p: Promise<unknown>) => p.then(() => "none", (e: unknown) => (e as LibraryError).code);
    expect(await code(compareRevisions(file, "nope", "main"))).toBe("REVISION_MISSING");
    expect(await code(compareRevisions(file, "main", "b".repeat(40)))).toBe("REVISION_MISSING");
    expect(await code(compareRevisions(file, "main", "WORKING"))).toBe("REVISION_MISSING");
    expect(await code(compareRevisions(file, "main", "big", { limit: -1 }))).toBe("INVALID_ARGUMENT");
    expect(await code(compareRevisions(file, "main", "big", { tables: "t" as never }))).toBe("INVALID_ARGUMENT");
  });
});

describe("the rows show the columns of both sides, whatever the default branch looks like", () => {
  it("columns only one or both sides have, dropped on the default branch, a renamed table, a changed primary key, a table without a key", async () => {
    const { file } = fixture({ noBranch: true, schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, old TEXT); CREATE TABLE r(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE p(id INTEGER PRIMARY KEY, pv TEXT); CREATE TABLE k(x INT, y TEXT); CREATE TABLE pk(a INT, b INT, PRIMARY KEY(a)); CREATE TABLE stat(a INT, b INT, PRIMARY KEY(a));",
      seed: "INSERT INTO t VALUES (1,'a','o'),(2,'b','p'); INSERT INTO r VALUES (1,'x'); INSERT INTO p VALUES (1,'x'); INSERT INTO k VALUES (1,'one'); INSERT INTO pk VALUES (3,1),(1,2),(2,3); INSERT INTO stat VALUES (1,1),(2,2);" });
    await createBranch(file, "A", { from: "main" });
    await createBranch(file, "B", { from: "main" });
    commitOn(file, "A", "ALTER TABLE t ADD COLUMN n TEXT; UPDATE t SET n='1'; CREATE TABLE onlyA(id INTEGER PRIMARY KEY, z TEXT); INSERT INTO onlyA VALUES (1,'za')", "A");
    commitOn(file, "B", `ALTER TABLE t ADD COLUMN n TEXT; ALTER TABLE t ADD COLUMN extra TEXT; UPDATE t SET n='2', extra='B'; ALTER TABLE t DROP COLUMN old;
      ALTER TABLE r RENAME TO r2; ALTER TABLE r2 ADD COLUMN w TEXT; UPDATE r2 SET w='new'; ALTER TABLE p RENAME TO p2; UPDATE p2 SET pv='changed'; ALTER TABLE k ADD COLUMN q TEXT; INSERT INTO k VALUES (1,'one','q'),(1,'one','q');
      DROP TABLE pk; CREATE TABLE pk(a INT, b INT, c INT, PRIMARY KEY(b,a)); INSERT INTO pk VALUES (3,1,7),(1,2,8),(2,3,9); DROP TABLE stat; CREATE TABLE stat(a INT, b INT, PRIMARY KEY(a,b)); INSERT INTO stat VALUES (1,1),(2,2),(3,3)`, "B");
    commitOn(file, "main", "ALTER TABLE t DROP COLUMN a; DROP TABLE k", "main went on");

    const read = async (before: string, after: string, o = {}) => {
      const c = await compareRevisions(file, before, after, { includeRows: true, ...o });
      return (n: string) => {
        const t = c.tables.find((x) => x.name === n);
        const rows = (t?.rows as Record<string, unknown>[] | undefined)?.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !/_commit(_date)?$/.test(k))));
        return { counts: [t?.rowsAdded, t?.rowsRemoved, t?.rowsModified], rows };
      };
    };
    const ab = await read("A", "B");
    expect(ab("t").rows?.[0]).toEqual({ from_id: 1, from_a: "a", from_old: "o", from_n: "1", from_extra: null, to_id: 1, to_a: "a", to_old: null, to_n: "2", to_extra: "B", diff_type: "modified" });
    // DoltLite sees a rename only when the columns stay the same (and no other removed table has the same ones); otherwise one table is removed and another added
    expect(ab("r").rows).toEqual([{ from_id: 1, from_v: "x", to_id: null, to_v: null, diff_type: "removed" }]);
    expect(ab("r2").rows).toEqual([{ from_id: null, from_v: null, from_w: null, to_id: 1, to_v: "x", to_w: "new", diff_type: "added" }]);
    expect(ab("p2").rows).toEqual([{ from_id: 1, from_pv: "x", to_id: 1, to_pv: "changed", diff_type: "modified" }]);
    expect(ab("onlyA").rows).toEqual([{ from_id: 1, from_z: "za", to_id: null, to_z: null, diff_type: "removed" }]);
    const pk = ab("pk");
    expect(pk.counts).toEqual([3, 3, 0]);
    expect(pk.rows?.filter((r) => r.diff_type === "added").map((r) => [r.to_a, r.to_b, r.to_c]).sort()).toEqual([[1, 2, 8], [2, 3, 9], [3, 1, 7]]);
    expect(pk.rows?.filter((r) => r.diff_type === "removed").map((r) => [r.from_a, r.from_b]).sort()).toEqual([[1, 2], [2, 3], [3, 1]]);
    expect(ab("stat")).toEqual({ counts: [3, 2, 0], rows: undefined });
    expect(ab("k").rows?.filter((r) => r.to_q === "q").length).toBe(2);
    const ba = await read("B", "A");
    expect(ba("t").rows?.[0]).toMatchObject({ from_n: "2", from_extra: "B", to_n: "1", to_old: "o", to_extra: null });
    expect(ba("stat").counts).toEqual([2, 3, 0]);
    // paging walks both sides in step
    expect((await read("A", "B", { limit: 1, offset: 1 }))("t").rows?.map((r) => [r.from_id, r.from_n, r.to_id, r.to_extra])).toEqual([[2, "1", 2, "B"]]);
  });

  it("after a primary key change the counts agree with the listed rows, also when the default branch has dropped the table", async () => {
    const { file } = fixture({ noBranch: true, schema: "CREATE TABLE pk(a INT PRIMARY KEY, b INT)", seed: "INSERT INTO pk VALUES (1,1),(2,2)" });
    await createBranch(file, "A", { from: "main" });
    await createBranch(file, "B", { from: "main" });
    commitOn(file, "B", "DROP TABLE pk; CREATE TABLE pk(a INT, b INT PRIMARY KEY); INSERT INTO pk VALUES (1,1),(2,2),(3,3)", "B");
    commitOn(file, "main", "DROP TABLE pk", "main dropped it");
    for (const [x, y, counts] of [["A", "B", [1, 0, 0]], ["B", "A", [0, 1, 0]]] as const) {
      const t = (await compareRevisions(file, x, y, { includeRows: true })).tables[0];
      expect([t?.primaryKeyChanged, t?.rowsAdded, t?.rowsRemoved, t?.rowsModified, t?.rows?.length]).toEqual([true, ...counts, 1]);
    }
  });
});
