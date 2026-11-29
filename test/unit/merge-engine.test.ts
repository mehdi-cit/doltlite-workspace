import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { FakeDriver, dbError, type CallKind } from "../support/fake-driver.js";
import { Conn } from "../../src/internal/connection.js";
import type { Clock } from "../../src/internal/busy.js";
import { createOwnedInstance, type DoltLiteInstance } from "../../src/instance.js";
import { runMerge, type EngineOptions } from "../../src/ops/merge-engine.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";

const HASH = (n: number) => String(n).padStart(40, "0");

interface FileSpec {
  conflicts?: { table: string; count: number }[];
  schemaConflicts?: { table: string; description: string }[];
  violations?: { table: string; count: number }[];
  mergeError?: Error;
  /** The merge call throws a native error with the transaction open and no conflicts. */
  headMovesOnMerge?: boolean;
  ahead?: number;
  uncommitted?: number;
  sourceDirtyOutside?: boolean;
  sourceDirtyInside?: boolean;
  nonlocalRules?: number;
  beginBusy?: boolean;
  commitError?: Error;
}

/** A scripted fake database per file, keyed by the file's base name. */
class World {
  readonly driver: FakeDriver;
  readonly resolved: string[] = [];
  private head = new Map<string, number>();
  private inTx = new Map<string, boolean>();
  private merges = new Map<string, number>();
  constructor(private readonly spec: Record<string, FileSpec>) {
    this.driver = new FakeDriver((sql, params, kind, target) => this.answer(sql, params, kind, target));
  }

  private answer(sql: string, params: unknown[], _kind: CallKind, target: string): unknown {
    const name = target.split(/[\\/]/).pop()?.split("@")[0] ?? "";
    const s = this.spec[name] ?? {};
    const key = (target: string) => target;
    if (sql === "BEGIN IMMEDIATE") {
      if (s.beginBusy) throw dbError(5, "database is locked");
      this.inTx.set(key(target), true);
      return undefined;
    }
    if (sql === "SELECT count(*) FROM dolt_status") return [{ c: s.uncommitted ?? 0 }];
    if (sql === "SELECT dirty FROM dolt_branches WHERE name = ?") {
      const insideTx = this.inTx.get(key(target)) === true;
      return [{ dirty: (insideTx ? s.sourceDirtyInside : s.sourceDirtyOutside) ? 1 : 0 }];
    }
    if (sql === "SELECT count(*) FROM dolt_log(?)") return [{ c: s.ahead ?? 1 }];
    if (sql === "SELECT dolt_hashof('HEAD')") return [{ h: HASH(this.head.get(key(target)) ?? 1) }];
    if (sql.startsWith("SELECT dolt_merge(")) {
      this.merges.set(name, (this.merges.get(name) ?? 0) + 1);
      if (s.headMovesOnMerge) this.head.set(key(target), 2);
      if (s.mergeError) throw s.mergeError;
      if ((s.conflicts?.length ?? 0) > 0) throw dbError(1, `Merge has ${s.conflicts?.reduce((n, c) => n + c.count, 0)} conflict(s). Resolve and then commit with dolt_commit.`);
      return [{ x: 0 }];
    }
    if (sql.startsWith('SELECT "table" AS tbl, num_conflicts FROM dolt_conflicts')) {
      return (this.resolved.length > 0 ? [] : s.conflicts ?? []).map((c) => ({ tbl: c.table, num_conflicts: c.count }));
    }
    if (sql.startsWith("SELECT name FROM main.sqlite_master WHERE type = 'table'")) return [{ name: "t" }, ...(s.conflicts ?? []).map((c) => ({ name: c.table }))];
    if (sql.startsWith("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger'")) return [];
    if (sql.startsWith('SELECT "table" AS tbl FROM dolt_conflicts')) return (this.resolved.length > 0 ? [] : s.conflicts ?? []).map((c) => ({ tbl: c.table }));
    if (sql.startsWith('SELECT num_conflicts FROM dolt_conflicts WHERE "table" = ?')) {
      return [{ num_conflicts: s.conflicts?.find((c) => c.table === params[0])?.count ?? 0 }];
    }
    if (sql.startsWith("SELECT dolt_conflicts_resolve(")) {
      this.resolved.push(`${sql.match(/'(--\w+)'/)?.[1]}:${String(params[0])}`);
      return [{ x: 0 }];
    }
    if (sql.startsWith("SELECT * FROM \"dolt_conflicts_")) return [{ base_id: 1, our_v: "a", their_v: "b", dolt_conflict_id: new Uint8Array([1, 2]) }];
    if (sql.startsWith("SELECT table_name, description FROM dolt_schema_conflicts")) return (s.schemaConflicts ?? []).map((c) => ({ table_name: c.table, description: c.description }));
    if (sql.startsWith('SELECT "table" AS tbl, num_violations FROM dolt_constraint_violations')) return (s.violations ?? []).map((c) => ({ tbl: c.table, num_violations: c.count }));
    if (sql === "SELECT count(*) FROM dolt_nonlocal_tables") return [{ c: s.nonlocalRules ?? 0 }];
    if (sql === "SELECT dolt_add('-A')") return [{ x: 0 }];
    if (sql === "SELECT dolt_commit('-m', ?)") {
      if (s.commitError) throw s.commitError;
      return [{ h: HASH(1000 + [...Object.keys(this.spec)].indexOf(name)) }];
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") this.inTx.set(key(target), false);
    return undefined;
  }

  /** SQL of one file's merge target, in order. */
  sqlFor(name: string, branch: string): string[] {
    return this.driver.calls.filter((c) => c.target.endsWith(`${name}@${branch}`)).map((c) => c.sql);
  }
}

function setup(names: string[], spec: Record<string, FileSpec>, clock?: Clock) {
  const dir = makeTempDir();
  const world = new World(spec);
  const instances: DoltLiteInstance[] = names.map((name) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, "x"); // not empty: canonicalizePath refuses empty files (ISSUE A-2)
    const canonical = fs.realpathSync.native(filePath);
    const conn = Conn.open({ adapter: world.driver, filePath: canonical, branch: "ws-x", busyTimeoutMs: 300, guarded: true, ...(clock ? { clock } : {}) });
    return createOwnedInstance({ id: name.replace(".db", ""), filePath: canonical, adapter: world.driver, busyTimeoutMs: 300, committer: undefined, clock, sandboxBranch: "ws-x", sourceBranch: "main", conn });
  });
  return { world, instances };
}

const baseOpts: EngineOptions = { operation: "mergeBack", direction: "back", preview: false, force: false, resolutions: undefined, includeRows: false, rowLimit: 0 };

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

const fakeClock = (): Clock => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };

describe("merge engine (fake driver): the clean path", () => {
  it("locks, prepares each instance in BEGIN IMMEDIATE, then commits each with add, commit and COMMIT", async () => {
    const { world, instances } = setup(["a.db", "b.db"], {});
    const { outcomes } = await runMerge(instances, baseOpts);
    expect(outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "succeeded"]]);
    expect(outcomes.every((o) => /^[0-9a-f]{40}$/.test(o.commitHash ?? ""))).toBe(true);
    for (const f of ["a.db", "b.db"]) {
      const sql = world.sqlFor(f, "main");
      expect(sql.filter((s) => ["BEGIN IMMEDIATE", "SELECT dolt_add('-A')", "SELECT dolt_commit('-m', ?)", "COMMIT"].includes(s))).toEqual(["BEGIN IMMEDIATE", "SELECT dolt_add('-A')", "SELECT dolt_commit('-m', ?)", "COMMIT"]);
    }
    const commit = world.driver.calls.find((c) => c.sql === "SELECT dolt_commit('-m', ?)");
    expect(commit?.params).toEqual(["Merge ws-x into main"]);
    const merge = world.driver.calls.find((c) => c.sql.startsWith("SELECT dolt_merge("));
    expect(merge?.sql).toBe("SELECT dolt_merge('--no-ff', '--no-commit', ?)");
    expect(merge?.params).toEqual(["ws-x"]);
  });

  it("skips an instance whose sandbox is already contained, without merging it", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "a.db": { ahead: 0 } });
    const { outcomes } = await runMerge(instances, baseOpts);
    expect(outcomes.map((o) => [o.instanceId, o.status, o.detail ?? ""])).toEqual([["a", "skipped", "already merged"], ["b", "succeeded", ""]]);
    expect(world.sqlFor("a.db", "main").some((s) => s.startsWith("SELECT dolt_merge("))).toBe(false);
    expect(world.sqlFor("a.db", "main")).toContain("ROLLBACK");
  });

  it("closes its merge connections", async () => {
    const { world, instances } = setup(["a.db"], {});
    await runMerge(instances, baseOpts);
    const merges = world.driver.connections.filter((c) => c.target.endsWith("@main"));
    expect(merges).toHaveLength(1);
    expect(merges[0]?.closed).toBe(true);
    expect(world.driver.connections.find((c) => c.target.endsWith("@ws-x"))?.closed).toBe(false);
  });
});

describe("merge engine (fake driver): everything rolls back when any instance blocks", () => {
  const rolledBack = (world: World, names: string[]) => {
    for (const f of names) {
      const sql = world.sqlFor(f, "main");
      expect(sql).toContain("ROLLBACK");
      expect(sql).not.toContain("SELECT dolt_commit('-m', ?)");
      expect(sql).not.toContain("COMMIT");
    }
  };

  it("a data conflict on one instance rolls back all of them and reports every instance", async () => {
    const { world, instances } = setup(["a.db", "b.db", "c.db"], { "b.db": { conflicts: [{ table: "orders", count: 2 }] } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err instanceof WorkspaceOperationError).toBe(true);
    rolledBack(world, ["a.db", "b.db", "c.db"]);
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "skipped"], ["b", "failed"], ["c", "skipped"]]);
    expect(err.outcomes[1]?.detail).toBe("data conflicts in orders");
    expect(err.reports.map((r) => r.instanceId)).toEqual(["a", "b", "c"]);
    expect(err.reports[1]?.dataConflicts).toEqual([{ table: "orders", count: 2 }]);
    expect(JSON.parse(JSON.stringify(err.toJSON()))).toEqual(err.toJSON());
  });

  it("a schema conflict blocks (and a conflict error is expected and handled, not a failure)", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "a.db": { schemaConflicts: [{ table: "t", description: "differs" }], mergeError: dbError(1, "Merge has 0 conflict(s). Resolve and then commit with dolt_commit.") } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.reports[0]?.schemaConflicts).toEqual([{ table: "t", description: "differs" }]);
    expect(err.outcomes[0]?.detail).toBe("schema conflicts in t");
    rolledBack(world, ["a.db", "b.db"]);
  });

  it("constraint violations block, whether or not the merge call raised", async () => {
    for (const raises of [false, true]) {
      const { world, instances } = setup(["a.db", "b.db"], { "b.db": { violations: [{ table: "u", count: 1 }], ...(raises ? { mergeError: dbError(1, "constraint violations recorded") } : {}) } });
      const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
      expect(err.reports[1]?.constraintViolations).toEqual([{ table: "u", count: 1 }]);
      expect(err.outcomes[1]?.detail).toBe("constraint violations in u");
      rolledBack(world, ["a.db", "b.db"]);
    }
  });

  it("a native failure while merging one instance rolls back the prepared ones and reports who failed", async () => {
    const { world, instances } = setup(["a.db", "b.db", "c.db"], { "b.db": { mergeError: dbError(1, "disk I/O error") } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.outcomes.map((o) => [o.instanceId, o.status, o.detail])).toEqual([
      ["a", "skipped", "rolled back: another instance failed"], ["b", "failed", "failed during prepare"], ["c", "skipped", "not attempted: another instance failed"]
    ]);
    expect(err.outcomes[1]?.error).toEqual({ message: "disk I/O error", retryable: false });
    expect(err.message).toContain("disk I/O error");
    expect(world.sqlFor("c.db", "main")).not.toContain("BEGIN IMMEDIATE"); // preparing stopped at the hard failure
    rolledBack(world, ["a.db", "b.db"]);
  });

  it("a busy BEGIN IMMEDIATE that outlasts busyTimeoutMs fails that instance as retryable and rolls back the others", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { beginBusy: true } }, fakeClock());
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.outcomes[1]).toMatchObject({ instanceId: "b", status: "failed", error: { retryable: true } });
    expect(err.message).toContain("retryable");
    expect(err.outcomes[0]?.status).toBe("skipped");
    rolledBack(world, ["a.db"]);
  });

  it("HEAD moving during prepare (a fast-forward) aborts: the moved instance is reported succeeded, the rest are rolled back and not prepared", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "a.db": { headMovesOnMerge: true } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.outcomes[0]).toEqual({ instanceId: "a", status: "succeeded", detail: "fast-forwarded during prepare" });
    expect(err.outcomes[1]?.status).toBe("failed");
    expect(world.sqlFor("b.db", "main")).not.toContain("BEGIN IMMEDIATE");
    expect(world.sqlFor("a.db", "main")).not.toContain("SELECT dolt_commit('-m', ?)");
    expect(JSON.parse(JSON.stringify(err.outcomes))).toEqual(err.outcomes);
  });

  it("a fast-forward on the second instance rolls back the first as well", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { headMovesOnMerge: true } });
    await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    rolledBack(world, ["a.db", "b.db"]);
  });

  it("a merge error that is not a conflict (nothing conflicted) is a real failure", async () => {
    const { instances } = setup(["a.db"], { "a.db": { mergeError: dbError(1, "uncommitted changes would be stomped by merge: t") } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.outcomes[0]?.error?.message).toBe("uncommitted changes would be stomped by merge: t");
  });
});

describe("merge engine (fake driver): refusals and previews", () => {
  it("UNSAVED_WORK is refused before any transaction is opened, naming the instance", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { uncommitted: 2 } });
    const err = await thrown<LibraryError>(runMerge(instances, baseOpts));
    expect(err.code).toBe("UNSAVED_WORK");
    expect(err.message).toContain("b");
    expect(world.driver.sqls).not.toContain("BEGIN IMMEDIATE");
  });

  it("SOURCE_DIRTY is refused for mergeBack but not for sync (the source's committed tip is all that is read)", async () => {
    const { world, instances } = setup(["a.db"], { "a.db": { sourceDirtyOutside: true } });
    const err = await thrown<LibraryError>(runMerge(instances, baseOpts));
    expect(err.code).toBe("SOURCE_DIRTY");
    expect(world.driver.sqls).not.toContain("BEGIN IMMEDIATE");
    const sync = setup(["a.db"], { "a.db": { sourceDirtyOutside: true } });
    const { outcomes } = await runMerge(sync.instances, { ...baseOpts, operation: "syncFromSource", direction: "sync" });
    expect(outcomes[0]?.status).toBe("succeeded");
  });

  it("SOURCE_DIRTY is repeated inside the transaction and refuses with everything rolled back", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { sourceDirtyInside: true } });
    const err = await thrown<LibraryError>(runMerge(instances, baseOpts));
    expect(err.code).toBe("SOURCE_DIRTY");
    expect(world.sqlFor("a.db", "main")).toContain("ROLLBACK");
    expect(world.sqlFor("b.db", "main")).toContain("ROLLBACK");
    expect(world.sqlFor("a.db", "main")).not.toContain("SELECT dolt_commit('-m', ?)");
  });

  it("a preview returns the reports of every instance, always rolls back, and never commits", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { conflicts: [{ table: "t", count: 1 }] } });
    const { outcomes, preview } = await runMerge(instances, { ...baseOpts, operation: "previewMerge", preview: true });
    expect(outcomes).toEqual([]);
    expect(preview?.clean).toBe(false);
    expect(preview?.instances.map((r) => r.instanceId)).toEqual(["a", "b"]);
    expect(world.driver.sqls).not.toContain("SELECT dolt_commit('-m', ?)");
    expect(world.sqlFor("a.db", "main")).toContain("ROLLBACK");
    const clean = setup(["a.db"], {});
    expect((await runMerge(clean.instances, { ...baseOpts, operation: "previewMerge", preview: true })).preview).toMatchObject({ clean: true });
    expect(clean.world.driver.sqls).not.toContain("COMMIT");
  });

  it("a preview with includeRows reads the conflict rows up to rowLimit, JSON-encoded", async () => {
    const { world, instances } = setup(["a.db"], { "a.db": { conflicts: [{ table: "t", count: 1 }] } });
    const { preview } = await runMerge(instances, { ...baseOpts, operation: "previewMerge", preview: true, includeRows: true, rowLimit: 5 });
    expect(preview?.instances[0]?.dataConflicts[0]?.rows).toEqual([{ base_id: 1, our_v: "a", their_v: "b", dolt_conflict_id: { $base64: "AQI=" } }]);
    expect(world.driver.calls.find((c) => c.sql.includes('"dolt_conflicts_t"'))?.params).toEqual([5]);
  });

  it("an empty list does nothing", async () => {
    expect(await runMerge([], baseOpts)).toEqual({ outcomes: [] });
    expect(await runMerge([], { ...baseOpts, preview: true })).toEqual({ outcomes: [], preview: { clean: true, instances: [] } });
  });
});

describe("merge engine (fake driver): the commit phase", () => {
  it("[T13] keeps committing the remaining instances after one fails, and reports every outcome", async () => {
    const { world, instances } = setup(["a.db", "b.db", "c.db"], { "b.db": { commitError: new Error("commit exploded") } });
    const err = await thrown<WorkspaceOperationError>(runMerge(instances, baseOpts));
    expect(err.outcomes.map((o) => [o.instanceId, o.status])).toEqual([["a", "succeeded"], ["b", "failed"], ["c", "succeeded"]]);
    expect(err.outcomes[1]?.error?.message).toBe("commit exploded");
    expect(world.sqlFor("b.db", "main")).toContain("ROLLBACK");
    expect(world.sqlFor("c.db", "main")).toContain("COMMIT");
    expect(err.message).toContain("committed 2 instance(s) and failed on 1");
  });

  it("the hook points: beforeCommit is that instance's failure, afterCommit and afterPrepare abort the call like a crash", async () => {
    const points: string[] = [];
    const { instances } = setup(["a.db", "b.db"], {});
    await runMerge(instances, { ...baseOpts, hook: (p) => { points.push(p); } });
    expect(points).toEqual(["afterPrepare:a", "afterPrepare:b", "beforeCommit:a", "afterCommit:a", "beforeCommit:b", "afterCommit:b"]);
    const crash = setup(["a.db", "b.db"], {});
    await expect(runMerge(crash.instances, { ...baseOpts, hook: (p) => { if (p === "afterCommit:a") throw new Error("crash"); } })).rejects.toThrow("crash");
    expect(crash.world.sqlFor("b.db", "main")).toContain("ROLLBACK");
    expect(crash.world.sqlFor("b.db", "main")).not.toContain("SELECT dolt_commit('-m', ?)");
  });
});

describe("merge engine (fake driver): resolution side mapping (spec 6.3, 6.4)", () => {
  const conflict = { "a.db": { conflicts: [{ table: "t", count: 2 }] } };

  it("mergeBack: source = ours, sandbox = theirs", async () => {
    for (const [side, flag] of [["sandbox", "--theirs"], ["source", "--ours"]] as const) {
      const { world, instances } = setup(["a.db"], conflict);
      await runMerge(instances, { ...baseOpts, resolutions: { a: { tables: { t: side } } } });
      expect(world.resolved).toEqual([`${flag}:t`]);
    }
  });

  it("syncFromSource: sandbox = ours, source = theirs", async () => {
    for (const [side, flag] of [["sandbox", "--ours"], ["source", "--theirs"]] as const) {
      const { world, instances } = setup(["a.db"], conflict);
      await runMerge(instances, { ...baseOpts, operation: "syncFromSource", direction: "sync", resolutions: { a: { tables: { t: side } } } });
      expect(world.resolved).toEqual([`${flag}:t`]);
    }
  });

  it("force means the sandbox wins, in both directions (D3b, D18)", async () => {
    const back = setup(["a.db"], conflict);
    await runMerge(back.instances, { ...baseOpts, force: true });
    expect(back.world.resolved).toEqual(["--theirs:t"]);
    const sync = setup(["a.db"], conflict);
    await runMerge(sync.instances, { ...baseOpts, operation: "syncFromSource", direction: "sync", force: true });
    expect(sync.world.resolved).toEqual(["--ours:t"]);
  });

  it("without a plan or force nothing is resolved", async () => {
    const { world, instances } = setup(["a.db"], conflict);
    await thrown(runMerge(instances, baseOpts));
    expect(world.resolved).toEqual([]);
  });
});

describe("merge engine (fake driver): syncFromSource differences (spec 6.4)", () => {
  it("merges the source into the sandbox on the sandbox connection, with the sandbox as the target of the commit", async () => {
    const { world, instances } = setup(["a.db"], {});
    const { outcomes } = await runMerge(instances, { ...baseOpts, operation: "syncFromSource", direction: "sync" });
    expect(outcomes[0]?.status).toBe("succeeded");
    const merge = world.driver.calls.find((c) => c.sql.startsWith("SELECT dolt_merge("));
    expect(merge?.target.endsWith("@ws-x")).toBe(true);
    expect(merge?.params).toEqual(["main"]);
    expect(world.driver.calls.find((c) => c.sql === "SELECT dolt_commit('-m', ?)")?.params).toEqual(["Merge main into ws-x"]);
    expect(world.driver.opened.every((o) => o.target.endsWith("@ws-x"))).toBe(true); // no merge connection was opened
  });

  it("a source that introduced dolt_nonlocal_tables rules is refused with UNSUPPORTED_DATABASE and everything is rolled back", async () => {
    const { world, instances } = setup(["a.db", "b.db"], { "b.db": { nonlocalRules: 1 } });
    const err = await thrown<LibraryError>(runMerge(instances, { ...baseOpts, operation: "syncFromSource", direction: "sync" }));
    expect(err.code).toBe("UNSUPPORTED_DATABASE");
    expect(world.sqlFor("a.db", "ws-x")).toContain("ROLLBACK");
    expect(world.sqlFor("a.db", "ws-x")).not.toContain("SELECT dolt_commit('-m', ?)");
  });

  it("holds the sandbox connection's queue for the whole transaction so other callers wait behind it", async () => {
    const { instances } = setup(["a.db"], {});
    const conn = instances[0]?.connection() as Conn;
    const order: string[] = [];
    let waiter: Promise<void> | undefined;
    await runMerge(instances, {
      ...baseOpts, operation: "syncFromSource", direction: "sync",
      hook: (p) => {
        order.push(p);
        if (p === "afterPrepare:a") waiter = conn.enqueue(() => { order.push("other caller"); }); // arrives while the merge holds the queue
      }
    });
    await waiter;
    expect(order).toEqual(["afterPrepare:a", "beforeCommit:a", "afterCommit:a", "other caller"]);
  });
});
