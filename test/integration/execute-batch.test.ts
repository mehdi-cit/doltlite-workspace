// executeBatch: several parameterized statements as one atomic unit, under the guard.
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError } from "../../src/errors.js";
import { toJsonValue } from "../../src/internal/json.js";

async function attached(): Promise<{ ws: Workspace; file: string }> {
  const { file } = fixture({ noBranch: true });
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* already gone */ } });
  await ws.attachInstance("p", file);
  return { ws, file };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `native:${(e as Error).message}`; }
}

const values = async (ws: Workspace) => ((await ws.queryInstance("p", "SELECT id, v FROM t ORDER BY id")) as { id: number; v: string }[]);
const BASE = [{ id: 1, v: "base" }, { id: 2, v: "base" }];

describe("executeBatch", () => {
  it("runs every statement with its own parameters and reports the total changes", async () => {
    const { ws } = await attached();
    const r = await ws.executeBatch("p", [
      { sql: "INSERT INTO t VALUES (?, ?)", params: [3, "three"] },
      { sql: "UPDATE t SET v = ? WHERE id = ?", params: ["one", 1] },
      { sql: "DELETE FROM t WHERE id = ?", params: [2] }
    ]);
    expect(r.changes).toBe(3);
    expect(await values(ws)).toEqual([{ id: 1, v: "one" }, { id: 3, v: "three" }]);
  });

  it("is atomic: a failing statement rolls back the ones before it", async () => {
    const { ws } = await attached();
    const code = await codeOf(ws.executeBatch("p", [
      { sql: "UPDATE t SET v = ? WHERE id = ?", params: ["changed", 1] },
      { sql: "INSERT INTO t VALUES (?, ?)", params: [9, null] } // NOT NULL
    ]));
    expect(code.startsWith("native:")).toBe(true);
    expect(await values(ws)).toEqual(BASE);
    expect((await ws.status())[0]?.uncommitted).toEqual([]);
  });

  it("rolls back when the guard refuses a statement in the middle", async () => {
    const { ws, file } = await attached();
    expect(await codeOf(ws.executeBatch("p", [
      { sql: "UPDATE t SET v = ? WHERE id = ?", params: ["changed", 1] },
      { sql: "SELECT dolt_commit('-Am', ?)", params: ["escape"] }
    ]))).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await values(ws)).toEqual(BASE);
    expect(inspect.rows(file, "main", "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "base" }]);
  });

  it("validates every entry before running anything", async () => {
    const { ws } = await attached();
    const bad: [unknown, string][] = [
      [[{ sql: "UPDATE t SET v = 'a' WHERE id = 1; UPDATE t SET v = 'b' WHERE id = 2" }], "INVALID_ARGUMENT"], // two statements in one entry
      [[{ sql: "UPDATE t SET v = ? WHERE id = ?", params: ["x"] }], "INVALID_ARGUMENT"],                      // too few parameters
      [[{ sql: "UPDATE t SET v = ? WHERE id = 1", params: [undefined] }], "INVALID_ARGUMENT"],                 // undefined parameter
      [[{ sql: "" }], "INVALID_ARGUMENT"],
      [[null], "INVALID_ARGUMENT"],
      ["not an array", "INVALID_ARGUMENT"],
      [[{ sql: "UPDATE t SET v = 'ok' WHERE id = 1" }, { sql: "BEGIN" }], "TRANSACTION_CONTROL_NOT_ALLOWED"]
    ];
    for (const [statements, expected] of bad) {
      expect(await codeOf(ws.executeBatch("p", statements as never)), JSON.stringify(statements)).toBe(expected);
    }
    expect(await values(ws)).toEqual(BASE);
  });

  it("does nothing for an empty list", async () => {
    const { ws } = await attached();
    expect(await ws.executeBatch("p", [])).toEqual({ changes: 0, lastInsertRowid: 0, results: [] });
  });

  it("is on the agent view and on a standalone instance", async () => {
    const { ws, file } = await attached();
    await ws.agentView().executeBatch("p", [{ sql: "UPDATE t SET v = ? WHERE id = ?", params: ["agent", 1] }]);
    expect((await values(ws))[0]).toEqual({ id: 1, v: "agent" });

    const standalone = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    try {
      await standalone.executeBatch([{ sql: "UPDATE t SET v = ? WHERE id = ?", params: ["direct", 2] }]);
      expect(await standalone.query("SELECT v FROM t WHERE id = 2")).toEqual([{ v: "direct" }]);
    } finally {
      await standalone.close();
    }
  });
});

describe("executeBatch results", () => {
  it("returns one entry per statement, in order, with the rows of RETURNING", async () => {
    const { ws } = await attached();
    const r = await ws.executeBatch("p", [
      { sql: "INSERT INTO t(v) VALUES (?) RETURNING id", params: ["three"] },
      { sql: "UPDATE t SET v = ? WHERE id < ?", params: ["old", 3] },
      { sql: "INSERT INTO t VALUES (?, ?)", params: [10, "ten"] },
      { sql: "SELECT id, v FROM t WHERE id >= ? ORDER BY id", params: [3] },
      { sql: "DELETE FROM t WHERE id = ? RETURNING id, v", params: [99] }
    ]);
    expect(r).toEqual({
      changes: 4,
      lastInsertRowid: 10,
      results: [
        { changes: 1, lastInsertRowid: 3, rows: [{ id: 3 }] },
        { changes: 2, lastInsertRowid: 3 }, // inserts nothing: still the id of the insert before it
        { changes: 1, lastInsertRowid: 10 },
        { changes: 0, lastInsertRowid: 10, rows: [{ id: 3, v: "three" }, { id: 10, v: "ten" }] },
        { changes: 0, lastInsertRowid: 10, rows: [] }
      ]
    });
    expect("rows" in r.results[1]!).toBe(false);
  });

  it("counts the rows changed by triggers and foreign-key cascades, and the entries add up to the total", async () => {
    const { file } = fixture({ noBranch: true });
    const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    onCleanup(() => db.close());
    await db.execute("PRAGMA foreign_keys = ON");
    await db.execute("CREATE TABLE log(id INTEGER PRIMARY KEY, note TEXT); CREATE TABLE child(id INTEGER PRIMARY KEY, t INTEGER REFERENCES t(id) ON DELETE CASCADE); CREATE TRIGGER noted AFTER INSERT ON t BEGIN INSERT INTO log(note) VALUES (new.v); END;");
    const r = await db.executeBatch([
      { sql: "INSERT INTO t VALUES (3, 'x')" },                 // the row and the trigger's row
      { sql: "INSERT INTO t VALUES (4, 'y') RETURNING id" },    // the same, through the other path
      { sql: "INSERT INTO child VALUES (1, 3), (2, 3)" },
      { sql: "DELETE FROM t WHERE id = 3" }                     // the row and the two cascaded ones
    ]);
    expect(r.results.map((x) => x.changes)).toEqual([2, 2, 2, 3]);
    expect(r.changes).toBe(9);
  });

  it("gives rows and ids that are exact and JSON-safe like executeInstance's: integers beyond 2^53 and BLOBs", async () => {
    const { ws } = await attached();
    await ws.executeInstance("p", "CREATE TABLE b(id INTEGER PRIMARY KEY, n INTEGER, data BLOB)");
    const insert = "INSERT INTO b VALUES (?, ?, ?) RETURNING id, n, data";
    const params = (id: bigint) => [id, 9007199254740993n, new Uint8Array([0, 1, 255])];
    const single = await ws.executeInstance("p", insert, params(9007199254740995n));
    const [batched] = (await ws.executeBatch("p", [{ sql: insert, params: params(9007199254740997n) }])).results;
    expect(toJsonValue(batched!.rows)).toEqual([{ id: "9007199254740997", n: "9007199254740993", data: { $base64: "AAH/" } }]);
    expect(toJsonValue(single.rows)).toEqual([{ id: "9007199254740995", n: "9007199254740993", data: { $base64: "AAH/" } }]);
    expect(batched!.lastInsertRowid).toBe("9007199254740997");
    expect(() => JSON.stringify(toJsonValue(batched))).not.toThrow();
  });

  it("executeInstance and executeBatch give the exact id of a plain insert beyond 2^53, too", async () => {
    const { ws } = await attached();
    const single = await ws.executeInstance("p", "INSERT INTO t VALUES (?, 'a')", [9007199254740995n]);
    expect(single).toEqual({ changes: 1, lastInsertRowid: "9007199254740995" });
    const batch = await ws.executeBatch("p", [{ sql: "INSERT INTO t VALUES (?, 'b')", params: [9007199254740997n] }]);
    expect(batch.lastInsertRowid).toBe("9007199254740997");
    expect(await ws.executeInstance("p", "INSERT INTO t VALUES (3, 'c')")).toEqual({ changes: 1, lastInsertRowid: 3 });
  });

  it("a failing statement after a RETURNING one gives no results and leaves nothing behind", async () => {
    const { ws } = await attached();
    let result: unknown = "no result";
    const code = await codeOf(ws.executeBatch("p", [
      { sql: "INSERT INTO t VALUES (3, 'gone') RETURNING id" },
      { sql: "INSERT INTO t VALUES (1, 'duplicate')" }
    ]).then((r) => { result = r; }));
    expect(code.startsWith("native:")).toBe(true);
    expect(result).toBe("no result");
    expect(await values(ws)).toEqual(BASE);
    expect((await ws.status())[0]?.uncommitted).toEqual([]);
  });

  it("returns the rows through the agent view and on a standalone instance", async () => {
    const { ws, file } = await attached();
    const agent = await ws.agentView().executeBatch("p", [{ sql: "INSERT INTO t(v) VALUES ('agent') RETURNING id" }]);
    expect(agent.results[0]?.rows).toEqual([{ id: 3 }]);

    const standalone = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
    onCleanup(() => standalone.close());
    const direct = await standalone.executeBatch([{ sql: "UPDATE t SET v = 'direct' WHERE id = 2 RETURNING v" }]);
    expect(direct.results[0]?.rows).toEqual([{ v: "direct" }]);
  });
});
