// Review before the first merge attempt (GUIDE 7.2): show what is about to be published and check it.
import { primaryKeysOf, readConflicts } from "./conflicts.ts";
import type { HintWatcher } from "./colleague.ts";
import type { Session } from "./save.ts";

/** The tables the app is expected to have changed, per database (milestone 1). */
export const EXPECTED_CHANGED: Record<string, string[]> = {
  partners: ["supplier_sites", "suppliers"],
  inventory: ["item_tags", "items", "stock", "warehouses"],
  purchasing: ["po_lines", "purchase_orders"]
};

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

export interface ReviewSummary {
  status: unknown;
  changedTables: Record<string, string[]>;
  commits: Record<string, string[]>;
}

export async function reviewBeforeMerge(s: Pick<Session, "ws" | "out" | "resolver">, expected: Record<string, string[]> = EXPECTED_CHANGED, hints?: HintWatcher): Promise<boolean> {
  const { ws, out } = s;
  out("REVIEW before the first merge attempt");
  const status = await ws.status();
  for (const st of status) {
    out(`  ${st.id}: unmergedCommits=${st.unmergedCommits} behindSource=${st.behindSource} sourceDirty=${st.sourceDirty} uncommitted=${st.uncommitted.length}`);
  }
  const diffs = await ws.diff();   // the sandbox's own changes only: the colleague's commits do not show up here
  const changedTables: Record<string, string[]> = {};
  for (const d of diffs) {
    changedTables[d.instanceId] = d.tables.map((t) => t.name).sort();
    for (const t of d.tables) {
      out(`  ${d.instanceId}.${t.name}: ${t.diffType} +${t.stat?.rows_added ?? 0} ~${t.stat?.rows_modified ?? 0} -${t.stat?.rows_deleted ?? 0} rows`);
    }
  }
  const itemRows = await ws.diff({ instanceId: "inventory", tables: ["items"], includeRows: true, limit: 50 });   // rows too
  const rowCount = itemRows.flatMap((d) => d.tables).reduce((n, t) => n + (t.rows?.length ?? 0), 0);
  out(`  inventory.items: ${rowCount} changed row(s) listed with their from_/to_ columns`);
  const commits: Record<string, string[]> = {};
  for (const l of await ws.log()) {
    const list = l.commits as { message: string }[];   // typed as unknown[] by the library
    commits[l.instanceId] = list.map((c) => c.message);
    for (const c of list) out(`  ${l.instanceId} commit: ${c.message}`);
  }
  // early detection (GUIDE 7.9): the same conflicts a merge would meet, before trying
  const early = await ws.previewSync({ includeRows: true, rowLimit: 1000 });
  const earlyConflicts = readConflicts(early, "sync", await primaryKeysOf(ws, early));
  out(`  EARLY previewSync: ${earlyConflicts.length} data conflict(s), ${early.instances.reduce((n, i) => n + i.constraintViolations.length, 0)} constraint violation table(s); clean=${early.clean}`);
  await hints?.now("in the review step");
  for (const id of new Set([...Object.keys(expected), ...Object.keys(changedTables)])) {
    const want = [...(expected[id] ?? [])].sort();
    const got = changedTables[id] ?? [];
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      throw new ReviewError(`${id}: the sandbox changed ${JSON.stringify(got)} but only ${JSON.stringify(want)} may change`);
    }
  }
  if (!(await s.resolver.approve({ status, changedTables, commits } satisfies ReviewSummary))) return false;
  out("REVIEW approved");
  return true;
}
