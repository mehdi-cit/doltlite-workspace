// Adversarial probes of hints and errors (plan section 9, H1, E1-E4). Tests named "FIXED …" assert the safe behaviour of a fixed issue, "DOCUMENTED …" pin documented behaviour, "held: …" pin attacks that never worked (docs/ISSUES-FOUND.md).
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { getRegistry } from "../../src/internal/registry.js";
import { enableHints } from "../../src/hints/index.js";
import type { WorkspaceOptions } from "../../src/types.js";

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL, b BLOB, n INTEGER);";
const SEED = "INSERT INTO t VALUES (1,'base',x'00ff',1),(2,'base',NULL,2);";

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

async function two() {
  const { file } = fixture({ noBranch: true, schema: SCHEMA, seed: SEED });
  const one = newWs();
  const second = newWs();
  await one.attachInstance("a", file);
  await second.attachInstance("a", file);
  return { file, one, second };
}

async function thrown(p: Promise<unknown>): Promise<Error & Record<string, unknown>> {
  try { await p; } catch (e) { return e as Error & Record<string, unknown>; }
  throw new Error("expected a throw");
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

describe("H1 hints", () => {
  it("FIXED H-1: an async conflict-risk handler that rejects does not cause an unhandled rejection", async () => {
    const { one, second } = await two();
    await one.executeInstance("a", "UPDATE t SET v = 'one' WHERE id = 1");
    await one.saveWork("one");
    const hints = enableHints(one);
    onCleanup(() => hints.stop());
    const saved = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    const caught: unknown[] = [];
    let called = 0;
    process.on("unhandledRejection", (reason) => { caught.push(reason); });
    try {
      hints.on("conflict-risk", async () => { called++; throw new Error("handler failed"); });
      await second.executeInstance("a", "UPDATE t SET v = 'two' WHERE id = 1");
      await second.saveWork("two"); // notifies one's hints in-process
      await until(() => called > 0);
      await new Promise((r) => setTimeout(r, 50)); // give a rejection time to surface
    } finally {
      process.removeAllListeners("unhandledRejection");
      for (const l of saved) process.on("unhandledRejection", l);
    }
    expect(caught).toEqual([]);
  });

  it("a handler that throws synchronously does not stop other handlers or later events", async () => {
    const { one, second } = await two();
    await one.executeInstance("a", "UPDATE t SET v = 'one' WHERE id = 1");
    await one.saveWork("one");
    const hints = enableHints(one);
    onCleanup(() => hints.stop());
    const got: number[] = [];
    hints.on("conflict-risk", () => { throw new Error("sync fail"); });
    hints.on("conflict-risk", (h) => { got.push(h.length); });
    await second.executeInstance("a", "UPDATE t SET v = 'two' WHERE id = 1");
    await second.saveWork("two");
    await until(() => got.length > 0);
    expect(got[0]).toBeGreaterThan(0);
  });

  it("FIXED H-2: hints that are never stopped leave no listener in the process-wide registry once the workspace is destroyed", async () => {
    const { file } = fixture({ noBranch: true, schema: SCHEMA, seed: SEED });
    const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main" });
    await ws.attachInstance("a", file);
    const path = ws.getInstance("a").filePath;
    const before = getRegistry().listeners.get(path)?.size ?? 0;
    for (let i = 0; i < 200; i++) enableHints(ws);
    expect((getRegistry().listeners.get(path)?.size ?? 0) - before).toBe(200);
    await ws.destroy({ discard: true });
    expect((getRegistry().listeners.get(path)?.size ?? 0) - before).toBe(0);
  });

  it("watch refuses bad intervals; stop is idempotent; the timer does not keep the process alive", async () => {
    const { one } = await two();
    const hints = enableHints(one);
    for (const bad of [0, 9, NaN, Infinity, -5]) expect(() => hints.watch({ intervalMs: bad })).toThrow(LibraryError);
    expect(() => hints.watch(null as never)).toThrow(LibraryError);
    expect(() => hints.on("other" as never, () => undefined)).toThrow(LibraryError);
    hints.watch({ intervalMs: 10 });
    hints.watch({ intervalMs: 10 }); // replaces the timer
    hints.stop();
    hints.stop();
  });
});

describe("E1 what the agent view reveals", () => {
  it("FIXED E-1: the agent view hides filePath from describe/status, and database_list is refused", async () => {
    const { one } = await two();
    const agent = one.agentView();
    const d = await agent.describe();
    expect(JSON.stringify(d)).not.toContain(".db");
    const code = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return (e as { code?: string }).code; } };
    expect(await code(agent.queryInstance("a", "PRAGMA database_list"))).toBe("NOT_ALLOWED_IN_WORKSPACE");
    expect(await code(agent.queryInstance("a", "SELECT file FROM pragma_database_list"))).toBe("NOT_ALLOWED_IN_WORKSPACE");
  });
});

describe("E2 serializing errors", () => {
  it("WorkspaceOperationError with conflict rows holding blobs and 64-bit integers is JSON-serializable", async () => {
    const { file, one } = await two();
    await one.executeInstance("a", "UPDATE t SET v = 'ws', b = x'0102', n = ? WHERE id = 1", [2n ** 62n]);
    await one.saveWork("ws");
    const peer = openDb(file, "main");
    peer.exec("UPDATE t SET v = 'peer', b = x'0304', n = 9223372036854775807 WHERE id = 1");
    peer.prepare("SELECT dolt_commit('-Am','peer')").get();
    peer.close();
    const preview = await one.previewMerge({ includeRows: true });
    expect(() => JSON.stringify(preview)).not.toThrow();
    expect(JSON.stringify(preview)).toContain("$base64");
    const e = await thrown(one.mergeBack());
    expect(e).toBeInstanceOf(WorkspaceOperationError);
    const json = JSON.parse(JSON.stringify(e));
    expect(json.message).toContain("blocked");
    expect(json.reports[0].dataConflicts[0].table).toBe("t");
  });

  it("FIXED E-2: JSON.stringify of a LibraryError and of an annotated native error keeps the message", async () => {
    const ws = newWs();
    const e = await thrown(ws.executeInstance("nope", "SELECT 1"));
    expect(e).toBeInstanceOf(LibraryError);
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    expect(json).toMatchObject({ name: "LibraryError", code: "INVALID_ARGUMENT", retryable: false });
    expect(String(json.message)).toContain("nope");
    const { one } = await two();
    const native = await thrown(one.queryInstance("a", "SELECT * FROM no_such_table"));
    const nj = JSON.parse(JSON.stringify(native)) as Record<string, unknown>;
    expect(String(nj.message)).toContain("no such table");
    expect(nj.instanceId).toBe("a");
  });
});

describe("E3 registry versions", () => {
  it("an incompatible registry on globalThis makes new Workspace throw a plain Error naming both versions", () => {
    const key = Symbol.for("doltlite-workspace.registry");
    const g = globalThis as unknown as Record<symbol, { formatVersion: number }>;
    const real = g[key];
    g[key] = { formatVersion: 99 };
    try {
      expect(() => new Workspace({})).toThrow(/format version 99.*needs 1/);
    } finally {
      g[key] = real as { formatVersion: number };
    }
  });
});

describe("E4 API misuse", () => {
  it("bad options are refused with INVALID_ARGUMENT", async () => {
    for (const opts of [{ busyTimeoutMs: -1 }, { busyTimeoutMs: 1.5 }, { busyTimeoutMs: NaN }, { committer: { name: "" } }, { sandboxPrefix: "" }]) {
      expect(() => new Workspace(opts as WorkspaceOptions), JSON.stringify(opts)).toThrow(LibraryError);
    }
    const { one } = await two();
    const cases: [string, () => Promise<unknown>][] = [
      ["execute id number", () => one.executeInstance(1 as never, "SELECT 1")],
      ["execute sql null", () => one.executeInstance("a", null as never)],
      ["query params string", () => one.queryInstance("a", "SELECT ?", "x" as never)],
      ["saveWork null", () => one.saveWork(null as never)],
      ["saveWork blank", () => one.saveWork("   ")],
      ["mergeBack null", () => one.mergeBack(null as never)],
      ["mergeBack resolutions string", () => one.mergeBack({ resolutions: "x" as never })],
      ["diff limit -1", () => one.diff({ limit: -1 })],
      ["previewMerge rowLimit 1.5", () => one.previewMerge({ rowLimit: 1.5 })],
      ["validate not fn", () => one.mergeBack({ validate: 5 as never })]
    ];
    for (const [label, fn] of cases) {
      const e = await thrown(fn());
      expect([label, e.code]).toEqual([label, "INVALID_ARGUMENT"]);
    }
  });

  it("FIXED E-3: busyTimeoutMs above SQLite's 32-bit limit is refused", () => {
    expect(() => new Workspace({ busyTimeoutMs: 2_147_483_647 })).not.toThrow();
    expect(() => new Workspace({ busyTimeoutMs: 1e12 })).toThrow(LibraryError);
    expect(() => new Workspace({ busyTimeoutMs: Infinity })).toThrow(LibraryError);
  });
});
