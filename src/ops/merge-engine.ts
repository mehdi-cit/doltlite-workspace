// The shared prepare / decide / commit engine of mergeBack, previewMerge, syncFromSource and previewSync
// (spec 6.3, 6.4; D3, D14, D18, D20, D24, D27, D29). The two directions differ only where spec 6.4 says so.
import { LibraryError, WorkspaceOperationError, annotateError, failedOutcome, isRetryable } from "../errors.js";
import { breathe } from "../internal/breathe.js";
import { Conn } from "../internal/connection.js";
import { lockFiles, notify, runWhileHolding } from "../internal/registry.js";
import { isCommitHash } from "../internal/sql.js";
import type { FailureHook } from "../internal/test-hooks.js";
import type { DoltLiteInstance } from "../instance.js";
import { normalizeRow } from "../internal/json.js";
import { isOnlyTrivia, skipTrivia } from "../internal/sql.js";
import type { ConflictReport, InstanceOutcome, MergePreview, MergeValidationView, MergeValidator, ResolutionPlan } from "../types.js";
import { isClean, readConflictReport } from "./report.js";
import type { ConflictDecision, RowConflict } from "./conflict-records.js";
import { applyDecisions, applyResolutions, conflictsMatch, readTriggers, validatePlan, type Direction } from "./resolve.js";
import { checkParameterCount, checkParams } from "./query.js";

export interface EngineOptions {
  operation: "mergeBack" | "previewMerge" | "syncFromSource" | "previewSync" | "resolveConflicts";
  direction: Direction;
  preview: boolean;
  force: boolean;
  resolutions: ResolutionPlan | undefined;
  includeRows: boolean;
  rowLimit: number;
  hook?: FailureHook | undefined;
  validate?: MergeValidator | undefined;
  validateTimeoutMs?: number | undefined;
  /** The conflicts the caller decided on: when what conflicts now is anything else, the call is refused and nothing changes. */
  known?: readonly RowConflict[] | undefined;
  /** One decision per known conflict, by conflictId (resolveConflicts). */
  decisions?: ReadonlyMap<string, ConflictDecision> | undefined;
  /** The commit message where decisions were applied. */
  message?: string | undefined;
}

export interface EngineResult {
  outcomes: InstanceOutcome[];
  preview?: MergePreview;
}

/** Per-instance state while the engine runs. */
interface Slot {
  inst: DoltLiteInstance;
  sandbox: string;
  source: string;
  /** The branch merged in: the sandbox for mergeBack, the source for syncFromSource. */
  other: string;
  /** The branch merged into. */
  into: string;
  target?: Conn;
  /** Closes the target (merge connection) or releases the held sandbox queue. */
  dispose: () => Promise<void>;
  sourceDirty: boolean;
  state: "pending" | "skipped" | "prepared" | "done" | "failed";
  report?: ConflictReport;
}

/** Hold the queue of a shared connection for the whole transaction, so other callers wait behind it (D8). */
async function holdQueue(conn: Conn): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await new Promise<void>((started) => { void conn.enqueue(async () => { started(); await held; }); });
  return release;
}

function names(slots: Slot[]): string {
  return slots.map((s) => s.inst.id).join(", ");
}

function skippedOutcome(slot: Slot, detail: string): InstanceOutcome {
  return { instanceId: slot.inst.id, status: "skipped", detail };
}

/**
 * Run the merge machinery over `instances`. Locks every file first (sorted), then pre-checks, prepares each instance in an
 * open `BEGIN IMMEDIATE` transaction, and only if every instance is clean commits them one by one. A preview always rolls back.
 */
export async function runMerge(instances: DoltLiteInstance[], opts: EngineOptions): Promise<EngineResult> {
  validatePlan(opts.resolutions, instances.map((i) => i.id));
  if (instances.length === 0) return opts.preview ? { outcomes: [], preview: { clean: true, instances: [] } } : { outcomes: [] };
  const back = opts.direction === "back";
  const slots: Slot[] = instances.map((inst) => {
    const o = inst.state.owner;
    if (o === undefined) throw new LibraryError("INVALID_ARGUMENT", `The instance "${inst.id}" is not owned by a workspace.`, inst.id);
    return {
      inst, sandbox: o.sandboxBranch, source: o.sourceBranch,
      other: back ? o.sandboxBranch : o.sourceBranch, into: back ? o.sourceBranch : o.sandboxBranch,
      dispose: async () => undefined, sourceDirty: false, state: "pending"
    };
  });

  const release = await lockFiles(instances.map((i) => i.filePath)); // step 0: every later step runs under the locks (D27)
  try {
    await preChecks(slots, back);
    return await prepareDecideCommit(slots, opts);
  } finally {
    for (const s of slots) {
      try { s.target?.rollback(); } catch { /* the connection may already be closed */ }
      try { await s.dispose(); } catch { /* cleanup must not hide the result */ }
    }
    release();
  }
}

/** Pre-checks, after the locks are held: UNSAVED_WORK (both directions) and SOURCE_DIRTY (mergeBack only, D20). */
async function preChecks(slots: Slot[], back: boolean): Promise<void> {
  const unsaved: Slot[] = [];
  const dirty: Slot[] = [];
  for (const s of slots) {
    const conn = s.inst.connection();
    const { uncommitted, sourceDirty } = await conn.enqueue(async () => ({
      uncommitted: Number(await conn.scalar("SELECT count(*) FROM dolt_status")),
      sourceDirty: Number(await conn.scalar("SELECT dirty FROM dolt_branches WHERE name = ?", [s.source])) === 1
    })).catch((e: unknown) => { throw e instanceof LibraryError ? e : annotateError(e, s.inst.id); });
    s.sourceDirty = sourceDirty;
    if (uncommitted > 0) unsaved.push(s);
    if (back && sourceDirty) dirty.push(s);
  }
  if (unsaved.length > 0) {
    throw new LibraryError("UNSAVED_WORK", `Instance(s) with uncommitted sandbox changes: ${names(unsaved)}. Run saveWork first.`, unsaved.length === 1 ? unsaved[0]?.inst.id : undefined);
  }
  if (dirty.length > 0) {
    throw new LibraryError(
      "SOURCE_DIRTY",
      `The source branch has uncommitted changes in: ${dirty.map((s) => `${s.inst.id} (${s.source})`).join(", ")}. Whoever owns those edits must commit or discard them first.`,
      dirty.length === 1 ? dirty[0]?.inst.id : undefined
    );
  }
}

async function openTarget(slot: Slot, back: boolean): Promise<Conn> {
  await breathe(); // opening a connection is synchronous work too
  const inst = slot.inst;
  if (!back) {
    const conn = inst.connection();
    const release = await holdQueue(conn);
    slot.dispose = async () => release();
    return conn;
  }
  const conn = Conn.open({
    adapter: inst.state.adapter, filePath: inst.filePath, branch: slot.source, busyTimeoutMs: inst.state.busyTimeoutMs,
    committer: inst.state.committer, guarded: false, ...(inst.state.clock ? { clock: inst.state.clock } : {})
  });
  slot.dispose = async () => conn.close();
  return conn;
}

async function prepareDecideCommit(slots: Slot[], opts: EngineOptions): Promise<EngineResult> {
  const back = opts.direction === "back";
  const hook = opts.hook;

  // ---- prepare phase ------------------------------------------------------------------------------------------
  // in path order, whatever the attach order: two processes with the same files must never wait for each other's write locks
  for (const slot of [...slots].sort((a, b) => (a.inst.filePath < b.inst.filePath ? -1 : 1))) {
    const known = opts.known?.filter((c) => c.instanceId === slot.inst.id);
    try {
      const conn = await openTarget(slot, back);
      slot.target = conn;
      await conn.beginImmediate(); // takes the write lock now, with the busy retries of spec 3.4
      if (back) {
        // repeated inside the transaction: reliable here, no peer can make the source dirty while we hold the lock (D20)
        const dirty = Number(await conn.scalar("SELECT dirty FROM dolt_branches WHERE name = ?", [slot.source])) === 1;
        if (dirty) throw new LibraryError("SOURCE_DIRTY", `The source branch ${slot.source} of "${slot.inst.id}" got uncommitted changes.`, slot.inst.id);
      }
      const ahead = Number(await conn.scalar("SELECT count(*) FROM dolt_log(?)", [back ? `${slot.source}..${slot.sandbox}` : `${slot.sandbox}..${slot.source}`]));
      if (ahead === 0) {
        conn.rollback();
        slot.report = emptyReport(slot);
        if (known !== undefined && known.length > 0) throw changedError(slots, slot, opts.operation);
        slot.state = "skipped"; // idempotent: already contained
        continue;
      }
      const headBefore = await conn.scalar("SELECT dolt_hashof('HEAD')");
      const triggersBefore = await readTriggers(conn); // what the branch merged into already had (ISSUE G-3)
      let mergeError: unknown;
      try {
        await conn.scalar("SELECT dolt_merge('--no-ff', '--no-commit', ?)", [slot.other]);
      } catch (e) {
        mergeError = e; // a conflict raises and leaves the transaction open (D27)
      }
      // DoltLite refuses "column dropped on one side, its value changed on the other" by raising instead of recording a schema
      // conflict. It is a schema conflict all the same: report it like one, so previews return it and refusalOf sees "schema" (ISSUE M-3)
      const droppedColumn = mergeError instanceof Error ? /cannot merge: column '[^']*' of table '([^']+)'/.exec(mergeError.message) : null;
      if (droppedColumn !== null) {
        conn.rollback();
        slot.report = { ...emptyReport(slot), schemaConflicts: [{ table: droppedColumn[1] as string, description: (mergeError as Error).message }] };
        slot.state = "prepared";
        hook?.(`afterPrepare:${slot.inst.id}`);
        continue;
      }
      // a primary key that differs is one too: a preview returns it, a merge fails with the driver's reason and the report
      const changedKey = mergeError instanceof Error ? /cannot merge because table '(.+)' has different primary keys/.exec(mergeError.message) : null;
      if (changedKey !== null) {
        conn.rollback();
        slot.report = { ...emptyReport(slot), schemaConflicts: [{ table: changedKey[1] as string, description: (mergeError as Error).message }] };
        slot.state = opts.preview ? "prepared" : "failed";
        if (!opts.preview) throw failureError(slots, slot, mergeError, opts.operation, [slot.report]);
        hook?.(`afterPrepare:${slot.inst.id}`);
        continue;
      }
      if (mergeError !== undefined && !conn.isTransaction) throw mergeError; // transaction gone: a real failure
      const headAfter = mergeError === undefined && conn.isTransaction ? await conn.scalar("SELECT dolt_hashof('HEAD')") : headBefore;
      if (headAfter !== headBefore) return await fastForwardedAbort(slots, slot, opts.operation);
      if (!back) await assertNoNonlocalRules(conn, slot);
      const base = { instanceId: slot.inst.id, sourceBranch: slot.source, sandboxBranch: slot.sandbox, sourceDirty: slot.sourceDirty };
      // an error that explains itself by conflicts, schema conflicts or violations is expected; any other error is a real failure
      const found = await readConflictReport(conn, base);
      if (mergeError !== undefined && isClean(found)) throw mergeError;
      // decisions hold only for the versions they were made on; a schema conflict or a violation blocks the merge below in any case
      if (known !== undefined && found.schemaConflicts.length === 0 && found.constraintViolations.length === 0) {
        if (!(await conflictsMatch(conn, slot.inst.id, opts.direction, known))) {
          slot.report = found;
          throw changedError(slots, slot, opts.operation);
        }
        if (opts.decisions !== undefined && known.length > 0) await applyDecisions(conn, slot.inst.id, opts.direction, opts.decisions);
      }
      await applyResolutions(conn, slot.inst.id, opts.direction, opts.force, opts.resolutions?.[slot.inst.id], triggersBefore);
      const report = await readConflictReport(conn, base, opts.includeRows ? opts.rowLimit : undefined);
      slot.report = report;
      slot.state = "prepared";
    } catch (e) {
      if (e instanceof LibraryError || e instanceof WorkspaceOperationError) throw e; // refusals and already-built reports; the caller's finally rolls everything back
      slot.state = "failed";
      throw failureError(slots, slot, e, opts.operation);
    }
    hook?.(`afterPrepare:${slot.inst.id}`);
  }

  // ---- decision point -----------------------------------------------------------------------------------------
  const reports = slots.map((s) => s.report).filter((r): r is ConflictReport => r !== undefined);
  const blocked = slots.filter((s) => s.report !== undefined && !isClean(s.report));
  if (opts.preview) {
    for (const s of slots) s.target?.rollback();
    return { outcomes: [], preview: { clean: blocked.length === 0, instances: reports } };
  }
  if (blocked.length > 0) {
    for (const s of slots) s.target?.rollback(); // ROLLBACK, never dolt_merge('--abort')
    throw conflictError(slots, blocked, reports, opts.operation);
  }

  // ---- validate hook: rules across databases, on the merged data, every file still locked --------------------------
  if (opts.validate !== undefined) {
    const validate = opts.validate;
    const access = { open: true };
    const view = validationView(slots, access);
    // the hook runs while every file is locked: a workspace call from inside it that needs one of those locks fails fast (ISSUE M-1)
    const run = async () => validate(view);
    const result = await withTimeLimit(() => runWhileHolding(slots.map((s) => s.inst.filePath), run), opts.validateTimeoutMs);
    if (result.timedOut) {
      access.open = false; // a validate that is still running can no longer read through the view
      for (const s of slots) s.target?.rollback();
      throw timeoutError(slots, reports, opts.operation, opts.validateTimeoutMs as number);
    }
    if (result.value !== undefined && result.value !== null && !Array.isArray(result.value)) throw new LibraryError("INVALID_ARGUMENT", "validate must return an array of problems, or nothing. Nothing was committed.");
    const problems = [...(result.value ?? [])].map(String);
    if (problems.length > 0) {
      for (const s of slots) s.target?.rollback();
      throw validationError(slots, problems, reports, opts.operation);
    }
  }

  // ---- commit phase --------------------------------------------------------------------------------------------
  const outcomes: InstanceOutcome[] = [];
  for (const slot of slots) {
    if (slot.state === "skipped") {
      outcomes.push(skippedOutcome(slot, back ? "already merged" : "already contains the source"));
      continue;
    }
    const conn = slot.target as Conn;
    try {
      hook?.(`beforeCommit:${slot.inst.id}`);
      await conn.scalar("SELECT dolt_add('-A')");
      const value = await conn.scalar("SELECT dolt_commit('-m', ?)", [
        opts.message !== undefined && opts.known?.some((c) => c.instanceId === slot.inst.id) === true ? opts.message : `Merge ${slot.other} into ${slot.into}`
      ]);
      if (conn.isTransaction) await conn.commit(); // close the empty transaction dolt_commit opened (D27)
      slot.state = "done";
      outcomes.push(isCommitHash(value) ? { instanceId: slot.inst.id, status: "succeeded", commitHash: value } : { instanceId: slot.inst.id, status: "succeeded", detail: String(value) });
      notify({ kind: back ? "merged" : "saved", filePath: slot.inst.filePath, branch: back ? slot.source : slot.sandbox });
    } catch (e) {
      conn.rollback();
      slot.state = "failed";
      outcomes.push(failedOutcome(slot.inst.id, e, "commit failed"));
    }
    hook?.(`afterCommit:${slot.inst.id}`);
  }
  if (outcomes.some((o) => o.status === "failed")) {
    throw new WorkspaceOperationError(opts.operation, `${opts.operation} committed ${outcomes.filter((o) => o.status === "succeeded").length} instance(s) and failed on ${outcomes.filter((o) => o.status === "failed").length}. Running it again finishes the rest.`, outcomes, reports);
  }
  return { outcomes };
}

/**
 * Run `work` with an optional time limit. Without a limit this is just `await work()`. A result that arrives after the limit is
 * dropped, also when the work blocked the thread so that the timer could not fire in time.
 */
async function withTimeLimit<T>(work: () => Promise<T>, limitMs: number | undefined): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (limitMs === undefined) return { timedOut: false, value: await work() };
  const started = performance.now();
  const running = work();
  running.catch(() => undefined); // a late rejection has nobody left to report to; one in time is rethrown by the race below
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<{ timedOut: true }>((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), limitMs); });
  try {
    const first = await Promise.race([running.then((value) => ({ timedOut: false as const, value })), limit]);
    return !first.timedOut && performance.now() - started > limitMs ? { timedOut: true } : first;
  } catch (e) {
    if (performance.now() - started > limitMs) return { timedOut: true }; // thrown after the limit: dropped like a late result
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** What conflicts now is not what the caller decided on. */
function changedError(slots: Slot[], changed: Slot, operation: string): WorkspaceOperationError {
  for (const s of slots) s.target?.rollback();
  const message = "the conflicts changed since they were read";
  const outcomes: InstanceOutcome[] = slots.map((s) =>
    s === changed ? { instanceId: s.inst.id, status: "failed", detail: message, error: { message, retryable: false } } : skippedOutcome(s, "not changed: another instance is blocked")
  );
  const reports = slots.map((s) => s.report).filter((r): r is ConflictReport => r !== undefined);
  return new WorkspaceOperationError(operation, `${operation} was refused: in "${changed.inst.id}" ${message} (the source or the sandbox moved on). Nothing was changed anywhere. Read the conflicts again and decide again.`, outcomes, reports, [], false, true);
}

function timeoutError(slots: Slot[], reports: ConflictReport[], operation: string, limitMs: number): WorkspaceOperationError {
  const outcomes: InstanceOutcome[] = slots.map((s) =>
    s.state === "skipped"
      ? skippedOutcome(s, "already merged")
      : { instanceId: s.inst.id, status: "failed", detail: "not merged: validate ran past its time limit", error: { message: "validate timed out", retryable: false } }
  );
  return new WorkspaceOperationError(operation, `${operation} was aborted: its validate hook did not finish within ${limitMs} ms. Nothing was committed anywhere and every file is unlocked; the same call can be tried again.`, outcomes, reports, [], true);
}

/** Read-only, guarded, one statement per call, on each instance's prepared merge (or its source when nothing was merged). */
function validationView(slots: Slot[], access: { open: boolean }): MergeValidationView {
  const byId = new Map(slots.map((s) => [s.inst.id, s]));
  return Object.freeze({
    instanceIds: Object.freeze(slots.map((s) => s.inst.id)),
    query: async (instanceId: string, sql: string, params: unknown[] = []): Promise<unknown[]> => {
      if (!access.open) throw new LibraryError("INVALID_ARGUMENT", "validate: the time limit has passed and the merge was aborted, so this view is closed.");
      const slot = byId.get(instanceId);
      if (slot === undefined || slot.target === undefined) throw new LibraryError("INVALID_ARGUMENT", `validate: no instance "${String(instanceId)}" in this merge.`);
      if (typeof sql !== "string") throw new LibraryError("INVALID_ARGUMENT", "validate: sql must be a string.", instanceId);
      if (!Array.isArray(params)) throw new LibraryError("INVALID_ARGUMENT", "validate: params must be an array.", instanceId);
      checkParams(params);
      const conn = slot.target;
      const text = sql.slice(skipTrivia(sql));
      try {
        conn.setQueryOnly(true);
        const { stmt, remainder, parameterCount } = conn.prepareCaller(text, true);
        if (!isOnlyTrivia(remainder)) throw new LibraryError("INVALID_ARGUMENT", "validate: query accepts exactly one statement.", instanceId);
        checkParameterCount(parameterCount, params.length, instanceId);
        stmt.setReadBigInts(true);
        return stmt.all(...params).map((r) => normalizeRow(r as Record<string, unknown>));
      } finally {
        conn.setQueryOnly(false);
      }
    }
  });
}

function validationError(slots: Slot[], problems: string[], reports: ConflictReport[], operation: string): WorkspaceOperationError {
  const outcomes: InstanceOutcome[] = slots.map((s) =>
    s.state === "skipped"
      ? skippedOutcome(s, "already merged")
      : { instanceId: s.inst.id, status: "failed", detail: "not merged: refused by validate", error: { message: problems.join("; "), retryable: false } }
  );
  return new WorkspaceOperationError(operation, `${operation} was refused by its validate hook (${problems.length} problem(s)): ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? "; ..." : ""}. Nothing was committed anywhere.`, outcomes, reports, problems);
}

function emptyReport(slot: Slot): ConflictReport {
  return { instanceId: slot.inst.id, sourceBranch: slot.source, sandboxBranch: slot.sandbox, sourceDirty: slot.sourceDirty, dataConflicts: [], schemaConflicts: [], constraintViolations: [] };
}

/** syncFromSource: a source that introduced dolt_nonlocal_tables rules is refused (D29). */
async function assertNoNonlocalRules(conn: Conn, slot: Slot): Promise<void> {
  const rules = Number(await conn.scalar("SELECT count(*) FROM dolt_nonlocal_tables"));
  if (rules > 0) {
    throw new LibraryError("UNSUPPORTED_DATABASE", `The source branch ${slot.source} of "${slot.inst.id}" introduced rules in dolt_nonlocal_tables, which this library does not support. Nothing was changed.`, slot.inst.id);
  }
}

/** HEAD moved during prepare: the merge was applied durably (a fast-forward). Prepare no more, roll the rest back (D27 item 3). */
async function fastForwardedAbort(slots: Slot[], moved: Slot, operation: string): Promise<EngineResult> {
  const outcomes: InstanceOutcome[] = slots.map((s) =>
    s === moved
      ? { instanceId: s.inst.id, status: "succeeded", detail: "fast-forwarded during prepare" }
      : { instanceId: s.inst.id, status: "failed", detail: "not merged: another instance fast-forwarded during prepare, so everything else was rolled back", error: { message: "rolled back", retryable: false } }
  );
  for (const s of slots) s.target?.rollback();
  throw new WorkspaceOperationError(operation, `Instance "${moved.inst.id}" fast-forwarded during prepare (its merge is already durable). The other instances were rolled back. Run the call again.`, outcomes);
}

function failureError(slots: Slot[], failed: Slot, error: unknown, operation: string, reports: ConflictReport[] = []): WorkspaceOperationError {
  const outcomes: InstanceOutcome[] = slots.map((s) => {
    if (s === failed) return failedOutcome(s.inst.id, error, "failed during prepare");
    return skippedOutcome(s, s.state === "prepared" ? "rolled back: another instance failed" : s.state === "skipped" ? "already merged" : "not attempted: another instance failed");
  });
  for (const s of slots) s.target?.rollback();
  const raw = error instanceof Error ? error.message : String(error);
  return new WorkspaceOperationError(operation, `${operation} failed on "${failed.inst.id}" during prepare: ${raw}${isRetryable(error) ? " (retryable: restart the whole call)" : ""}. Nothing was committed.`, outcomes, reports);
}

function conflictError(slots: Slot[], blocked: Slot[], reports: ConflictReport[], operation: string): WorkspaceOperationError {
  const outcomes: InstanceOutcome[] = slots.map((s) => {
    if (!blocked.includes(s)) return skippedOutcome(s, s.state === "skipped" ? "already merged" : "not merged: rolled back because another instance is blocked");
    const r = s.report as ConflictReport;
    const parts = [
      r.dataConflicts.length > 0 ? `data conflicts in ${r.dataConflicts.map((c) => c.table).join(", ")}` : "",
      r.schemaConflicts.length > 0 ? `schema conflicts in ${r.schemaConflicts.map((c) => c.table).join(", ")}` : "",
      r.constraintViolations.length > 0 ? `constraint violations in ${r.constraintViolations.map((c) => c.table).join(", ")}` : ""
    ].filter(Boolean);
    return { instanceId: s.inst.id, status: "failed", detail: parts.join("; "), error: { message: parts.join("; "), retryable: false } };
  });
  return new WorkspaceOperationError(operation, `${operation} is blocked on ${blocked.map((s) => s.inst.id).join(", ")}. Nothing was committed anywhere. Resolve with a resolutions plan, force: true (data conflicts only), or fix the data and save again.`, outcomes, reports);
}
