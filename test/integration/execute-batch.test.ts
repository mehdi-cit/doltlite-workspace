// executeBatch: several parameterized statements as one atomic unit, under the guard.
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError } from "../../src/errors.js";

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
    expect(await ws.executeBatch("p", [])).toEqual({ changes: 0, lastInsertRowid: 0 });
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
