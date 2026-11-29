// Adversarial probes of values and scale (plan section 7, D1-D4). Tests named "FIXED …" assert the safe behaviour of a fixed issue, "DOCUMENTED …" pin documented behaviour, "held: …" pin attacks that never worked (docs/ISSUES-FOUND.md).
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { Workspace } from "../../src/workspace.js";

async function setup(schema = "CREATE TABLE t(id INTEGER PRIMARY KEY, v);", seed = "INSERT INTO t VALUES (1, 'base');") {
  const { file } = fixture({ noBranch: true, schema, seed });
  const ws = new Workspace({ busyTimeoutMs: 2000, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* */ } });
  await ws.attachInstance("a", file);
  return { ws, file };
}

async function roundTrip(ws: Workspace, id: number, value: unknown): Promise<{ v: unknown; ty: unknown }> {
  await ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [id, value]);
  return (await ws.queryInstance("a", "SELECT v, typeof(v) AS ty FROM t WHERE id = ?", [id]))[0] as { v: unknown; ty: unknown };
}

async function thrown(p: Promise<unknown>): Promise<Error> {
  try { await p; } catch (e) { return e as Error; }
  throw new Error("expected a throw");
}

describe("D1 numbers", () => {
  it("64-bit integers round-trip exactly as bigint; safe ones come back as numbers", async () => {
    const { ws } = await setup();
    expect((await roundTrip(ws, 10, 2n ** 63n - 1n)).v).toBe(2n ** 63n - 1n);
    expect((await roundTrip(ws, 11, -(2n ** 63n))).v).toBe(-(2n ** 63n));
    expect((await roundTrip(ws, 12, 2 ** 53 + 2)).v).toBe(BigInt(2 ** 53 + 2));
    expect((await roundTrip(ws, 13, 7n)).v).toBe(7);
  });

  it("FIXED D-1: a bigint outside the 64-bit range is refused and nothing is written", async () => {
    const { ws } = await setup();
    for (const v of [2n ** 63n, 2n ** 64n + 5n, -(2n ** 63n) - 1n]) {
      const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [20, v]));
      expect((e as { code?: string }).code).toBe("INVALID_ARGUMENT");
      expect(e.message).toContain("64-bit");
    }
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t WHERE id = 20")).toEqual([{ c: 0 }]);
    expect((await thrown(ws.queryInstance("a", "SELECT ?", [2n ** 70n]))).message).toContain("64-bit");
  });

  it("FIXED D-6: NaN and undefined are refused instead of being stored as NULL", async () => {
    const { ws } = await setup();
    expect((await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [30, NaN]))).message).toContain("NaN");
    expect((await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [31, undefined]))).message).toContain("undefined");
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t WHERE id IN (30, 31)")).toEqual([{ c: 0 }]);
  });

  it("-0 becomes 0, Infinity and 1e308 survive as REAL", async () => {
    const { ws } = await setup();
    expect((await roundTrip(ws, 40, -0)).v).toBe(0);
    expect(await roundTrip(ws, 41, Infinity)).toEqual({ v: Infinity, ty: "real" });
    expect((await roundTrip(ws, 42, 1e308)).v).toBe(1e308);
  });
});

describe("D2 text and blobs", () => {
  it("NUL inside text, emoji, empty and 10 MB blobs survive save and merge to main", async () => {
    const { ws, file } = await setup();
    const big = new Uint8Array(10 * 1024 * 1024).map((_, i) => i % 251);
    expect((await roundTrip(ws, 50, "a\u0000b")).v).toBe("a\u0000b");
    expect((await roundTrip(ws, 51, "😀👍🏽")).v).toBe("😀👍🏽");
    expect(((await roundTrip(ws, 52, new Uint8Array(0))).v as Uint8Array).length).toBe(0);
    const back = (await roundTrip(ws, 53, big)).v as Uint8Array;
    expect(back.length).toBe(big.length);
    expect(Buffer.compare(Buffer.from(back), Buffer.from(big))).toBe(0);
    await ws.saveWork("values");
    await ws.mergeBack();
    const db = openDb(file, "main");
    try {
      expect(db.prepare("SELECT length(v) AS n, hex(substr(v, 1, 4)) AS h FROM t WHERE id = 53").get()).toEqual({ n: big.length, h: "00010203" });
      expect(db.prepare("SELECT hex(v) AS h FROM t WHERE id = 50").get()).toEqual({ h: "610062" });
    } finally { db.close(); }
  });

  it("a lone UTF-16 surrogate is replaced by U+FFFD without an error (lossy, JS/SQLite UTF-8 conversion)", async () => {
    const { ws } = await setup();
    expect((await roundTrip(ws, 60, "x\uD800y")).v).toBe("x�y");
  });
});

describe("D3 parameter types", () => {
  it("unsupported parameter types are refused with INVALID_ARGUMENT and nothing is written", async () => {
    const { ws } = await setup();
    for (const v of [new Date(0), { a: 1 }, Symbol("s"), () => 1, new Map(), [1]]) {
      const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", [99, v]));
      expect((e as { code?: string }).code).toBe("INVALID_ARGUMENT");
    }
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t WHERE id = 99")).toEqual([{ c: 0 }]);
    expect((await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", { 0: 1 } as unknown as unknown[]))).message).toBe("params must be an array.");
  });

  it("FIXED D-5: a Date or an empty object as the only parameter is refused, not read as named parameters", async () => {
    const { ws } = await setup();
    for (const [id, v] of [[96, new Date(0)], [97, {}]] as const) {
      const e = await thrown(ws.executeInstance("a", `INSERT INTO t VALUES (${id}, ?)`, [v]));
      expect((e as { code?: string }).code).toBe("INVALID_ARGUMENT");
    }
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t WHERE id IN (96, 97)")).toEqual([{ c: 0 }]);
  });

  it("FIXED D-4: a parameter count that does not match the statement is refused", async () => {
    const { ws } = await setup();
    for (const params of [[], [70], [71, 1, 2]]) {
      const e = await thrown(ws.executeInstance("a", "INSERT INTO t VALUES (?, ?)", params));
      expect(e.message).toContain("takes 2 parameter(s)");
    }
    expect((await thrown(ws.queryInstance("a", "SELECT * FROM t WHERE id = ?2", [1]))).message).toContain("takes 2 parameter(s)");
    expect(await ws.queryInstance("a", "SELECT count(*) AS c FROM t")).toEqual([{ c: 1 }]);
  });

  it("booleans become 0/1; typed arrays and DataView are stored as their raw bytes", async () => {
    const { ws } = await setup();
    expect((await roundTrip(ws, 80, true)).v).toBe(1);
    expect(Uint8Array.from((await roundTrip(ws, 81, new Int16Array([1, 2]))).v as Uint8Array)).toEqual(new Uint8Array([1, 0, 2, 0]));
  });
});

describe("D4 scale", () => {
  const N = 30_000;
  async function bulk() {
    const { file } = fixture({ noBranch: true, schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT);", seed: "INSERT INTO t VALUES (0, 'x');" });
    const db = openDb(file, "main");
    db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < ${N}) INSERT INTO t SELECT i, 'row' || i FROM c`);
    db.prepare("SELECT dolt_commit('-Am','bulk')").get();
    db.close();
    const ws = new Workspace({ busyTimeoutMs: 2000, defaultSourceBranch: "main" });
    onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* */ } });
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", "UPDATE t SET v = v || '-ws'");
    await ws.saveWork("ws edit");
    return { ws, file };
  }

  it("FIXED D-3: diff rows and patches are bounded by default (100 per table) and page with limit / offset", async () => {
    const { ws } = await bulk();
    const rows = await ws.diff({ includeRows: true });
    expect(rows[0]?.tables[0]?.rows?.length).toBe(100);
    expect(rows[0]?.tables[0]?.stat).toBeDefined(); // the full counts are still there
    const page = await ws.diff({ includeRows: true, limit: 10, offset: 20 });
    expect(page[0]?.tables[0]?.rows?.length).toBe(10);
    expect((await ws.diff({ format: "patch" }))[0]?.tables[0]?.patch?.length).toBe(100);
    expect((await ws.diff({ format: "patch", limit: 10 }))[0]?.tables[0]?.patch?.length).toBe(10);
  }, 60_000);

  it("DOCUMENTED D-2: resolving a large conflict blocks the event loop for the whole resolution (synchronous native call, files locked)", async () => {
    // Measured: 100k conflicting rows resolved with a table-level plan took ~20.8 s in one mergeBack; 30k rows block the event loop
    // in a single synchronous stretch. It is one native call (DoltLite's dolt_conflicts_resolve), so it cannot be split; README
    // "Concurrency, locks and committer identity" documents the cost. This test keeps the measurement honest.
    const { ws, file } = await bulk();
    const peer = openDb(file, "main");
    peer.exec("UPDATE t SET v = v || '-peer'");
    peer.prepare("SELECT dolt_commit('-Am','peer')").get();
    peer.close();
    const preview = await ws.previewMerge({ includeRows: true, rowLimit: 100 });
    expect(preview.instances[0]?.dataConflicts[0]).toMatchObject({ count: N + 1 });
    expect(preview.instances[0]?.dataConflicts[0]?.rows?.length).toBe(100);
    // a 5 ms timer: how often does it get to run while mergeBack works?
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const start = performance.now();
    try {
      await ws.mergeBack({ resolutions: { a: { default: "sandbox" } } });
    } finally { clearInterval(timer); }
    const took = performance.now() - start;
    console.log(`mergeBack resolving ${N + 1} conflicts: ${Math.round(took)} ms, 5 ms timer ran ${ticks} time(s)`);
    expect(took).toBeGreaterThan(1000);
    expect(ticks).toBeLessThan(took / 5 / 10); // the event loop was starved for most of the call
  }, 120_000);
});
