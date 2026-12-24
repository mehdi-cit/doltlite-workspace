import { setImmediate } from "node:timers";

/** The driver is synchronous, so work that is queued back to back would keep timers and sockets waiting until all of it is done. */
const MAX_SLICE_MS = 10;

let lastTurn = performance.now();
let turn: Promise<void> | undefined;

/**
 * Let the event loop run when this process has worked for more than a slice without a turn. Called before every library statement.
 * All callers share one turn and check the time again after it: the first one works, the others wait for the next turn.
 */
export async function breathe(): Promise<void> {
  while (performance.now() - lastTurn > MAX_SLICE_MS) {
    turn ??= new Promise((resolve) => {
      setImmediate(() => {
        turn = undefined;
        lastTurn = performance.now();
        resolve();
      });
    });
    await turn;
  }
}
