// Test-only failure injection for the merge engine (PROMPT phase 5). Not exported from the package index and not part of any
// public type: a test sets `workspace[TEST_HOOK] = (point) => { throw ... }`. Points:
//   afterPrepare:<instanceId>   after an instance is prepared; a throw aborts the whole call like a crash
//   beforeCommit:<instanceId>   inside that instance's commit step; a throw is that instance's failure, the others continue
//   afterCommit:<instanceId>    after that instance committed; a throw aborts the call like a crash (the rest stay uncommitted)
export const TEST_HOOK: unique symbol = Symbol.for("doltlite-workspace.test-hook");

export type FailureHook = (point: string) => void;

export function hookOf(owner: object): FailureHook | undefined {
  const h = (owner as Record<symbol, unknown>)[TEST_HOOK];
  return typeof h === "function" ? (h as FailureHook) : undefined;
}
