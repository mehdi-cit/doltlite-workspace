// R5: mergeBack({ validate, validateTimeoutMs }).
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { commitOn, fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { LibraryError, Workspace, WorkspaceOperationError, readConflicts, refusalOf, resolveConflicts, type MergeValidationView } from "../../src/index.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

async function twoFiles() {
  const a = fixture({ noBranch: true }).file;
  const b = fixture({ noBranch: true }).file;
  const ws = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 500 });
  onCleanup(async () => { await ws.destroy({ discard: true }); });
  await ws.attachInstance("a", a);
  await ws.attachInstance("b", b);
  for (const id of ["a", "b"]) await ws.executeInstance(id, "INSERT INTO t VALUES (3,'mine')");
  await ws.saveWork("mine");
  return { ws, files: [a, b] };
}

describe("validateTimeoutMs", () => {
  it("aborts a validate that never ends: nothing changed, locks free, late reads and writes refused, the merge can be repeated", async () => {
    const { ws, files } = await twoFiles();
    const heads = files.map((f) => inspect.branchHead(f, "main"));
    const late: unknown[] = [];
    let finished!: () => void;
    const done = new Promise<void>((r) => { finished = r; });
    const validate = async (view: MergeValidationView) => {
      await view.query("a", "SELECT 1");
      await sleep(400);
      late.push(await caught(view.query("a", "SELECT 1")), await caught(ws.executeInstance("a", "DELETE FROM t")));
      finished();
      throw new Error("late failure");           // must not become an unhandled rejection
    };
    const e = await caught(ws.mergeBack({ validate, validateTimeoutMs: 50 }));
    expect(e).toBeInstanceOf(WorkspaceOperationError);
    const err = e as WorkspaceOperationError;
    expect([err.timedOut, err.partial, err.problems, refusalOf(err)]).toEqual([true, false, [], "timeout"]);
    expect(JSON.parse(JSON.stringify(err)).timedOut).toBe(true);
    expect(files.map((f) => inspect.branchHead(f, "main"))).toEqual(heads);
    for (const f of files) { const p = openDb(f, "main"); p.exec("BEGIN IMMEDIATE"); p.exec("ROLLBACK"); p.close(); }
    await done;
    expect(late.map((x) => (x as LibraryError).code)).toEqual(["INVALID_ARGUMENT", "INVALID_ARGUMENT"]);
    expect((await ws.mergeBack({ validate: () => [], validateTimeoutMs: 5000 })).map((o) => o.status)).toEqual(["succeeded", "succeeded"]);
    for (const f of files) expect(inspect.rows(f, "main", "SELECT id FROM t ORDER BY id").map((r) => r.id)).toEqual([1, 2, 3]);
  });

  it("a validate that blocks the thread past the limit is a timeout too, once it returns", async () => {
    const { ws } = await twoFiles();
    const validate = () => { const end = performance.now() + 120; while (performance.now() < end) { /* block */ } return []; };
    expect(refusalOf(await caught(ws.mergeBack({ validate, validateTimeoutMs: 20 })))).toBe("timeout");
  });

  it("what a late validate throws is ignored: it is a timeout", async () => {
    const { ws } = await twoFiles();
    const block = () => { const end = performance.now() + 120; while (performance.now() < end) { /* block */ } throw new Error("late"); };
    for (const validate of [block, async () => { await null; block(); }]) {
      expect(refusalOf(await caught(ws.mergeBack({ validate, validateTimeoutMs: 20 })))).toBe("timeout");
    }
  });

  it("within the limit nothing changes: problems, throws and success are as before", async () => {
    const { ws } = await twoFiles();
    expect(refusalOf(await caught(ws.mergeBack({ validate: () => ["no"], validateTimeoutMs: 5000 })))).toBe("rules");
    const boom = new Error("boom");
    expect(await caught(ws.mergeBack({ validate: () => { throw boom; }, validateTimeoutMs: 5000 }))).toBe(boom);
    expect(await caught(ws.mergeBack({ validate: () => { throw boom; } }))).toBe(boom);
    expect(refusalOf(await caught(ws.mergeBack({ validate: () => ["no"] })))).toBe("rules");
  });

  it("refuses a bad limit", async () => {
    const { ws } = await twoFiles();
    for (const ms of [0, -1, 1.5, NaN, Infinity, 2 ** 31, "5" as never]) expect(((await caught(ws.mergeBack({ validateTimeoutMs: ms }))) as LibraryError).code).toBe("INVALID_ARGUMENT");
  });

  it("resolveConflicts passes the limit on; the resolution stays saved and mergeBack finishes", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = new Workspace({ defaultSourceBranch: "main" });
    onCleanup(async () => { await ws.destroy({ discard: true }); });
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "UPDATE t SET v='mine' WHERE id=1");
    await ws.saveWork("mine");
    commitOn(file, "main", "UPDATE t SET v='theirs' WHERE id=1", "theirs");
    const conflicts = await readConflicts(ws, await ws.previewMerge({ includeRows: true }));
    const decisions = conflicts.map((c) => ({ conflictId: c.conflictId, take: "sandbox" as const }));
    expect(refusalOf(await caught(resolveConflicts(ws, conflicts, decisions, { validate: () => new Promise(() => undefined), validateTimeoutMs: 30 })))).toBe("timeout");
    await ws.mergeBack();
    expect(inspect.rows(file, "main", "SELECT v FROM t WHERE id=1")).toEqual([{ v: "mine" }]);
  });
});
