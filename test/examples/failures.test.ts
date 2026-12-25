// The error handling the README tells applications to copy (examples/always-on/failures.ts), against real failures.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { brokenAnchors, codeBlocks } from "../support/guide-docs.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { onCleanup } from "../support/tmp.js";
import { LIBRARY_ERROR_CODES, LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { setFaultHook } from "../../src/conflicts.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { ProcessCrashedError } from "../../src/isolated/index.js";
import { Workspace } from "../../src/workspace.js";
import { attempt, explain, type Failure } from "../../examples/always-on/failures.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8").replace(/\r\n/g, "\n");

/** A workspace with one saved change of row 1 in each file, and a list that records what reaches onFailure. */
async function edited(files = 1) {
  const paths = Array.from({ length: files }, () => fixture({ noBranch: true, schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE);", seed: "INSERT INTO t VALUES (1,'one'),(2,'two');" }).file);
  const ws = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 50 });
  onCleanup(() => ws.destroy({ discard: true }));
  for (const [i, file] of paths.entries()) {
    await ws.attachInstance(`f${i}`, file);
    await ws.executeInstance(`f${i}`, "UPDATE t SET v = 'mine' WHERE id = 1");
  }
  await ws.saveWork("mine");
  const seen: Failure[] = [];
  return { ws, paths, seen, onFailure: (f: Failure) => { seen.push(f); } };
}

async function colleague(file: string, sql: string): Promise<void> {
  const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
  try { await db.execute(sql); await db.add(); await db.commit("colleague"); } finally { await db.close(); }
}

describe("README: handling failures", () => {
  it("shows exactly the code of examples/always-on/failures.ts", () => {
    const code = fs.readFileSync(path.join(root, "examples", "always-on", "failures.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(codeBlocks(readme, "ts")).toContain(code);
  });

  it("has no broken link inside the README", () => {
    expect(brokenAnchors(readme)).toEqual([]);
  });

  it("names every error code in its table", () => {
    const table = readme.slice(readme.indexOf("\n## Errors\n"), readme.indexOf("\n## Handling failures"));
    expect(LIBRARY_ERROR_CODES.filter((c) => !table.includes(`\`${c}\``))).toEqual([]);
  });

  it("every library error, and anything else that can be thrown, gets an answer", () => {
    for (const code of LIBRARY_ERROR_CODES) expect(explain(new LibraryError(code, "x")).message, code).not.toBe("");
    for (const odd of [undefined, null, "text", 5, {}, new Error("x")]) expect(explain(odd).next).toBe("report");
    expect(explain(new ProcessCrashedError("job", 1, { exitCode: 1, signal: null, nativeCrash: false })).next).toBe("check");
  });

  it("a busy file: repeated, and reported once when it stays busy; the work is still there", async () => {
    const { ws, paths, seen, onFailure } = await edited();
    const peer = openDb(paths[0]!, "main");
    peer.exec("BEGIN IMMEDIATE");
    let calls = 0;
    const merge = () => { calls++; return ws.mergeBack(); };
    expect((await attempt(merge, onFailure)).ok).toBe(false);
    expect([calls, seen.map((f) => f.next)]).toEqual([3, ["repeat"]]);
    peer.exec("ROLLBACK");
    peer.close();
    expect((await attempt(merge, onFailure)).ok).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it("conflicting edits: a person decides, nothing is repeated", async () => {
    const { ws, paths, seen, onFailure } = await edited();
    await colleague(paths[0]!, "UPDATE t SET v = 'theirs' WHERE id = 1");
    let calls = 0;
    await attempt(() => { calls++; return ws.mergeBack(); }, onFailure);
    expect(calls).toBe(1);
    expect(seen).toMatchObject([{ next: "decide", details: ["f0: t"] }]);
  });

  it("a rule of the application, a constraint, and a constraint with a colleague's row: the user corrects the data", async () => {
    const { ws, paths, seen, onFailure } = await edited();
    await attempt(() => ws.mergeBack({ validate: () => ["row 1 is not allowed"] }), onFailure);
    await attempt(() => ws.executeInstance("f0", "INSERT INTO t VALUES (3, 'two')"), onFailure);
    await colleague(paths[0]!, "INSERT INTO t VALUES (9, 'mine')");
    await attempt(() => ws.mergeBack(), onFailure);
    expect(seen.map((f) => f.next)).toEqual(["correct", "correct", "correct"]);
    expect(seen[0]?.details).toEqual(["row 1 is not allowed"]);
  });

  it("a half-finished merge stays 'finish', although the repeated call no longer says partial, and can be finished", async () => {
    const { ws, seen, onFailure } = await edited(2);
    setFaultHook(ws, (point) => { if (point === "beforeCommit:f1") throw new Error("disk trouble"); });
    let last: unknown;
    const merge = () => ws.mergeBack().catch((e: unknown) => { last = e; throw e; });
    await attempt(merge, onFailure);
    expect((last as WorkspaceOperationError).partial).toBe(false); // the trap: f0 was skipped this time
    expect(seen.map((f) => f.next)).toEqual(["finish"]);
    setFaultHook(ws, undefined);
    expect((await attempt(merge, onFailure)).ok).toBe(true);
  });

  it("work that would be lost, and somebody's unfinished changes", async () => {
    const { ws, paths, seen, onFailure } = await edited();
    await attempt(() => ws.destroy(), onFailure);
    const db = new DoltLiteInstance(paths[0]!, doltliteAdapter, { branch: "main" });
    onCleanup(() => db.close());
    await db.execute("UPDATE t SET v = 'unfinished' WHERE id = 2");
    await attempt(() => ws.mergeBack(), onFailure);
    expect(seen.map((f) => [f.next, (f.error as LibraryError).code])).toEqual([["decide", "UNMERGED_WORK"], ["repeat", "SOURCE_DIRTY"]]);
  });
});
