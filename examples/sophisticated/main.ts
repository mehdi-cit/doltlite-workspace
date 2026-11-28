// Entry point:
//   node examples/sophisticated/main.ts [--data <folder>] [--decisions scripted|theirs|abort|agent] [--interactive]
//                                       [--crash-after <state>] [--abandon-job]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DoltLiteInstance, LibraryError, Workspace, WorkspaceOperationError, compactDatabase, deleteSandboxes, doltliteAdapter, toJsonValue, type AgentWorkspace
} from "doltlite-workspace";
import { countChanges, isEmpty, serializeChangeSet, tableOf } from "doltlite-workspace/mapper";
import { agentResolver } from "./agent-resolver.ts";
import { colleagueDeactivatesItem17, startHints, type HintWatcher } from "./colleague.ts";
import type { Out } from "./conflicts.ts";
import { COMMITTER, DB_IDS, ensureDatabases, filesIn, housekeeping, type Files } from "./databases.ts";
import { changesOf, describeWriteOrder, loadGraphs } from "./graphs.ts";
import { auditPath, newJob, readJob, writeJob, type Job } from "./job.ts";
import { migrate, type MigrationHooks } from "./migrate.ts";
import { Peer } from "./peer.ts";
import { interactiveResolver, rejectingResolver, scriptedResolver, theirsResolver, type Resolver } from "./resolver.ts";
import { reviewBeforeMerge } from "./review.ts";
import { checkRules, loadRuleTables } from "./rules.ts";
import { AbortedError, headsOf, mergeLoop, recoverUnsaved, summarizeChanges, writeChecked, type Session } from "./save.ts";
import { PRICE_FEED_JSON, SECOND_FEED_JSON, WAREHOUSE_LIST, editProcurement, editStock, parsePriceFeed } from "./scenario.ts";
import { ensureStaging, proposePrices } from "./staging.ts";
import { hashOfTable, verifyFinal, type Verification } from "./verify.ts";

export type DecisionMode = "scripted" | "theirs" | "abort" | "agent";
export const CRASH_POINTS = ["saved", "constraints-fixed", "conflicts-resolved", "rules-fixed", "merged", "after-sync"] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

export interface RunOptions {
  dataDir: string;
  decisions?: DecisionMode;
  interactive?: boolean;
  out?: Out;
  /** replaces the resolver chosen by `decisions` (tests) */
  resolver?: Resolver;
  attempts?: number;
  /** exit with code 3 right after the job reached this state (a simulated kill: no destroy, no cleanup) */
  crashAfter?: CrashPoint;
  /** delete the job's sandbox, compact, mark the job abandoned and stop */
  abandonJob?: boolean;
  /** how the final data is checked: the scripted or theirs end state, or only the invariants (default: from `decisions`, or custom when a resolver is given) */
  expectMode?: "scripted" | "theirs" | "custom";
  migrationHooks?: MigrationHooks;
  /** gives tests the hint watcher of the session */
  hintsObserver?: (hints: HintWatcher) => void;
}

export interface RunResult {
  outcome: "merged" | "rejected" | "aborted" | "read-only" | "abandoned";
  lines: string[];
  attempts: number;
  refusals: string[];
  heads: { before: Record<string, string>; after: Record<string, string> };
  verification?: Verification;
  error?: unknown;
  /** the main heads after every refused merge attempt (they must all equal what the peer left) */
  refusalHeads: Record<string, string>[];
  /** the decisions and questions of the run, as JSON-friendly records (the audit trail) */
  decisionsLog: unknown[];
  hintLines: string[];
  resumed: boolean;
}

export function resolverFor(mode: DecisionMode, agent: AgentWorkspace | undefined, out: Out): Resolver {
  if (mode === "theirs") return theirsResolver();
  if (mode === "abort") return rejectingResolver();
  if (mode === "scripted") return scriptedResolver();
  if (agent === undefined) throw new Error("the agent resolver needs an agent view");
  return agentResolver(agent, out);
}

async function scenarioApplied(files: Files): Promise<boolean> {
  // the marker of plan section 10, test 6: an item with sku-000900 in inventory.db (read fully)
  const db = new DoltLiteInstance(files.inventory, doltliteAdapter, { branch: "main" });
  try {
    return ((await db.query("SELECT count(*) AS c FROM items WHERE sku = 'sku-000900'")) as { c: number }[])[0]?.c === 1;
  } finally {
    await db.close();
  }
}

export async function run(options: RunOptions): Promise<RunResult> {
  const lines: string[] = [];
  const out: Out = (line) => { lines.push(line); (options.out ?? console.log)(line); };
  const files = filesIn(options.dataDir);
  const result: RunResult = {
    outcome: "merged", lines, attempts: 0, refusals: [], heads: { before: {}, after: {} }, refusalHeads: [], decisionsLog: [], hintLines: [], resumed: false
  };
  // startup order: create if missing, housekeeping (it compacts: nothing else may have the files open), migration, staging, then the session
  const job = readJob(options.dataDir, files);
  const resuming = job !== undefined && job.state !== "done" && job.state !== "abandoned";
  result.resumed = resuming;
  const created = await ensureDatabases(files);
  for (const id of DB_IDS) out(`DATABASE ${id}: ${created[id]}`);
  const live = new Set(resuming ? [job.sandboxBranchName] : []);   // GUIDE 7.8: our own records say which sandbox is alive
  const hk = await housekeeping(files, live);
  out(`HOUSEKEEPING: ${hk.leftovers} leftover sandbox(es), ${hk.deleted} deleted, ${hk.skipped} skipped; files compacted${resuming ? "; the job's sandbox is kept (live)" : ""}`);
  await migrate(files, out, options.migrationHooks);
  await ensureStaging(files, out);

  if (options.abandonJob === true) return abandon(files, options.dataDir, job, out, result);
  if (!resuming && (await scenarioApplied(files))) return readOnlyRun(files, out, result);

  const jobRecord = resuming ? job : newJob(files);
  return mainRun(files, options, out, jobRecord, resuming, result);
}

async function abandon(files: Files, dir: string, job: Job | undefined, out: Out, result: RunResult): Promise<RunResult> {
  result.heads.before = await headsOf(files);
  if (job === undefined || job.state === "done" || job.state === "abandoned") {
    out("ABANDON: there is no job to abandon");
  } else {
    for (const id of DB_IDS) {
      const report = await deleteSandboxes(files[id], [job.sandboxBranchName], { force: true });
      out(`ABANDON ${id}: ${report.map((r) => `${r.name} ${r.status}`).join(", ")}`);
    }
    for (const id of DB_IDS) await compactDatabase(files[id]);
    writeJob(dir, { ...job, state: "abandoned" });
    out("ABANDON: the job is marked abandoned; nothing of it reached main");
  }
  result.outcome = "abandoned";
  result.heads.after = await headsOf(files);
  return result;
}

async function openWorkspace(files: Files, job: Job, resume: boolean): Promise<Workspace> {
  const ws = new Workspace({ defaultSourceBranch: job.sourceBranch, sandboxBranchName: job.sandboxBranchName, committer: COMMITTER });
  try {
    for (const id of DB_IDS) {
      if (!resume) {
        await ws.attachInstance(id, files[id]);
        continue;
      }
      try {
        await ws.attachInstance(id, files[id]);                         // a fresh sandbox...
      } catch (error) {
        if (!(error instanceof LibraryError) || error.code !== "SANDBOX_EXISTS") throw error;
        await ws.attachInstance(id, files[id], { resume: true });       // ...or the one a killed run left behind
      }
    }
    return ws;
  } catch (error) {
    await ws.destroy({ discard: true }).catch(() => undefined);
    throw error;
  }
}

async function mainRun(files: Files, options: RunOptions, out: Out, job: Job, resumingAtStart: boolean, result: RunResult): Promise<RunResult> {
  const dir = options.dataDir;
  const peer = new Peer(files, out);
  const mode = options.decisions ?? "scripted";
  let resuming = resumingAtStart;
  let ws: Workspace | undefined;
  let hints: HintWatcher | undefined;
  let session: Session | undefined;
  let resolver: Resolver | undefined;
  const save = (): void => writeJob(dir, job);
  const crash = (point: string): void => {
    if (options.crashAfter === point) {
      out(`CRASH (simulated kill) after ${point}: no destroy, no cleanup`);
      process.exit(3);
    }
  };
  try {
    if (!resuming) {
      job.auditLogHash = await hashOfTable(files.partners, "audit_log");   // the baseline of the integrity check, before anything is written
      save();                                                              // the job record exists BEFORE the first attach (GUIDE 7.4)
    }
    if (resuming && job.state === "started") {
      // the work of "started" is not safe to run twice: throw the resumed sandbox away and start fresh
      out("RESUME: the job never saved its first step; discarding the sandbox and starting it again");
      const stale = await openWorkspace(files, job, true);
      await stale.destroy({ discard: true });
      resuming = false;
    }
    ws = await openWorkspace(files, job, resuming);
    const current = ws;
    const agent = current.agentView();
    resolver = options.resolver ?? (options.interactive === true ? interactiveResolver(out) : resolverFor(mode, agent, out));
    hints = startHints(current, out);
    const watcher = hints;
    options.hintsObserver?.(watcher);
    const description = await current.describe();
    out(`WORKSPACE sandbox ${description.sandboxBranch}${resuming ? " (resumed)" : ""}; instances: ${(await current.listInstances()).map((i) => `${i.id} (${i.sourceBranch})`).join(", ")}`);

    const colleagueSession = async (): Promise<void> => {
      await colleagueDeactivatesItem17(files, out, { betweenSaveAndMerge: async () => { await watcher.now("while the colleague's sandbox exists"); } });
      job.peer.burst2 = "done";
      save();
      await watcher.now("after the colleague merged");
    };
    const answered = new Map<string, unknown>();
    for (const q of job.questions) answered.set(`${q.kind}|${JSON.stringify(toJsonValue(q.questions))}`, q.decisions);
    const live: Session = {
      ws: current, agent, files, out, resolver, audit: [], attempts: options.attempts ?? 6, heads: [], decisionsLog: [],
      onSourceDirty: async () => {
        if (await peer.finish()) { job.peer.burst1 = "done"; save(); }
      },
      afterConflictsResolved: async () => { if (job.peer.burst2 !== "done") await colleagueSession(); },
      storedAnswer: (kind, questions) => answered.get(`${kind}|${JSON.stringify(toJsonValue(questions))}`),
      lastStored: (kind) => [...job.questions].reverse().find((q) => q.kind === kind),
      onDecision: async (kind, questions, decisions) => {
        job.questions.push({ kind, questions: toJsonValue(questions), decisions: toJsonValue(decisions) });
        job.decisions.push(toJsonValue({ kind, decisions }));
        save();
      },
      checkpoint: async (name) => { crash(name); },
      onState: async (state, data) => {
        job.state = state;                                    // written only AFTER the saveWork that completes the step
        if (data !== undefined) job.decisions.push(toJsonValue({ state, ...data }));
        save();
        crash(state);
      }
    };
    session = live;

    if (!resuming) {
      // read both graphs; an unedited graph gives an empty change set (work-order step 2)
      const g = await loadGraphs(current);
      out(`READ ${g.a.roots.supplier.length} active suppliers with ${g.orders.size} orders (graph A); ${g.items.size} items, ${g.tags.size} tags, ${g.warehouses.size} warehouses (graph B)`);
      if (!isEmpty(changesOf(g).all)) throw new Error("an unedited graph must give an empty change set");

      // the app's own edits (phase 1), early validation, write, save
      const gadget = editStock(g);
      editProcurement(g, gadget);
      const parts = changesOf(g, { feed: parsePriceFeed(PRICE_FEED_JSON), secondFeed: parsePriceFeed(SECOND_FEED_JSON), warehouses: WAREHOUSE_LIST });
      for (const r of parts.refused) out(`REFUSED ${r.what}: it contradicts the other changes on ${JSON.stringify(r.table)} ${JSON.stringify(r.key)}; nothing of it is written`);
      const counts = countChanges(parts.all);
      out(`CHANGES graph B: ${summarizeChanges(parts.b)}; import: ${summarizeChanges(parts.imported)}; graph A: ${summarizeChanges(parts.a)}; warehouse list: ${summarizeChanges(parts.list)}`);
      out(`CHANGES merged: ${counts.inserts} inserts, ${counts.updates} updates, ${counts.deletes} deletes; items table: ${summarizeTable(parts.all, "inventory", "items")}`);
      out(`WRITE ORDER: ${describeWriteOrder().length} table dependencies (mappings and cross-database)`);
      job.changeSet = serializeChangeSet(parts.all);
      await writeChecked(live, parts.all, "the app's plan");
      await current.saveWork("phase 1: new supplier and order, price changes, price feed, warehouse list, stock and tags");
      await live.onState?.("saved");
    } else {
      out(`RESUME from state ${job.state}: burst 1 ${job.peer.burst1}, burst 2 ${job.peer.burst2}`);
    }

    // the colleague works while we do
    if (job.peer.burst1 === "pending") {
      await peer.burst1();
      job.peer.burst1 = "uncommitted";
      save();
    }
    result.heads.before = await headsOf(files);
    if (!resuming) {
      const approved = await reviewBeforeMerge(live, undefined, watcher);
      if (!approved) {
        out("REVIEW rejected: discarding the sandboxes; nothing changed on main");
        watcher.stop();
        await current.destroy({ discard: true });
        result.outcome = "rejected";
        result.hintLines = watcher.lines;
        result.heads.after = await headsOf(files);
        return result;
      }
    } else if (["saved", "constraints-fixed"].includes(job.state) && job.questions.some((q) => q.kind === "row-conflicts") && (await current.status()).every((x) => x.behindSource === 0)) {
      // decisions are stored but their step never reached its state, and the sync happened: finish the step from the stored decisions
      await recoverUnsaved(live);
      if (job.peer.burst2 === "pending") await colleagueSession();
    } else if (["conflicts-resolved", "rules-fixed"].includes(job.state) && job.peer.burst2 === "pending") {
      out("RESUME: the colleague's second burst had not happened yet; it happens now");
      await colleagueSession();
    }

    // resolve and merge
    const loop = await mergeLoop(live);
    result.attempts = loop.attempts;
    result.refusals = loop.refusals;
    result.refusalHeads = live.heads;
    result.decisionsLog = live.decisionsLog;
    watcher.stop();
    result.hintLines = watcher.lines;
    await current.destroy();
    job.state = "done";
    save();
    writeAudit(dir, job, live, out);
    result.heads.after = await headsOf(files);
    if (!(await stagingProposed(files))) await proposePrices(files, out);

    out("VERIFY independent reader on main:");
    result.verification = await verifyFinal(files, out, {
      mode: options.expectMode ?? (options.resolver === undefined ? (mode === "agent" ? "scripted" : mode) : "custom"),
      ...(job.auditLogHash === undefined ? {} : { auditLogHash: job.auditLogHash }),
      allowedBranches: { inventory: ["staging"] }
    });
    return result;
  } catch (error) {
    result.error = error;
    result.refusalHeads = session?.heads ?? [];
    result.decisionsLog = session?.decisionsLog ?? [];
    hints?.stop();
    result.hintLines = hints?.lines ?? [];
    if (error instanceof WorkspaceOperationError && error.partial) throw error;   // keep the sandboxes: finish with mergeBack
    await ws?.destroy({ discard: true }).catch(() => undefined);
    result.heads.after = await headsOf(files);
    if (error instanceof AbortedError) {
      out(`ABORTED: ${error.message}; sandboxes discarded, main heads unchanged by the app`);
      result.outcome = "aborted";
      return result;
    }
    throw error;
  } finally {
    resolver?.close?.();
  }
}

async function stagingProposed(files: Files): Promise<boolean> {
  const db = new DoltLiteInstance(files.inventory, doltliteAdapter, { branch: "staging" });
  try {
    return ((await db.query("SELECT unit_cost_cents AS c FROM items WHERE id = 21")) as { c: number }[])[0]?.c !== 2100;
  } finally {
    await db.close();
  }
}

function summarizeTable(cs: Parameters<typeof tableOf>[0], db: string, table: string): string {
  const t = tableOf(cs, db, table);
  return t === undefined ? "unchanged" : `${t.inserts.length} inserts, ${t.updates.length} updates, ${t.deletes.length} deletes`;
}

/** Persisted change set and decisions: <data>/audit/<job id>.json (the app creates the folder; the library never does). */
function writeAudit(dir: string, job: Job, session: Session, out: Out): void {
  const file = auditPath(dir, job.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { jobId: job.id, changeSet: job.changeSet, decisions: toJsonValue(job.decisions), log: toJsonValue(session.decisionsLog) };
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  out(`AUDIT written: audit/${job.id}.json (change set and ${job.decisions.length} decision record(s))`);
}

/** The second run: everything exists and the scenario was applied: read, compose, check the rules, print a summary. */
async function readOnlyRun(files: Files, out: Out, result: RunResult): Promise<RunResult> {
  const before = await headsOf(files);
  const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
  try {
    for (const id of DB_IDS) await ws.attachInstance(id, files[id]);
    const g = await loadGraphs(ws);
    const problems = checkRules(await loadRuleTables((db, sql) => ws.queryInstance(db, sql)));
    await ws.detachInstance("partners");   // nothing to merge there, and the app is finished with it
    const one = (await ws.getInstance("inventory").query("SELECT count(*) AS c FROM items")) as { c: number }[];   // one read through the instance itself
    out(`ALREADY APPLIED: ${g.a.roots.supplier.length} active suppliers, ${g.orders.size} orders, ${g.items.size} items (${String(one[0]?.c)} rows read directly); rule problems: ${problems.length}`);
  } finally {
    await ws.destroy({ discard: true });
  }
  result.outcome = "read-only";
  result.heads = { before, after: await headsOf(files) };
  return result;
}

// ---------------------------------------------------------------- command line

const USAGE = "usage: node examples/sophisticated/main.ts [--data <folder>] [--decisions scripted|theirs|abort|agent] [--interactive] [--crash-after <state>] [--abandon-job]";

export interface Args { dataDir?: string; decisions: DecisionMode; interactive: boolean; crashAfter?: CrashPoint; abandonJob: boolean }

export function parseArgs(argv: readonly string[]): Args | undefined {
  let dataDir: string | undefined;
  let decisions: DecisionMode = "scripted";
  let interactive = false;
  let crashAfter: CrashPoint | undefined;
  let abandonJob = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--") || v.length > 400) return undefined;
      dataDir = v;
    } else if (arg === "--decisions") {
      const v = argv[++i];
      if (v !== "scripted" && v !== "theirs" && v !== "abort" && v !== "agent") return undefined;
      decisions = v;
    } else if (arg === "--crash-after") {
      const v = argv[++i];
      if (!(CRASH_POINTS as readonly (string | undefined)[]).includes(v)) return undefined;
      crashAfter = v as CrashPoint;
    } else if (arg === "--interactive") {
      interactive = true;
    } else if (arg === "--abandon-job") {
      abandonJob = true;
    } else {
      return undefined;
    }
  }
  return { ...(dataDir === undefined ? {} : { dataDir }), decisions, interactive, ...(crashAfter === undefined ? {} : { crashAfter }), abandonJob };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (args === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  const dataDir = args.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dlw-soph-run-"));
  if (args.dataDir !== undefined) fs.mkdirSync(dataDir, { recursive: true });
  console.log(`DATA folder: ${dataDir}`);
  try {
    const result = await run({
      dataDir, decisions: args.decisions, interactive: args.interactive, abandonJob: args.abandonJob,
      ...(args.crashAfter === undefined ? {} : { crashAfter: args.crashAfter })
    });
    const failed = result.verification !== undefined && !result.verification.ok;
    process.exit(result.outcome === "aborted" || failed ? 1 : 0);
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : "unexpected failure");
    process.exit(1);
  }
}
