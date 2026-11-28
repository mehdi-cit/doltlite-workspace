/**
 * Per-connection FIFO job queue (D8). A job runs to completion, across awaits, before the next starts.
 * A throwing job rejects its own promise and does not block the queue.
 */
export class JobQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(job: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(job, job);
    this.tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}
