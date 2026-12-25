// What the library does with a file whose LAST commit did not reach the disk completely, as after a power loss (GUIDE 12
// "Durability"). The damage is made by hand on a copy of a real file; no power was cut. The last write stores one long, unique
// value, so it can be found in the file without knowing the file format.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { openDb } from "../support/driver.js";
import { createDatabase } from "../../src/create-database.js";
import { compactDatabase } from "../../src/maintenance.js";
import { Workspace } from "../../src/workspace.js";

const SANDBOX = "ws-durability";
const MARKER = "Q".repeat(4000);

function workspace(): Workspace {
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName: SANDBOX, busyTimeoutMs: 300 });
  onCleanup(() => ws.close());
  return ws;
}

/**
 * Row 1 is in the first commit, row 2 is merged into main, row 3 is saved in the sandbox but not merged, and row 4 is the last
 * write. Returns the bytes of the file right after that write, and where its value starts in them.
 */
async function history(): Promise<{ bytes: Buffer; at: number }> {
  const file = await createDatabase(path.join(makeTempDir(), "a.db"), { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'first')" });
  const ws = workspace();
  await ws.attachInstance("a", file);
  await ws.executeInstance("a", "INSERT INTO t VALUES (2, 'merged')");
  await ws.saveWork("row 2");
  await ws.mergeBack();
  await ws.executeInstance("a", "INSERT INTO t VALUES (3, 'saved')");
  await ws.saveWork("row 3");
  await ws.executeInstance("a", "INSERT INTO t VALUES (4, ?)", [MARKER]);
  const bytes = fs.readFileSync(file);
  await ws.close();
  const at = bytes.indexOf(MARKER);
  expect(at).toBeGreaterThan(0); // the driver stores the value as it is; if not, this test can no longer damage it
  return { bytes, at };
}

function copy(bytes: Buffer): string {
  const file = path.join(makeTempDir(), "a.db");
  fs.writeFileSync(file, bytes);
  return file;
}

function onMain(file: string): { ids: unknown[]; messages: unknown[] } {
  const db = openDb(file, "main");
  try {
    return {
      ids: (db.prepare("SELECT id FROM t ORDER BY id").all() as { id: unknown }[]).map((r) => r.id),
      messages: (db.prepare("SELECT message FROM dolt_log").all() as { message: unknown }[]).map((r) => r.message)
    };
  } finally { db.close(); }
}

const sandboxIds = async (ws: Workspace): Promise<unknown[]> => ((await ws.queryInstance("a", "SELECT id FROM t ORDER BY id")) as { id: unknown }[]).map((r) => r.id);

async function failureOf(work: Promise<unknown>): Promise<{ retryable?: boolean; message: string; outcomes?: { error?: { retryable?: boolean } }[] }> {
  try { await work; } catch (e) { return e as Error; }
  throw new Error("the call succeeded");
}

/** A normal attach, edit, saveWork, mergeBack; main must then hold exactly the rows that survived and the new one. */
async function workAndMerge(file: string): Promise<void> {
  const ws = workspace();
  await ws.attachInstance("a", file, { resume: true });
  expect(await sandboxIds(ws)).toEqual([1, 2, 3]);
  await ws.executeInstance("a", "INSERT INTO t VALUES (5, 'after')");
  await ws.saveWork("row 5");
  await ws.mergeBack();
  expect(onMain(file).ids).toEqual([1, 2, 3, 5]);
  await ws.destroy();
}

describe("a last commit that is not completely on the disk", () => {
  it("the whole file, as a killed process leaves it: the last write is there, still uncommitted", async () => {
    const { bytes } = await history();
    const ws = workspace();
    await ws.attachInstance("a", copy(bytes), { resume: true });
    expect(await sandboxIds(ws)).toEqual([1, 2, 3, 4]);
    expect((await ws.status())[0]?.uncommitted.map((u) => u.table_name)).toEqual(["t"]);
  });

  it("cut off in the middle: the previous state is there and writes work", async () => {
    const { bytes, at } = await history();
    const file = copy(bytes.subarray(0, at + MARKER.length / 2));
    expect(onMain(file).ids).toEqual([1, 2]);
    await workAndMerge(file);
  });

  it("content lost but the end of the commit kept: reads work, every write says busy until compactDatabase", async () => {
    const { bytes, at } = await history();
    const damaged = Buffer.from(bytes).fill(0, at, at + MARKER.length);
    const file = copy(damaged);

    const before = onMain(file);
    expect(before.ids).toEqual([1, 2]);
    expect(before.messages).toContain("Initial schema");
    expect(before.messages.length).toBeGreaterThan(1); // the merge commit is still there

    const ws = workspace();
    await ws.attachInstance("a", file, { resume: true });
    expect(await sandboxIds(ws)).toEqual([1, 2, 3]); // the previous state: without row 4
    expect(await failureOf(ws.executeInstance("a", "INSERT INTO t VALUES (5, 'after')"))).toMatchObject({ retryable: true, message: expect.stringContaining("database is locked") });
    const merge = await failureOf(ws.mergeBack()); // row 3 is still to be merged
    expect(merge.retryable === true || merge.outcomes?.some((o) => o.error?.retryable === true) === true).toBe(true);
    await ws.close();

    // waiting and reopening do not help, also for a new sandbox
    const other = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 300 });
    onCleanup(() => other.close());
    expect(await failureOf(other.attachInstance("a", file))).toMatchObject({ retryable: true });
    await other.close();
    expect(onMain(file).ids).toEqual([1, 2]);

    await compactDatabase(file);
    expect(onMain(file)).toEqual(before);
    await workAndMerge(file);
  });
});
