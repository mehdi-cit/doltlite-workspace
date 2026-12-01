// ISSUE R-1: the helpers every application used to copy: readConflicts, refusalOf, resolveConflicts (per column, by rebasing),
// constraint-violation rows in previews, setFaultHook (official fault injection) and findSandbox.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { createDatabase } from "../../src/create-database.js";
import { findSandbox } from "../../src/maintenance.js";
import { readConflicts, refusalOf, resolveConflicts, setFaultHook, type ConflictDecision, type RowConflict } from "../../src/conflicts.js";

const SCHEMA = "CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, price INTEGER NOT NULL); " +
  "INSERT INTO p VALUES (1,'A','one',100),(2,'B','two',200),(3,'C','three',300);";

async function db(dir: string, name = "p.db"): Promise<string> {
  const file = path.join(dir, name);
  await createDatabase(file, { schema: SCHEMA, committer: { name: "Test" } });
  return file;
}
async function peer(file: string, sql: string, params: unknown[] = []): Promise<void> {
  const p = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer: { name: "Peer" } });
  try { await p.execute(sql, params); await p.add(); await p.commit("peer"); } finally { await p.close(); }
}
function ws(): Workspace {
  const w = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await w.destroy({ discard: true }); } catch { /* gone */ } });
  return w;
}
async function caught(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error("expected a failure");
}
const main = (file: string, sql: string) => inspect.rows(file, "main", sql);

/** The whole-row pitfall plus a delete-vs-modify and a both-added conflict, in one file. */
async function threeConflicts(): Promise<{ w: Workspace; file: string; conflicts: RowConflict[] }> {
  const dir = makeTempDir();
  const file = await db(dir);
  const w = ws();
  await w.attachInstance("p", file);
  await w.executeBatch("p", [
    { sql: "UPDATE p SET price = ? WHERE id = 1", params: [111] },      // mine: price
    { sql: "DELETE FROM p WHERE id = 2" },                              // mine: delete
    { sql: "INSERT INTO p VALUES (9, 'M', 'mine', 900)" }               // mine: new id 9
  ]);
  await w.saveWork("mine");
  await peer(file, "UPDATE p SET price = 122, name = 'ONE' WHERE id = 1");   // theirs: price AND name
  await peer(file, "UPDATE p SET price = 222 WHERE id = 2");                 // theirs: changes the row I deleted
  await peer(file, "INSERT INTO p VALUES (9, 'T', 'theirs', 990)");          // theirs: same id 9
  const conflicts = await readConflicts(w, await w.previewMerge({ includeRows: true }));
  return { w, file, conflicts };
}

describe("readConflicts", () => {
  it("returns orientation-free records with kinds, per-column defaults and whole-row losses", async () => {
    const { conflicts } = await threeConflicts();
    const byKey = Object.fromEntries(conflicts.map((c) => [String(c.key.id), c]));
    expect(conflicts.map((c) => c.conflictId).sort()).toEqual(['p/p/{"id":1}', 'p/p/{"id":2}', 'p/p/{"id":9}']);

    const one = byKey["1"]!;
    expect(one.kind).toBe("both-modified");
    expect(one.allowedResolutions).toEqual(["sandbox", "source", "columns"]);
    const col = (c: RowConflict, name: string) => c.columns.find((x) => x.column === name)!;
    expect(col(one, "price")).toMatchObject({ base: 100, sandbox: 111, source: 122, conflicting: true, defaultChoice: null });
    expect(col(one, "name")).toMatchObject({ base: "one", sandbox: "one", source: "ONE", sandboxChanged: false, sourceChanged: true, conflicting: false, defaultChoice: "source" });
    expect(one.wholeRowLoses.sandbox.sort()).toEqual(["name", "price"]);   // taking my row reverts their name (the pitfall)
    expect(one.wholeRowLoses.source).toEqual(["price"]);

    const two = byKey["2"]!;
    expect(two.kind).toBe("sandbox-deleted-source-modified");
    expect(two.sandbox).toBeNull();
    expect(two.allowedResolutions).toEqual(["sandbox", "source"]);

    const nine = byKey["9"]!;
    expect(nine.kind).toBe("both-added");
    expect(nine.base).toBeNull();
  });

  it("refuses a preview without enough rows", async () => {
    const { w } = await threeConflicts();
    const e = await caught(readConflicts(w, await w.previewMerge({ includeRows: true, rowLimit: 1 })));
    expect(e instanceof LibraryError && e.code === "INVALID_ARGUMENT" && /rowLimit/.test(e.message)).toBe(true);
  });
});

describe("resolveConflicts", () => {
  it("per column keeps their name and my price; whole rows delete and replace; the decisions are the audit trail", async () => {
    const { w, file, conflicts } = await threeConflicts();
    const decisions: ConflictDecision[] = [
      { conflictId: 'p/p/{"id":1}', take: "columns", columns: { price: "sandbox" } },   // name follows its default: source
      { conflictId: 'p/p/{"id":2}', take: "sandbox" },                                  // keep my delete
      { conflictId: 'p/p/{"id":9}', take: "columns", columns: { sku: "sandbox", name: "sandbox", price: "source" } }
    ];
    const outcomes = await resolveConflicts(w, conflicts, decisions);
    expect(outcomes.map((o) => o.status)).toEqual(["succeeded"]);
    expect(main(file, "SELECT id, sku, name, price FROM p ORDER BY id")).toEqual([
      { id: 1, sku: "A", name: "ONE", price: 111 },          // their name kept (no pitfall), my price
      { id: 3, sku: "C", name: "three", price: 300 },
      { id: 9, sku: "M", name: "mine", price: 990 }          // mixed per column
    ]);
    const messages = main(file, "SELECT message FROM dolt_log").map((r) => String(r.message));
    expect(messages.some((m) => m.startsWith("resolve 3 conflict(s): p/p/"))).toBe(true);
  });

  it("validates decisions strictly before changing anything", async () => {
    const { w, file, conflicts } = await threeConflicts();
    const headBefore = inspect.scalar(file, "main", "SELECT dolt_hashof('HEAD')");
    const sandboxBefore = inspect.scalar(file, w.sandboxBranchName, "SELECT dolt_hashof('HEAD')");
    const ok: ConflictDecision[] = [
      { conflictId: 'p/p/{"id":1}', take: "sandbox" }, { conflictId: 'p/p/{"id":2}', take: "source" }, { conflictId: 'p/p/{"id":9}', take: "source" }
    ];
    const bad: [string, unknown][] = [
      ["missing", ok.slice(0, 2)],
      ["unknown id", [...ok.slice(0, 2), { conflictId: "p/p/{\"id\":99}", take: "source" }]],
      ["duplicate", [...ok, ok[0]]],
      ["columns on a deleted row", [ok[0], { conflictId: 'p/p/{"id":2}', take: "columns", columns: {} }, ok[2]]],
      ["required column missing", [{ conflictId: 'p/p/{"id":1}', take: "columns", columns: {} }, ok[1], ok[2]]],
      ["unknown column", [{ conflictId: 'p/p/{"id":1}', take: "columns", columns: { price: "sandbox", nope: "source" } }, ok[1], ok[2]]],
      ["bad side", [{ conflictId: 'p/p/{"id":1}', take: "columns", columns: { price: "mine" } }, ok[1], ok[2]]],
      ["extra property", [{ ...ok[0], why: "x" }, ok[1], ok[2]]],
      ["bad take", [{ conflictId: 'p/p/{"id":1}', take: "both" }, ok[1], ok[2]]],
      ["not an array", "nope"]
    ];
    for (const [label, decisions] of bad) {
      const e = await caught(resolveConflicts(w, conflicts, decisions as ConflictDecision[]));
      expect(e instanceof LibraryError && e.code === "INVALID_ARGUMENT", `${label}: ${String((e as Error).message)}`).toBe(true);
    }
    expect(inspect.scalar(file, "main", "SELECT dolt_hashof('HEAD')")).toBe(headBefore);
    expect(inspect.scalar(file, w.sandboxBranchName, "SELECT dolt_hashof('HEAD')")).toBe(sandboxBefore);
  });

  it("resolves conflicts in two databases and merges both", async () => {
    const dir = makeTempDir();
    const a = await db(dir, "a.db");
    const b = await db(dir, "b.db");
    const w = ws();
    await w.attachInstance("a", a);
    await w.attachInstance("b", b);
    await w.executeInstance("a", "UPDATE p SET price = 1 WHERE id = 3");
    await w.executeInstance("b", "UPDATE p SET name = 'mine' WHERE id = 3");
    await w.saveWork("mine");
    await peer(a, "UPDATE p SET price = 2 WHERE id = 3");
    await peer(b, "UPDATE p SET name = 'theirs' WHERE id = 3");
    const conflicts = await readConflicts(w, await w.previewMerge({ includeRows: true }));
    expect(conflicts.map((c) => c.instanceId).sort()).toEqual(["a", "b"]);
    await resolveConflicts(w, conflicts, [
      { conflictId: 'a/p/{"id":3}', take: "source" },
      { conflictId: 'b/p/{"id":3}', take: "columns", columns: { name: "sandbox" } }
    ]);
    expect(main(a, "SELECT price FROM p WHERE id = 3")).toEqual([{ price: 2 }]);
    expect(main(b, "SELECT name FROM p WHERE id = 3")).toEqual([{ name: "mine" }]);
  });
});

describe("refusalOf, constraint rows and setFaultHook", () => {
  it("classifies conflicts, constraints, rules, partial and other", async () => {
    const { w } = await threeConflicts();
    expect(refusalOf(await caught(w.mergeBack()))).toBe("conflicts");
    expect(refusalOf(new Error("x"))).toBe("other");

    const dir = makeTempDir();
    const file = await db(dir);
    const w2 = ws();
    await w2.attachInstance("p", file);
    await w2.executeInstance("p", "INSERT INTO p VALUES (10, 'X', 'mine', 1)");
    await w2.saveWork("mine");
    await peer(file, "INSERT INTO p VALUES (11, 'X', 'theirs', 2)");
    expect(refusalOf(await caught(w2.mergeBack()))).toBe("constraints");
    // the clashing rows are in the preview now (no hand-written dolt_at_<table> query needed)
    const cv = (await w2.previewMerge({ includeRows: true })).instances[0]!.constraintViolations[0]!;
    expect(cv.table).toBe("p");
    const rows = (cv.rows ?? []) as { id: number; sku: string; violation_type: string; violation_info: string }[];
    expect(rows.map((r) => r.id).sort()).toEqual([10, 11]);
    expect(rows.every((r) => r.sku === "X" && /unique/i.test(r.violation_type) && r.violation_info.includes("sku"))).toBe(true);

    const dir3 = makeTempDir();
    const file3 = await db(dir3);
    const w3 = ws();
    await w3.attachInstance("p", file3);
    await w3.executeInstance("p", "UPDATE p SET price = 5 WHERE id = 1");
    await w3.saveWork("mine");
    expect(refusalOf(await caught(w3.mergeBack({ validate: () => ["no"] })))).toBe("rules");
  });

  it("setFaultHook makes a real partial merge; removing it lets mergeBack finish", async () => {
    const dir = makeTempDir();
    const a = await db(dir, "a.db");
    const b = await db(dir, "b.db");
    const w = ws();
    await w.attachInstance("a", a);
    await w.attachInstance("b", b);
    await w.executeInstance("a", "UPDATE p SET price = 7 WHERE id = 1");
    await w.executeInstance("b", "UPDATE p SET price = 8 WHERE id = 1");
    await w.saveWork("mine");
    const points: string[] = [];
    setFaultHook(w, (point) => { points.push(point); if (point === "beforeCommit:b") throw new Error("injected"); });
    const e = await caught(w.mergeBack());
    expect(e instanceof WorkspaceOperationError && e.partial).toBe(true);
    expect(refusalOf(e)).toBe("partial");
    expect(points).toContain("afterPrepare:a");
    expect(main(a, "SELECT price FROM p WHERE id = 1")).toEqual([{ price: 7 }]);
    expect(main(b, "SELECT price FROM p WHERE id = 1")).toEqual([{ price: 100 }]);
    setFaultHook(w, undefined);
    const outcomes = await w.mergeBack();
    expect(outcomes.map((o) => `${o.instanceId}:${o.status}`)).toEqual(["a:skipped", "b:succeeded"]);
    expect(main(b, "SELECT price FROM p WHERE id = 1")).toEqual([{ price: 8 }]);
    expect(() => setFaultHook(w, "x" as never)).toThrow(LibraryError);
  });
});

describe("findSandbox", () => {
  it("finds one sandbox across files, reports a damaged file per file, and reads only", async () => {
    const dir = makeTempDir();
    const a = await db(dir, "a.db");
    const b = await db(dir, "b.db");
    const bad = path.join(dir, "bad.db");
    fs.writeFileSync(bad, "not a database ".repeat(40));
    const w = new Workspace({ defaultSourceBranch: "main", sandboxBranchName: "ws-find1" });
    onCleanup(async () => { try { await w.destroy({ discard: true }); } catch { /* gone */ } });
    await w.attachInstance("a", a);
    await w.executeInstance("a", "UPDATE p SET price = 1 WHERE id = 1");
    await w.saveWork("work");
    const found = await findSandbox("ws-find1", { a, b, bad });
    expect(found[0]).toMatchObject({ id: "a", sandbox: { name: "ws-find1", unmergedCommits: 1 } });
    expect(found[1]).toEqual({ id: "b" });
    expect(found[2]).toMatchObject({ id: "bad", error: { code: "NOT_A_DOLTLITE_DATABASE" } });
    expect(found[2]!.error!.message.includes(dir)).toBe(false);
    expect(await caught(findSandbox("", { a }))).toBeInstanceOf(LibraryError);
  });
});
