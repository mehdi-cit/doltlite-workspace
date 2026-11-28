// A resolver that only ever sees ws.agentView() (never the Workspace) and the text of WORKSPACE_AGENT_GUIDE.
// It calls no LLM: fixed rules written to reproduce the scripted decisions (GUIDE 7.7, 13).
import { LibraryError, WORKSPACE_AGENT_GUIDE, WORKSPACE_ALLOWED_DOLT_FUNCTIONS, type AgentWorkspace } from "doltlite-workspace";
import type { Out, RowConflict } from "./conflicts.ts";
import { sameValue } from "./conflicts.ts";
import type { ActiveItem, Duplicate, DuplicateDecision, Resolver, RowDecision, RuleDecision } from "./resolver.ts";
import type { RuleProblem } from "./rules.ts";

export function agentResolver(view: AgentWorkspace, out: Out): Resolver {
  let introduced = false;
  const introduce = async (): Promise<void> => {
    if (introduced) return;
    introduced = true;
    out(`AGENT instructions: WORKSPACE_AGENT_GUIDE (${WORKSPACE_AGENT_GUIDE.length} characters); allowed dolt functions: ${WORKSPACE_ALLOWED_DOLT_FUNCTIONS.length}`);
    const description = await view.describe();   // start from describe(): no file paths in it
    out(`AGENT describe(): sandbox ${description.sandboxBranch}, instances ${description.instances.map((i) => i.id).join(", ")}`);
    const diff = await view.diff();
    out(`AGENT diff(): ${diff.map((d) => `${d.instanceId}: ${d.tables.map((t) => t.name).join("/")}`).join("; ")}`);
    try {
      await view.queryInstance("inventory", "SELECT dolt_commit('-Am', 'x')");
      out("AGENT dolt_commit unexpectedly worked");
    } catch (error) {
      out(`AGENT tried dolt_commit: refused with ${error instanceof LibraryError ? error.code : "an error"}`);
    }
  };

  const theirRow = async (c: RowConflict): Promise<Record<string, unknown> | undefined> => {
    // read main as it is now: dolt_at_<table>(branch), read-only, allowed through the view
    if (c.table !== "items") return undefined;
    const branch = (await view.describe()).instances.find((i) => i.id === c.instanceId)?.sourceBranch ?? "main";
    return ((await view.queryInstance(c.instanceId, "SELECT id, name, unit_cost_cents FROM dolt_at_items(?) WHERE id = ?", [branch, c.key.id])) as Record<string, unknown>[])[0];
  };

  const decide = async (c: RowConflict): Promise<RowDecision> => {
    if (c.source === null && c.sandbox !== null) return { take: "mine" };            // a deleted row you modified is restored
    if (c.table === "items") {
      const cost = c.columns.find((x) => x.column === "unit_cost_cents");
      const row = await theirRow(c);
      if (cost !== undefined && cost.conflicting && c.sandbox !== null && c.base !== null && row !== undefined) {
        const reworked = Object.keys(row).some((k) => k !== "unit_cost_cents" && !sameValue(row[k], c.base?.[k]));
        if (reworked) return { take: "values", values: { unit_cost_cents: Math.floor((Number(cost.sandbox) + Number(cost.source)) / 2) } };   // C1: the midpoint
        return { take: "theirs" };                                                                                                           // C2
      }
    }
    return { take: "theirs" };                                                       // a change only the colleague made is taken
  };

  return {
    name: "agent",
    approve: () => true,
    rowConflicts: async (conflicts) => { await introduce(); return Promise.all(conflicts.map(decide)); },
    duplicates: async (duplicates: Duplicate[]) => { await introduce(); return duplicates.map((): DuplicateDecision => ({ take: "adopt-theirs" })); },
    ruleProblems: async (problems: RuleProblem[], active: ActiveItem[]) => {
      await introduce();
      return problems.map((p): RuleDecision => {                                      // the next active item by id
        const next = active.filter((i) => p.itemId !== undefined && i.id > p.itemId).sort((a, b) => a.id - b.id)[0];
        return next === undefined ? { take: "remove-line" } : { take: "substitute", itemId: next.id };
      });
    }
  };
}
