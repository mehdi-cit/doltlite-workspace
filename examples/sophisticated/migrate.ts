// Schema v2 through a migration workspace (GUIDE 12): one atomic multi-statement string per database,
// idempotent through schema_version, saved and merged like data. A schema conflict is resolved by undoing our change.
import { Workspace, WorkspaceOperationError } from "doltlite-workspace";
import type { Out } from "./conflicts.ts";
import { COMMITTER, DB_IDS, type DbId, type Files } from "./databases.ts";

/** Identifiers and text here are constants of this file, never input. */
export const V2_STATEMENTS: Record<DbId, string> = {
  purchasing:
    "ALTER TABLE purchase_orders ADD COLUMN expected_at TEXT; " +
    "ALTER TABLE purchase_orders ADD COLUMN erp_ref INTEGER; " +
    "ALTER TABLE po_lines ADD COLUMN note TEXT NOT NULL DEFAULT ''; " +
    "INSERT INTO schema_version(v, note) VALUES (2, 'v2');",
  inventory:
    "ALTER TABLE items ADD COLUMN attributes TEXT NOT NULL DEFAULT '{}'; " +
    "ALTER TABLE items ADD COLUMN thumbnail BLOB; " +
    "INSERT INTO schema_version(v, note) VALUES (2, 'v2');",
  partners: "INSERT INTO schema_version(v, note) VALUES (2, 'v2');"
};

export interface MigrationHooks {
  /** test seam: runs after the migration was saved and before it is merged (a colleague changes the schema here) */
  beforeMerge?: () => Promise<void>;
}

export interface MigrationResult { migrated: DbId[]; schemaConflict: string[]; fallbackColumn: string | undefined }

export async function migrate(files: Files, out: Out, hooks: MigrationHooks = {}): Promise<MigrationResult> {
  const result: MigrationResult = { migrated: [], schemaConflict: [], fallbackColumn: undefined };
  const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  try {
    for (const id of DB_IDS) await ws.attachInstance(id, files[id]);
    for (const id of DB_IDS) {
      const version = ((await ws.queryInstance(id, "SELECT coalesce(max(v), 1) AS v FROM schema_version")) as { v: number }[])[0]?.v ?? 1;
      if (version < 2) {
        await ws.executeInstance(id, V2_STATEMENTS[id]);   // one atomic unit
        result.migrated.push(id);
      }
    }
    if (result.migrated.length === 0) {
      out("MIGRATION: every database is already at schema v2; nothing to save or merge");
      await ws.destroy();
      return result;
    }
    await ws.saveWork("migrate to schema v2");
    await hooks.beforeMerge?.();
    try {
      await ws.mergeBack();
    } catch (error) {
      const conflicts = error instanceof WorkspaceOperationError ? error.reports.flatMap((r) => r.schemaConflicts.map((c) => `${r.instanceId}.${c.table}: ${c.description}`)) : [];
      if (conflicts.length === 0) throw error;
      result.schemaConflict = conflicts;
      for (const c of conflicts) out(`SCHEMA CONFLICT ${c}`);
      // neither a plan nor force can resolve it: undo our column, merge (the colleague's definition wins), sync, add ours under another name
      await ws.executeInstance("purchasing", "ALTER TABLE po_lines DROP COLUMN note");
      await ws.saveWork("migration: undo po_lines.note (another definition exists)");
      await ws.mergeBack();
      await ws.syncFromSource();
      await ws.executeInstance(
        "purchasing",
        "ALTER TABLE po_lines ADD COLUMN line_note TEXT NOT NULL DEFAULT ''; " +
        "UPDATE schema_version SET note = 'note taken by another definition; using line_note' WHERE v = 2;"
      );
      await ws.saveWork("migration: po_lines.line_note instead of note");
      await ws.mergeBack();
      result.fallbackColumn = "line_note";
    }
    out(`MIGRATION: schema v2 merged into main for ${result.migrated.join(", ")}`);
    await ws.destroy();
    return result;
  } catch (error) {
    if (error instanceof WorkspaceOperationError && error.partial) throw error;   // keep the sandboxes: run again
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}
