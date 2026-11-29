// L1/L2/A3: lifecycle misuse inside one process. Tests named "FIXED …" assert the safe behaviour of a fixed issue, "DOCUMENTED …" pin documented behaviour, "held: …" pin attacks that never worked (docs/ISSUES-FOUND.md).
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { createDoltliteDb } from "../support/fixtures.js";
import { openDb } from "../support/driver.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
type Err = Error & { code?: string; partial?: boolean; retryable?: boolean; outcomes?: { status: string; error?: { message: string; retryable: boolean } }[] };

function db(name = "a.db"): string {
  return createDoltliteDb(makeTempDir(), name, { schema: SCHEMA, seed: "INSERT INTO t VALUES (1,'base');" });
}
function ws(opts: Record<string, unknown> = {}): Workspace {
  const w = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs: 1000, ...opts });
  onCleanup(async () => { try { await w.destroy({ discard: true }); } catch { /* */ } });
  return w;
}
const branches = (file: string) => inspect.rows(file, "main", "SELECT name FROM dolt_branches ORDER BY name").map((r) => String(r.name));
async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Err }> {
  try { return { ok: true, value: await p }; } catch (e) { return { ok: false, error: e as Err }; }
}

describe("L1 concurrent and late lifecycle calls", () => {
  // L-3 (fixed): two overlapping destroy() calls used to snapshot the same instances, so the second one reported a failure that did
  // not happen. destroy calls now run one after the other.
  for (const discard of [false, true]) {
    it(`FIXED L-3: two concurrent destroy({ discard: ${String(discard)} }) calls both succeed; the second finds nothing left`, async () => {
      const file = db();
      const w = ws();
      await w.attachInstance("a", file);
      if (discard) await w.executeInstance("a", "INSERT INTO t VALUES (2,'x')");
      const [r1, r2] = await Promise.all([settle(w.destroy({ discard })), settle(w.destroy({ discard }))]);
      expect(branches(file)).toEqual(["main"]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
    });
  }

  it("FIXED L-1: destroy() waits for an attachInstance in flight and deletes its sandbox too", async () => {
    const f1 = db("one.db");
    const f2 = db("two.db");
    const w = ws();
    await w.attachInstance("a", f1);
    const [ra, rd] = await Promise.all([settle(w.attachInstance("b", f2)), settle(w.destroy())]);
    expect(ra.ok && rd.ok).toBe(true);
    expect(w.allInstances()).toEqual([]);
    expect(branches(f2)).toEqual(["main"]);
  });

  it("calls racing destroy({ discard: true }) either finish before it or fail cleanly; nothing is left behind", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    const results = await Promise.all([
      settle(w.queryInstance("a", "SELECT count(*) AS c FROM t")),
      settle(w.executeInstance("a", "INSERT INTO t VALUES (3,'x')")),
      settle(w.destroy({ discard: true })),
      settle(w.queryInstance("a", "SELECT 1"))
    ]);
    expect(results[2].ok).toBe(true);
    expect(branches(file)).toEqual(["main"]);
  });

  // L-4 (documented): calls on a workspace with no instances return [] (one outcome per instance). README "API at a glance" tells
  // callers to check outcomes.length; throwing instead would break recovery loops that call mergeBack on whatever is attached.
  it("DOCUMENTED L-4: after destroy(), mergeBack / saveWork / syncFromSource succeed with no outcomes (README: check outcomes.length)", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    await w.executeInstance("a", "INSERT INTO t VALUES (2,'x')");
    await w.destroy({ discard: true });
    expect(await w.mergeBack()).toEqual([]);
    expect(await w.saveWork("x")).toEqual([]);
    expect(await w.syncFromSource()).toEqual([]);
    expect((await settle(w.queryInstance("a", "SELECT 1"))).ok).toBe(false); // per-instance calls do refuse (INVALID_ARGUMENT)
  });

  it("the workspace can be reused after destroy: attaching again recreates the same sandbox name", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    await w.destroy();
    await w.attachInstance("a", file);
    expect(branches(file)).toEqual(["main", w.sandboxBranchName]);
  });
});

describe("A3 the same file twice", () => {
  it("FIXED A-1 / L-2 / L-5: the same file under a second id is refused (INVALID_ARGUMENT naming the other id), with or without resume, also concurrently", async () => {
    const file = db();
    const w = ws();
    await w.attachInstance("a", file);
    for (const options of [{}, { resume: true }]) {
      const r = await settle(w.attachInstance("b", file, options));
      expect(!r.ok && r.error.code).toBe("INVALID_ARGUMENT");
      expect(!r.ok && r.error.message).toContain('already attached to this workspace as "a"');
    }
    const w2 = ws();
    const shared = db("c.db");
    const [r1, r2] = await Promise.all([settle(w2.attachInstance("a", shared)), settle(w2.attachInstance("b", shared))]);
    expect(r1.ok !== r2.ok).toBe(true);
    const loser = r1.ok ? r2 : r1;
    expect(!loser.ok && loser.error.code).toBe("INVALID_ARGUMENT");
    await w.mergeBack(); // a single instance per file: nothing locks itself out
  });

  it("FIXED L-5: two workspaces racing to create the same custom sandbox name: the loser gets SANDBOX_EXISTS, not a raw driver error", async () => {
    const file = db();
    const name = "ws-race1";
    const a = ws({ sandboxBranchName: name });
    const b = ws({ sandboxBranchName: name });
    const [r1, r2] = await Promise.all([settle(a.attachInstance("a", file)), settle(b.attachInstance("a", file))]);
    expect(r1.ok !== r2.ok).toBe(true);
    const loser = r1.ok ? r2 : r1;
    expect(!loser.ok && loser.error.code).toBe("SANDBOX_EXISTS");
  });
});

describe("L2 resume with different settings", () => {
  it("resume with a different source branch merges into that branch (documented risk: README Crash recovery)", async () => {
    const file = db();
    { const d = openDb(file, "main"); d.prepare("SELECT dolt_branch('release', 'main')").get(); d.close(); }
    const w = new Workspace({ sandboxBranchName: "ws-l2fixed", defaultSourceBranch: "main" });
    await w.attachInstance("a", file);
    await w.executeInstance("a", "INSERT INTO t VALUES (7,'x')");
    await w.saveWork("w");
    for (const i of w.allInstances()) { const c = i.state.owner!.conn!; await c.enqueue(() => c.close()); }
    const w2 = ws({ sandboxBranchName: "ws-l2fixed" });
    await w2.attachInstance("a", file, { resume: true, sourceBranch: "release" });
    await w2.mergeBack();
    expect(inspect.rows(file, "release", "SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }, { id: 7 }]);
    expect(inspect.rows(file, "main", "SELECT id FROM t ORDER BY id")).toEqual([{ id: 1 }]);
  });

  it("opening a branch that does not exist throws and creates nothing (the driver does not create branches or files)", () => {
    const file = db();
    const before = fs.readdirSync(path.dirname(file)).sort();
    expect(() => openDb(file, "ws-nope")).toThrow(/not found/);
    expect(branches(file)).toEqual(["main"]);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(before);
  });
});
