import { isRetryable } from "../errors.js";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
};

/**
 * The native busy slice: short, so a synchronous wait never freezes the event loop for long (D33).
 * 50 ms, not 100: measured with @dolthub/doltlite 0.51.15, one BEGIN IMMEDIATE against a lock held by another process waits
 * about TWICE the native busy timeout in a single synchronous call (about 190 ms for a 100 ms slice), so the event loop froze
 * for about 200 ms per attempt and over 400 ms under CPU load (ISSUE C-8). With 50 ms one attempt blocks about 100 ms; the
 * asynchronous retry loop (withBusyRetry) still waits the full busyTimeoutMs in total.
 */
export const NATIVE_BUSY_SLICE_MS = 50;
export function nativeBusySlice(busyTimeoutMs: number): number {
  return Math.min(busyTimeoutMs, NATIVE_BUSY_SLICE_MS);
}

export interface BusyOptions {
  busyTimeoutMs: number;
  clock?: Clock;
  /** Retries are only safe outside a transaction (spec 3.4). */
  inTransaction?: () => boolean;
}

const FIRST_DELAY_MS = 5;
const MAX_DELAY_MS = 100;

/**
 * Run `fn` and retry it asynchronously with backoff while it throws a busy error, until `busyTimeoutMs` has passed.
 * Never retries while a transaction is open. When time runs out the last error is rethrown (it is `retryable`).
 * Only call this at safe restart points: BEGIN IMMEDIATE, a single autocommit statement, a read outside a transaction.
 */
export async function withBusyRetry<T>(fn: () => T, options: BusyOptions): Promise<T> {
  const clock = options.clock ?? realClock;
  const start = clock.now();
  let delay = FIRST_DELAY_MS;
  for (;;) {
    try {
      return fn();
    } catch (e) {
      if (!isRetryable(e)) throw e;
      if (options.inTransaction?.() === true) throw e;
      const remaining = options.busyTimeoutMs - (clock.now() - start);
      if (remaining <= 0) throw e;
      await clock.sleep(Math.min(delay, remaining));
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    }
  }
}
