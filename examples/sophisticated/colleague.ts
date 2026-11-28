// The colleague as a SECOND Workspace in the same process (GUIDE 7.6), and the advisory hints of the app's workspace (GUIDE 13).
import { Workspace } from "doltlite-workspace";
import { enableHints, type ConflictHint } from "doltlite-workspace/hints";
import type { Out } from "./conflicts.ts";
import type { Files } from "./databases.ts";

export const COLLEAGUE = { name: "Colleague", email: "colleague@example.invalid" } as const;

export interface HintWatcher {
  /** every distinct hint line printed so far */
  lines: string[];
  /** the current list, computed now (always works, also for changes made by other processes) */
  now(label: string): Promise<ConflictHint[]>;
  stop(): void;
}

const describeHint = (h: ConflictHint): string =>
  `HINT ${h.instanceId}.${h.table}: ${h.kind} (${h.level})${h.otherBranch === undefined ? "" : ` with ${h.otherBranch}`}`;

/** `enableHints` for the whole session: print every conflict-risk event; stop() before destroy. */
export function startHints(ws: Workspace, out: Out): HintWatcher {
  const hints = enableHints(ws, { includeUncommitted: false });
  const lines: string[] = [];
  let stopped = false;
  const show = (list: readonly ConflictHint[]): void => {
    for (const h of list) {
      const line = describeHint(h);
      if (!lines.includes(line)) { lines.push(line); if (!stopped) out(line); }
    }
  };
  hints.on("conflict-risk", (list: ConflictHint[]) => show(list));
  return {
    lines,
    async now(label) {
      const list = await hints.conflictHints();
      out(`HINTS ${label}: ${list.length} hint(s)`);
      show(list);
      return list;
    },
    stop() {
      stopped = true;
      hints.stop();
    }
  };
}

export interface ColleagueHooks {
  /** called after the colleague saved and before it merges: its sandbox exists, the app's hints can see the overlap */
  betweenSaveAndMerge?: () => Promise<void>;
}

/** Burst 2 (C7): the colleague deactivates item 17 in its own workspace, saves, merges. */
export async function colleagueDeactivatesItem17(files: Files, out: Out, hooks: ColleagueHooks = {}): Promise<void> {
  const ws = new Workspace({ defaultSourceBranch: "main", sandboxBranchName: "ws-colleague-0001", committer: COLLEAGUE });
  try {
    await ws.attachInstance("inventory", files.inventory);
    await ws.executeInstance("inventory", "UPDATE items SET active = 0 WHERE id = ?", [17]);
    await ws.saveWork("colleague: deactivate item 17");
    await hooks.betweenSaveAndMerge?.();
    await ws.mergeBack();
    out("COLLEAGUE session merged: item 17 is now inactive on main");
    await ws.destroy();
  } catch (error) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}
