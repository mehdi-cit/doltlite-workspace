import { describe, it, expect } from "../support/t.js";
import { Mutex, acquireMany } from "../../src/internal/mutex.js";
import { JobQueue } from "../../src/internal/queue.js";
import { withBusyRetry, nativeBusySlice, realClock, type Clock } from "../../src/internal/busy.js";
import { dbError } from "../support/fake-driver.js";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("mutex", () => {
  it("gives exclusive access in FIFO order across awaits", async () => {
    const m = new Mutex();
    const log: string[] = [];
    const worker = async (name: string, ms: number) => {
      const release = await m.acquire();
      log.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, ms));
      log.push(`${name}:end`);
      release();
    };
    await Promise.all([worker("a", 20), worker("b", 1), worker("c", 1)]);
    expect(log).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
    expect(m.isLocked).toBe(false);
  });

  it("reports locked state and ignores a second release", async () => {
    const m = new Mutex();
    const release = await m.acquire();
    expect(m.isLocked).toBe(true);
    release();
    release();
    expect(m.isLocked).toBe(false);
    const again = await m.acquire();
    again();
  });

  it("acquireMany acquires in sorted key order and releases everything", async () => {
    const order: string[] = [];
    const wrap = (key: string): [string, Mutex] => {
      const m = new Mutex();
      const orig = m.acquire.bind(m);
      m.acquire = () => { order.push(key); return orig(); };
      return [key, m];
    };
    const entries = [wrap("c"), wrap("a"), wrap("b")];
    const release = await acquireMany(entries);
    expect(order).toEqual(["a", "b", "c"]);
    for (const [, m] of entries) expect(m.isLocked).toBe(true);
    release();
    release();
    for (const [, m] of entries) expect(m.isLocked).toBe(false);
  });

  it("acquireMany takes duplicate keys once", async () => {
    const m = new Mutex();
    const release = await acquireMany([["x", m], ["x", m]]);
    release();
    expect(m.isLocked).toBe(false);
  });

  it("acquireMany releases what it holds when acquiring throws", async () => {
    const good = new Mutex();
    const bad = new Mutex();
    bad.acquire = () => Promise.reject(new Error("boom"));
    await expect(acquireMany([["a", good], ["b", bad]])).rejects.toThrow("boom");
    expect(good.isLocked).toBe(false);
  });

  it("two acquireMany calls with reversed lists do not deadlock (100 runs)", async () => {
    const a = new Mutex();
    const b = new Mutex();
    for (let i = 0; i < 100; i++) {
      const run = async (entries: [string, Mutex][]) => {
        const release = await acquireMany(entries);
        await tick();
        release();
      };
      await Promise.all([run([["a", a], ["b", b]]), run([["b", b], ["a", a]])]);
    }
    expect(a.isLocked || b.isLocked).toBe(false);
  });
});

describe("queue", () => {
  it("runs jobs in FIFO order", async () => {
    const q = new JobQueue();
    const log: number[] = [];
    await Promise.all([1, 2, 3].map((n) => q.run(async () => { await tick(); log.push(n); })));
    expect(log).toEqual([1, 2, 3]);
  });

  it("a job holding the queue across awaits blocks later jobs", async () => {
    const q = new JobQueue();
    const log: string[] = [];
    const first = q.run(async () => { log.push("first:start"); await tick(); await tick(); log.push("first:end"); });
    const second = q.run(() => { log.push("second"); });
    await Promise.all([first, second]);
    expect(log).toEqual(["first:start", "first:end", "second"]);
  });

  it("a throwing job rejects only itself and does not block the queue", async () => {
    const q = new JobQueue();
    const bad = q.run(() => { throw new Error("nope"); });
    const asyncBad = q.run(async () => { throw new Error("nope async"); });
    const good = q.run(() => 42);
    await expect(bad).rejects.toThrow("nope");
    await expect(asyncBad).rejects.toThrow("nope async");
    await expect(good).resolves.toBe(42);
  });
});

function fakeClock(): Clock & { slept: number[] } {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } };
}

describe("busy retry", () => {
  it("retries a busy error until success, with growing backoff", async () => {
    const clock = fakeClock();
    let calls = 0;
    const result = await withBusyRetry(() => {
      calls++;
      if (calls < 4) throw dbError(5, "database is locked");
      return "ok";
    }, { busyTimeoutMs: 5000, clock });
    expect(result).toBe("ok");
    expect(calls).toBe(4);
    expect(clock.slept).toEqual([5, 10, 20]);
  });

  it("also retries the busy-snapshot code 517", async () => {
    const clock = fakeClock();
    let calls = 0;
    await withBusyRetry(() => { if (++calls < 2) throw dbError(517, "database is locked"); }, { busyTimeoutMs: 1000, clock });
    expect(calls).toBe(2);
  });

  it("gives up after busyTimeoutMs and rethrows the retryable error", async () => {
    const clock = fakeClock();
    let calls = 0;
    const error = dbError(5, "database is locked");
    await expect(withBusyRetry(() => { calls++; throw error; }, { busyTimeoutMs: 300, clock })).rejects.toThrow("database is locked");
    expect(clock.now()).toBe(300);
    expect(calls).toBeGreaterThan(2);
    expect(Math.max(...clock.slept)).toBeLessThan(101);
  });

  it("does not retry non-busy errors", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(withBusyRetry(() => { calls++; throw dbError(1, "SQL logic error"); }, { busyTimeoutMs: 1000, clock })).rejects.toThrow("SQL logic error");
    expect(calls).toBe(1);
  });

  it("never retries inside a transaction", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(withBusyRetry(() => { calls++; throw dbError(5, "database is locked"); }, { busyTimeoutMs: 1000, clock, inTransaction: () => true })).rejects.toThrow("locked");
    expect(calls).toBe(1);
    expect(clock.slept).toEqual([]);
  });

  it("with busyTimeoutMs 0 it does not wait at all", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(withBusyRetry(() => { calls++; throw dbError(5, "database is locked"); }, { busyTimeoutMs: 0, clock })).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("the native slice is min(busyTimeoutMs, 50) (ISSUE C-8: one native wait can take about twice the slice)", () => {
    expect(nativeBusySlice(5000)).toBe(50);
    expect(nativeBusySlice(50)).toBe(50);
    expect(nativeBusySlice(30)).toBe(30);
    expect(nativeBusySlice(0)).toBe(0);
  });

  it("the real clock sleeps asynchronously", async () => {
    const t0 = realClock.now();
    await realClock.sleep(15);
    expect(realClock.now() - t0 > 10).toBe(true);
  });
});
