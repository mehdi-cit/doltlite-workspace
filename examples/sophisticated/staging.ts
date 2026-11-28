// A staging branch that a person promotes later (GUIDE 4, "Choosing the source branch").
import { DoltLiteInstance, Workspace, doltliteAdapter } from "doltlite-workspace";
import type { Out } from "./conflicts.ts";
import { COMMITTER, type Files } from "./databases.ts";

/** Standalone connection: creates the branch from main's tip if it is missing (idempotent). */
export async function ensureStaging(files: Files, out: Out): Promise<"created" | "already there"> {
  const db = new DoltLiteInstance(files.inventory, doltliteAdapter, { branch: "main", committer: COMMITTER });
  try {
    const names = ((await db.query("SELECT name FROM dolt_branches")) as { name: string }[]).map((r) => r.name);
    if (names.includes("staging")) { out("STAGING branch: already there"); return "already there"; }
    await db.branch("staging");
    out("STAGING branch: created in inventory.db");
    return "created";
  } finally {
    await db.close();
  }
}

/** A proposal workspace: sandbox copied from `staging` (the workspace has no defaultSourceBranch), merged into staging only. */
export async function proposePrices(files: Files, out: Out): Promise<void> {
  const ws = new Workspace({ committer: COMMITTER });
  try {
    await ws.attachInstance("inventory", files.inventory, { sourceBranch: "staging" });
    await ws.executeInstance("inventory", "UPDATE items SET unit_cost_cents = unit_cost_cents * 11 / 10 WHERE id IN (?, ?)", [21, 22]);
    await ws.saveWork("proposal: items 21 and 22 plus 10 percent");
    await ws.mergeBack();
    await ws.destroy();
    out("PROPOSAL merged into staging only (items 21 and 22 +10 %); main is untouched until an administrator promotes it");
  } catch (error) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}

/** The administrator's promotion (standalone connection on main, merge of staging). */
export async function promoteStaging(files: Files, out: Out): Promise<boolean> {
  const db = new DoltLiteInstance(files.inventory, doltliteAdapter, { branch: "main", committer: { name: "Administrator", email: "admin@example.invalid" } });
  try {
    const result = await db.merge("staging");
    out(`PROMOTION: staging merged into main by the administrator: ${result.success}`);
    return result.success;
  } finally {
    await db.close();
  }
}
