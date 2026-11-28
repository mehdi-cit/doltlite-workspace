// Who decides. One question type per kind of problem, each with its own answers (a discriminated union).
import * as readline from "node:readline/promises";
import type { Out, RowConflict } from "./conflicts.ts";
import { sameValue } from "./conflicts.ts";
import type { RuleProblem } from "./rules.ts";

export type RowDecision =
  | { take: "mine" }
  | { take: "theirs" }
  | { take: "values"; values: Record<string, unknown> }
  | { take: "abort" };

/** Two rows that together break a UNIQUE constraint (constraintViolations carries no rows). */
export interface Duplicate {
  table: string;                       // "inventory.items"
  unique: string;                      // the clashing column, here sku
  mine: Record<string, unknown>;
  theirs: Record<string, unknown>;
}
export type DuplicateDecision =
  | { take: "adopt-theirs" }
  | { take: "rename-mine"; newValue: string }
  | { take: "abort" };

export interface ActiveItem { id: number; sku: string; name: string; unitCostCents: number }
export type RuleDecision =
  | { take: "substitute"; itemId: number }
  | { take: "remove-line" }
  | { take: "restore" }
  | { take: "abort" };

export interface Resolver {
  readonly name: string;
  /** Release anything the resolver holds (a console). */
  close?(): void;
  /** The review step: approve what is about to be published? */
  approve(summary: unknown): Promise<boolean> | boolean;
  rowConflicts(conflicts: RowConflict[]): Promise<RowDecision[]>;
  duplicates(duplicates: Duplicate[]): Promise<DuplicateDecision[]>;
  ruleProblems(problems: RuleProblem[], activeItems: ActiveItem[]): Promise<RuleDecision[]>;
}

/** The decisions of plan section 7, so that the default run is deterministic. */
export function scriptedResolver(): Resolver {
  return {
    name: "scripted",
    approve: () => true,
    rowConflicts: async (conflicts) => conflicts.map((c): RowDecision => {
      if (c.table === "items" && sameValue(c.key.id, 10)) return { take: "values", values: { unit_cost_cents: 1075 } };   // C1: the negotiated price
      if (c.table === "items" && sameValue(c.key.id, 11)) return { take: "theirs" };                                    // C2
      if (c.table === "po_lines") return { take: "mine" };                                                              // C3: restore the line
      return { take: "theirs" };
    }),
    duplicates: async (duplicates) => duplicates.map((): DuplicateDecision => ({ take: "adopt-theirs" })),              // C5
    ruleProblems: async (problems, active) => problems.map((p): RuleDecision => {                                        // C7: the next active item by id
      const next = active.filter((i) => p.itemId !== undefined && i.id > p.itemId).sort((a, b) => a.id - b.id)[0];
      return next === undefined ? { take: "remove-line" } : { take: "substitute", itemId: next.id };
    })
  };
}

/** `--decisions theirs`: every question answered with the peer's side. */
export function theirsResolver(): Resolver {
  return {
    name: "theirs",
    approve: () => true,
    rowConflicts: async (conflicts) => conflicts.map((): RowDecision => ({ take: "theirs" })),   // C3: the line stays deleted
    duplicates: async (duplicates) => duplicates.map((): DuplicateDecision => ({ take: "adopt-theirs" })),
    ruleProblems: async (problems) => problems.map((): RuleDecision => ({ take: "remove-line" }))   // accept the deactivation: drop the offending line
  };
}

/** `--decisions abort`: reject in the review step. */
export function rejectingResolver(): Resolver {
  return { ...scriptedResolver(), name: "abort", approve: () => false };
}

/** A resolver that gives up at the first question of any kind. */
export function abortingResolver(): Resolver {
  return {
    name: "abort-at-first-question",
    approve: () => true,
    rowConflicts: async (conflicts) => conflicts.map((): RowDecision => ({ take: "abort" })),
    duplicates: async (duplicates) => duplicates.map((): DuplicateDecision => ({ take: "abort" })),
    ruleProblems: async (problems) => problems.map((): RuleDecision => ({ take: "abort" }))
  };
}

/** Wraps a resolver and counts the questions it was asked (tests). */
export function countingResolver(inner: Resolver): Resolver & { asked: { rows: number; duplicates: number; rules: number } } {
  const asked = { rows: 0, duplicates: 0, rules: 0 };
  return {
    name: `counting(${inner.name})`,
    asked,
    approve: (s) => inner.approve(s),
    rowConflicts: async (c) => { asked.rows += c.length; return inner.rowConflicts(c); },
    duplicates: async (d) => { asked.duplicates += d.length; return inner.duplicates(d); },
    ruleProblems: async (p, a) => { asked.rules += p.length; return inner.ruleProblems(p, a); }
  };
}

/** `--interactive`: asks on the console (not used by the tests). */
export function interactiveResolver(out: Out): Resolver {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question: string, allowed: readonly string[]): Promise<string> => {
    for (;;) {
      const answer = (await rl.question(`${question} `)).trim().toLowerCase();
      if (allowed.includes(answer)) return answer;
      out(`please answer one of: ${allowed.join(", ")}`);
    }
  };
  return {
    name: "interactive",
    close: () => rl.close(),
    approve: async () => (await ask("Publish these changes? [y]es [n]o", ["y", "n"])) === "y",
    rowConflicts: async (conflicts) => {
      const decisions: RowDecision[] = [];
      for (const c of conflicts) {
        const a = await ask(`conflict ${c.table} ${JSON.stringify(c.key)}: [m]ine [t]heirs [v]alue [a]bort`, ["m", "t", "v", "a"]);
        if (a === "m") decisions.push({ take: "mine" });
        else if (a === "t") decisions.push({ take: "theirs" });
        else if (a === "a") decisions.push({ take: "abort" });
        else {
          const column = (await rl.question("column to set: ")).trim();
          const raw = (await rl.question("value (a JSON literal): ")).trim();
          const allowedColumns = c.columns.map((x) => x.column);
          if (!allowedColumns.includes(column)) { out(`unknown column; taking theirs`); decisions.push({ take: "theirs" }); continue; }
          try { decisions.push({ take: "values", values: { [column]: JSON.parse(raw) as unknown } }); }
          catch { out("not a JSON literal; taking theirs"); decisions.push({ take: "theirs" }); }
        }
      }
      return decisions;
    },
    duplicates: async (duplicates) => {
      const decisions: DuplicateDecision[] = [];
      for (const d of duplicates) {
        const a = await ask(`duplicate ${d.table}.${d.unique}=${String(d.mine[d.unique])}: [a]dopt theirs [r]ename mine [x] abort`, ["a", "r", "x"]);
        if (a === "a") decisions.push({ take: "adopt-theirs" });
        else if (a === "x") decisions.push({ take: "abort" });
        else decisions.push({ take: "rename-mine", newValue: `${String(d.mine[d.unique])}-mine` });
      }
      return decisions;
    },
    ruleProblems: async (problems, active) => {
      const decisions: RuleDecision[] = [];
      for (const p of problems) {
        out(`  active items offered: ${active.slice(0, 8).map((i) => i.id).join(", ")} ...`);
        const a = await ask(`${p.text}: [s]ubstitute [d]elete the line [r]estore the item [x] abort`, ["s", "d", "r", "x"]);
        if (a === "s") {
          const id = Number((await rl.question("item id: ")).trim());
          decisions.push(active.some((i) => i.id === id) ? { take: "substitute", itemId: id } : { take: "remove-line" });
        } else if (a === "d") decisions.push({ take: "remove-line" });
        else if (a === "r") decisions.push({ take: "restore" });
        else decisions.push({ take: "abort" });
      }
      return decisions;
    }
  };
}
