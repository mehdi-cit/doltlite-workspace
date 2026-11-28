// Change set -> sandbox, early rules, the merge loop with its kinds of refusal (plan section 7, "save.ts").
import { DoltLiteInstance, LibraryError, WorkspaceOperationError, doltliteAdapter, toJsonValue, type AgentWorkspace, type Workspace } from "doltlite-workspace";
import { countChanges, isEmpty, type ChangeSet } from "doltlite-workspace/mapper";
import { DB_IDS, type DbId, type Files } from "./databases.ts";
import { printRowConflicts, primaryKeysOf, readConflicts, refusalOf, retrying, type Out, type RowConflict } from "./conflicts.ts";
import { changesOf, loadGraphs, writeChangeSet, type Graphs } from "./graphs.ts";
import { applyDuplicateDecision, applyRowDecision, applyRuleDecision } from "./resolve.ts";
import type { ActiveItem, Duplicate, DuplicateDecision, Resolver, RowDecision, RuleDecision } from "./resolver.ts";
import { afterChange, checkRules, loadRuleTables, validateMerged, type RuleProblem } from "./rules.ts";

export class AbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AbortedError";
  }
}

export type JobState = "started" | "saved" | "constraints-fixed" | "conflicts-resolved" | "rules-fixed" | "merged" | "done";

export interface AuditEntry { kind: string; round: number; data: unknown }

export interface Session {
  ws: Workspace;
  agent: AgentWorkspace;            // every write of the application goes through the agent view (GUIDE 7.7)
  files: Files;
  out: Out;
  resolver: Resolver;
  audit: AuditEntry[];
  attempts: number;
  /** burst 2 hook: called once, after the conflicts of burst 1 were resolved and saved */
  afterConflictsResolved?: (() => Promise<void>) | undefined;
  /** the colleague's `finish()` hook, called when a source is dirty */
  onSourceDirty?: () => Promise<void>;
  /** answers a resumed job already has: the same questions are not asked twice */
  storedAnswer?: ((kind: string, questions: unknown) => unknown) | undefined;
  lastStored?: ((kind: string) => { questions: unknown; decisions: unknown } | undefined) | undefined;
  /** a decision was taken: store it in the job record at once */
  onDecision?: ((kind: string, questions: unknown, decisions: unknown) => Promise<void>) | undefined;
  /** named points inside a step (a crash test can stop the process there) */
  checkpoint?: ((name: string) => Promise<void>) | undefined;
  /** job checkpoints (milestone 2) */
  onState?: ((state: JobState, data?: Record<string, unknown>) => Promise<void>) | undefined;
  /** the main heads right after every refused attempt (tests) */
  heads: Record<string, string>[];
  decisionsLog: unknown[];
}

export const POLICY_PLAN_TABLES: Record<string, Record<string, "sandbox" | "source">> = { inventory: { stock: "sandbox" } };
export const isPolicyTable = (instanceId: string, table: string): boolean => POLICY_PLAN_TABLES[instanceId]?.[table] !== undefined;

export async function headsOf(files: Files): Promise<Record<DbId, string>> {
  const heads = {} as Record<DbId, string>;
  for (const id of DB_IDS) {
    const db = new DoltLiteInstance(files[id], doltliteAdapter, { branch: "main" });
    try {
      heads[id] = String(((await db.query("SELECT dolt_hashof('HEAD') AS h")) as { h: string }[])[0]?.h);
    } finally {
      await db.close();
    }
  }
  return heads;
}

async function answer<Q, D>(s: Session, kind: string, questions: Q[], ask: () => Promise<D[]>): Promise<D[]> {
  const stored = s.storedAnswer?.(kind, questions) as D[] | undefined;
  if (stored !== undefined) {
    s.out(`DECISIONS reused from the job record (${kind}): the resolver is not asked again`);
    return stored;
  }
  const decisions = await ask();
  await s.onDecision?.(kind, questions, decisions);
  return decisions;
}

const json = (out: Out, label: string, data: unknown): void => out(`JSON ${label} ${JSON.stringify(toJsonValue(data))}`);

/** Early validation (GUIDE 10, step 2): the rules on the rows as they will be after the change set. */
export async function checkEarly(ws: Workspace, cs: ChangeSet): Promise<RuleProblem[]> {
  const before = await loadRuleTables((db, sql) => ws.queryInstance(db, sql));
  return checkRules(afterChange(before, cs));
}

export async function writeChecked(s: Session, cs: ChangeSet, what: string): Promise<void> {
  const problems = await checkEarly(s.ws, cs);
  if (problems.length > 0) throw new Error(`${what} breaks rules between databases:\n  ${problems.map((p) => p.text).join("\n  ")}`);
  await writeChangeSet(s.agent, cs);
}

// ---------------------------------------------------------------- the three kinds of fix

async function fixConstraints(s: Session, round: number, sourceBranch: string): Promise<number> {
  const g = await loadGraphs(s.ws);
  const theirsRows = (await s.ws.queryInstance("inventory", "SELECT id, sku, name, unit_cost_cents, active, attributes, thumbnail FROM dolt_at_items(?)", [sourceBranch])) as Record<string, unknown>[];
  const dups: Duplicate[] = [];
  for (const item of g.items.values()) {
    const clash = theirsRows.find((t) => t.sku === item.sku && Number(t.id) !== item.id);
    if (clash !== undefined) {
      dups.push({ table: "inventory.items", unique: "sku", mine: { id: item.id, sku: item.sku, name: item.name, unit_cost_cents: item.unitCost.cents, active: item.active ? 1 : 0, attributes: JSON.stringify(item.attributes), thumbnail: item.thumbnail }, theirs: clash });
    }
  }
  if (dups.length === 0) throw new Error("the merge reports constraint violations, but no duplicate sku was found; this example only knows items.sku");
  s.out(`CONSTRAINT VIOLATION  inventory.items: ${dups.length} duplicate(s) under UNIQUE(sku); no rows come with it, they were found with dolt_at_items(${JSON.stringify(sourceBranch)})`);
  dups.forEach((d, i) => {
    s.out(`CONFLICT ${i + 1} of ${dups.length}  inventory.items  both created ${String(d.mine.sku)}`);
    s.out(`  yours : id=${String(d.mine.id)} name=${JSON.stringify(d.mine.name)} unit_cost_cents=${String(d.mine.unit_cost_cents)}`);
    s.out(`  theirs: id=${String(d.theirs.id)} name=${JSON.stringify(d.theirs.name)} unit_cost_cents=${String(d.theirs.unit_cost_cents)}`);
    s.out("  options: [a]dopt theirs  [r]ename mine");
  });
  json(s.out, "duplicates", dups);
  const decisions: DuplicateDecision[] = await answer(s, "duplicates", dups, () => s.resolver.duplicates(dups));
  dups.forEach((_d, i) => s.out(`DECISION ${i + 1}: ${JSON.stringify(decisions[i])} (${s.resolver.name})`));
  json(s.out, "duplicate-decisions", decisions);
  s.audit.push({ kind: "duplicates", round, data: { dups, decisions } });
  s.decisionsLog.push({ kind: "duplicates", dups, decisions });
  if (decisions.some((d) => d.take === "abort")) throw new AbortedError("aborted at a duplicate question");
  dups.forEach((d, i) => applyDuplicateDecision(g, d, decisions[i] ?? { take: "adopt-theirs" }));
  await writeChecked(s, changesOf(g).all, "the duplicate fix");
  await s.ws.saveWork(`resolve ${dups.length} duplicate sku(s): ${decisions.map((d) => d.take).join(", ")}`);
  await s.onState?.("constraints-fixed", { decisions });
  return dups.length;
}

function describeDecision(d: RowDecision | undefined, c: RowConflict): string {
  if (d === undefined) return "none";
  if (d.take === "values") return `value ${Object.entries(d.values).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}`;
  return `${d.take} (${c.table} ${JSON.stringify(c.key)})`;
}

async function resolveConflicts(s: Session, round: number): Promise<number> {
  const preview = await s.ws.previewMerge({ includeRows: true, rowLimit: 1000 });
  const conflicts = readConflicts(preview, "merge", await primaryKeysOf(s.ws, preview));
  const byPolicy = conflicts.filter((c) => isPolicyTable(c.instanceId, c.table));
  const questions = conflicts.filter((c) => !isPolicyTable(c.instanceId, c.table));
  printRowConflicts(s.out, questions, byPolicy);
  json(s.out, "row-conflicts", { questions, byPolicy });
  const decisions: RowDecision[] = questions.length === 0 ? [] : await answer(s, "row-conflicts", questions, () => s.resolver.rowConflicts(questions));
  questions.forEach((c, i) => s.out(`DECISION ${i + 1}: ${describeDecision(decisions[i], c)} (${s.resolver.name})`));
  json(s.out, "row-decisions", decisions);
  s.audit.push({ kind: "row-conflicts", round, data: { questions, byPolicy, decisions } });
  s.decisionsLog.push({ kind: "row-conflicts", questions, byPolicy, decisions });
  if (decisions.some((d) => d.take === "abort")) throw new AbortedError("aborted at a conflict question");

  // step 3: take the source in; the plan carries the policy, everything else is answered in the objects
  await s.ws.syncFromSource({
    resolutions: Object.fromEntries(preview.instances.map((r) => [
      r.instanceId,
      { default: "source" as const, ...(POLICY_PLAN_TABLES[r.instanceId] === undefined ? {} : { tables: POLICY_PLAN_TABLES[r.instanceId] }) }
    ]))
  });
  await s.checkpoint?.("after-sync");
  // step 4: fresh objects, fresh snapshots (the old ones describe the state before the sync)
  const g = await loadGraphs(s.ws);
  questions.forEach((c, i) => applyRowDecision(g, c, decisions[i] ?? { take: "theirs" }));   // step 5
  await writeChecked(s, changesOf(g).all, "the resolution");                                   // step 6
  await s.ws.saveWork(`resolve ${questions.length} conflict(s) (${decisions.map((d) => d.take).join(", ")}) and ${byPolicy.length} by policy`);
  await s.onState?.("conflicts-resolved", { decisions });
  return questions.length + byPolicy.length;
}

async function fixRules(s: Session, round: number, error: WorkspaceOperationError): Promise<number> {
  s.out("RULE PROBLEMS reported by mergeBack({ validate }) (nothing was committed anywhere):");
  for (const p of error.problems) s.out(`  ${p}`);
  await s.ws.syncFromSource();   // clean: the sandbox now holds the merged state
  const g = await loadGraphs(s.ws);
  const problems = checkRules(await loadRuleTables((db, sql) => s.ws.queryInstance(db, sql)));
  const active: ActiveItem[] = [...g.items.values()]
    .filter((i) => i.active && i.id !== undefined)
    .map((i) => ({ id: i.id as number, sku: i.sku, name: i.name, unitCostCents: i.unitCost.cents }));
  json(s.out, "rule-problems", problems);
  const decisions: RuleDecision[] = await answer(s, "rule-problems", problems, () => s.resolver.ruleProblems(problems, active));
  problems.forEach((p, i) => s.out(`DECISION ${i + 1}: ${JSON.stringify(decisions[i])} for "${p.text}" (${s.resolver.name})`));
  json(s.out, "rule-decisions", decisions);
  s.audit.push({ kind: "rule-problems", round, data: { problems, decisions } });
  s.decisionsLog.push({ kind: "rule-problems", problems, decisions });
  if (decisions.some((d) => d.take === "abort")) throw new AbortedError("aborted at a rule question");
  problems.forEach((p, i) => applyRuleDecision(g, p, decisions[i] ?? { take: "remove-line" }, active));
  await writeChecked(s, changesOf(g).all, "the rule fix");
  await s.ws.saveWork(`fix ${problems.length} broken rule(s): ${decisions.map((d) => d.take).join(", ")}`);
  await s.onState?.("rules-fixed", { decisions });
  return problems.length;
}

/** A resumed job found unsaved writes: a crash inside the conflict step, after the sync. Re-apply the stored decisions (absolute values, harmless twice). */
export async function recoverUnsaved(s: Session): Promise<void> {
  const stored = s.lastStored?.("row-conflicts");
  const status = await s.ws.status();
  if (stored === undefined || status.some((x) => x.behindSource > 0)) {
    throw new Error("the sandbox has unsaved work that the job record cannot explain; run with --abandon-job");
  }
  s.out("RESUME: a crash inside the conflict step (after the sync, before its save); re-applying the stored decisions to fresh objects");
  const g = await loadGraphs(s.ws);
  const questions = stored.questions as RowConflict[];
  const decisions = stored.decisions as RowDecision[];
  questions.forEach((c, i) => applyRowDecision(g, c, decisions[i] ?? { take: "theirs" }));
  await writeChecked(s, changesOf(g).all, "the recovered resolution");
  await s.ws.saveWork(`resume: finish the resolution of ${questions.length} conflict(s) from the job record`);
  await s.onState?.("conflicts-resolved", { decisions });
}

// ---------------------------------------------------------------- the loop

export interface LoopResult { attempts: number; refusals: string[] }

/** GUIDE 7.9 with a limit of attempts. The final mergeBack has no resolution plan and no force. */
export async function mergeLoop(s: Session): Promise<LoopResult> {
  const refusals: string[] = [];
  let round = 0;
  let burst2Done = false;
  for (let attempt = 1; attempt <= s.attempts; attempt++) {
    const before = await headsOf(s.files);
    s.out(`MERGE attempt ${attempt} of ${s.attempts}`);
    try {
      await retrying(() => s.ws.mergeBack({ validate: validateMerged }));
      s.out(`MERGE attempt ${attempt}: merged into main, all databases`);
      await s.onState?.("merged");
      return { attempts: attempt, refusals };
    } catch (error) {
      const kind = refusalOf(error);
      refusals.push(kind);
      const after = await headsOf(s.files);
      s.heads.push(after);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("a refused mergeBack changed a main branch");
      s.out(`MERGE attempt ${attempt} refused: ${kind}${error instanceof LibraryError ? ` (${error.code})` : ""}; no main branch moved`);
      round++;
      if (kind === "partial") {
        s.out("PARTIAL merge: some databases merged, others did not. The sandboxes are kept; run the program again to finish with mergeBack(). Never discard now.");
        throw error;                                  // never discard after a partial merge
      }
      if (kind === "source-dirty") {
        s.out(`SOURCE_DIRTY: ${error instanceof Error ? error.message : ""}`);
        s.out("  someone left uncommitted edits on a source branch; the merge would include their unfinished work. Waiting for them to commit.");
        if (s.onSourceDirty === undefined) throw error;
        await s.onSourceDirty();
      } else if (kind === "unsaved") {
        await recoverUnsaved(s);
      } else if (kind === "constraints") {
        const report = (error as WorkspaceOperationError).reports.find((r) => r.constraintViolations.length > 0);
        await fixConstraints(s, round, report?.sourceBranch ?? "main");
      } else if (kind === "conflicts") {
        await resolveConflicts(s, round);
        if (!burst2Done && s.afterConflictsResolved !== undefined) {
          burst2Done = true;
          await s.afterConflictsResolved();
        }
      } else if (kind === "rules") {
        await fixRules(s, round, error as WorkspaceOperationError);
      } else {
        throw error;
      }
    }
  }
  throw new Error(`gave up after ${s.attempts} merge attempts (refusals: ${refusals.join(", ")}); the real data was not changed by the app`);
}

export function summarizeChanges(cs: ChangeSet): string {
  if (isEmpty(cs)) return "no changes";
  const c = countChanges(cs);
  return `${c.inserts} inserts, ${c.updates} updates, ${c.deletes} deletes`;
}

export type { Graphs };
