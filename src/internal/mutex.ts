/** Async FIFO mutex. NOT re-entrant: acquiring it twice from the same flow deadlocks (trap 12). */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  private held = false;

  get isLocked(): boolean {
    return this.held;
  }

  /** Resolves with a release function once the mutex is free. */
  acquire(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    return previous.then(() => {
      this.held = true;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        this.held = false;
        release();
      };
    });
  }
}

/**
 * Acquire several mutexes in sorted key order (deadlock-free between concurrent callers) and return one release function.
 * Duplicate keys are acquired once. If acquiring fails part-way, what was acquired is released.
 */
export async function acquireMany(entries: Iterable<[string, Mutex]>): Promise<() => void> {
  const unique = new Map<string, Mutex>();
  for (const [key, mutex] of entries) unique.set(key, mutex);
  const keys = [...unique.keys()].sort();
  const releases: (() => void)[] = [];
  try {
    for (const key of keys) {
      const mutex = unique.get(key);
      if (mutex === undefined) continue;
      releases.push(await mutex.acquire());
    }
  } catch (e) {
    for (const r of releases.reverse()) r();
    throw e;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const r of releases.reverse()) r();
  };
}
