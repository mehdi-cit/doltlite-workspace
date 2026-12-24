// The optional hints module, "doltlite-workspace/hints" (spec section 8; D16, D17, D19, D24, D41).
// Advisory only: hints never block anything. previewMerge and mergeBack stay the authority (D3, D14).
import { checkOptionNames } from "../internal/options.js";
import { MAX_BUSY_TIMEOUT_MS } from "../internal/sql.js";
import { LibraryError, annotateError } from "../errors.js";
import { Conn } from "../internal/connection.js";
import { subscribe } from "../internal/registry.js";
import type { DoltLiteInstance } from "../instance.js";
import { readOnlyJob } from "../ops/readonly.js";
import type { Workspace } from "../workspace.js";
import { branchSignature } from "./poll.js";
import { changedKeysInRange, changedKeysWorking, changedTables, commonRows, intersect, primaryKeyColumns, unionKeys, type RowKeys } from "./overlap.js";

export interface ConflictHint {
  instanceId: string;
  kind: "sandbox-overlap" | "source-moved";
  level: "table" | "row";
  /** For sandbox-overlap: the other workspace's sandbox branch. */
  otherBranch?: string;
  otherState?: "committed" | "uncommitted";
  table: string;
  /** Row level only. User values use the JSON encoding of D31. */
  pk?: Record<string, unknown>;
}

export interface Hints {
  conflictHints(): Promise<ConflictHint[]>;
  on(event: "conflict-risk", handler: (hints: ConflictHint[]) => void): void;
  /** Opt-in polling for other processes; off by default. */
  watch(options: { intervalMs: number }): void;
  stop(): void;
}

export interface HintsOptions {
  /** Also read other sandboxes' uncommitted rows (a short-lived read-only connection per branch) and count this sandbox's own. */
  includeUncommitted?: boolean;
}

interface MyTable { pk: string[]; keys: RowKeys }

/** All hints of one instance (spec 8, "How it works"). Reads only, under query_only, on the instance's own connection. */
async function instanceHints(inst: DoltLiteInstance, prefix: string, includeUncommitted: boolean): Promise<ConflictHint[]> {
  const o = inst.state.owner;
  if (o === undefined) return [];
  const conn = inst.connection();
  const out: ConflictHint[] = [];
  return readOnlyJob(conn, async () => {
    const mineRange = `${o.sourceBranch}...${o.sandboxBranch}`;
    const committed = await changedTables(conn, [mineRange]);
    const working = includeUncommitted ? await changedTables(conn, ["HEAD", "WORKING"]) : new Set<string>();
    const mine = new Set([...committed, ...working]);
    if (mine.size === 0) return out; // nothing of this sandbox's can overlap

    const cache = new Map<string, MyTable | undefined>();
    const myRows = async (table: string): Promise<MyTable | undefined> => {
      if (cache.has(table)) return cache.get(table);
      let mineTable: MyTable | undefined;
      const pk = await primaryKeyColumns(conn, table);
      if (pk.length > 0) {
        try {
          const parts: RowKeys[] = [];
          if (committed.has(table)) parts.push(await changedKeysInRange(conn, table, pk, mineRange));
          if (working.has(table)) parts.push(await changedKeysWorking(conn, table, pk));
          mineTable = { pk, keys: unionKeys(...parts) };
        } catch { mineTable = undefined; }
      }
      cache.set(table, mineTable);
      return mineTable;
    };

    const emit = async (kind: ConflictHint["kind"], tables: string[], state: "committed" | "uncommitted", other: string | undefined, rowsOf: (t: string, pk: string[]) => Promise<RowKeys>) => {
      for (const table of tables) {
        const base = { instanceId: inst.id, kind, ...(other === undefined ? {} : { otherBranch: other }), otherState: state, table };
        out.push({ ...base, level: "table" });
        const my = await myRows(table);
        if (my === undefined) continue;
        let theirs: RowKeys;
        try { theirs = await rowsOf(table, my.pk); } catch { continue; } // a table that cannot be diffed row by row keeps its table-level hint
        for (const pk of commonRows(my.keys, theirs)) out.push({ ...base, level: "row", pk });
      }
    };

    // 1. other workspaces' sandboxes: names starting with the prefix (compared with substr, not LIKE), excluding this one
    const others = await conn.all("SELECT name, dirty FROM dolt_branches WHERE substr(name, 1, ?) = ? AND name <> ? ORDER BY name", [[...prefix].length, prefix, o.sandboxBranch]);
    for (const other of others) {
      const name = String(other.name);
      const range = `${o.sourceBranch}...${name}`;
      await emit("sandbox-overlap", intersect(mine, await changedTables(conn, [range])), "committed", name, (t, pk) => changedKeysInRange(conn, t, pk, range));
      if (includeUncommitted && Number(other.dirty) === 1) {
        // a read-only connection never blocks a writer and still sees the other branch's uncommitted rows (D24); open, read, close
        const ro = Conn.open({ adapter: inst.state.adapter, filePath: inst.filePath, branch: name, readOnly: true, guarded: false, busyTimeoutMs: inst.state.busyTimeoutMs, ...(inst.state.clock ? { clock: inst.state.clock } : {}) });
        try {
          await emit("sandbox-overlap", intersect(mine, await changedTables(ro, ["HEAD", "WORKING"])), "uncommitted", name, (t, pk) => changedKeysWorking(ro, t, pk));
        } finally {
          ro.close();
        }
      }
    }

    // 2. the source branch moved on the same tables or rows since the merge base
    const movedRange = `${o.sandboxBranch}...${o.sourceBranch}`;
    await emit("source-moved", intersect(mine, await changedTables(conn, [movedRange])), "committed", undefined, (t, pk) => changedKeysInRange(conn, t, pk, movedRange));
    return out;
  });
}

const rank = (h: ConflictHint) => [h.kind, h.otherBranch ?? "", h.otherState ?? "", h.table, h.level === "table" ? "0" : "1", h.pk === undefined ? "" : JSON.stringify(h.pk)].join("\u0000");

class HintsImpl implements Hints {
  private readonly handlers: ((hints: ConflictHint[]) => void)[] = [];
  /** One registry subscription per file: file path -> unsubscribe. */
  private readonly subscribed = new Map<string, () => void>();
  private readonly signatures = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private running = false;
  private again = false;
  private lastEmitted = "";

  constructor(private readonly ws: Workspace, private readonly includeUncommitted: boolean) {
    this.refreshSubscriptions();
  }

  async conflictHints(): Promise<ConflictHint[]> {
    this.refreshSubscriptions();
    const all: ConflictHint[] = [];
    for (const inst of this.ws.allInstances()) {
      try {
        all.push(...sorted(await instanceHints(inst, this.ws.sandboxPrefix, this.includeUncommitted)));
      } catch (e) {
        if (e instanceof LibraryError) throw e;
        throw annotateError(e, inst.id);
      }
    }
    return all; // instances in attach order, each instance's hints sorted
  }

  on(event: "conflict-risk", handler: (hints: ConflictHint[]) => void): void {
    if (event !== "conflict-risk") throw new LibraryError("INVALID_ARGUMENT", `Unknown hints event "${String(event)}". The only event is "conflict-risk".`);
    if (typeof handler !== "function") throw new LibraryError("INVALID_ARGUMENT", "A hints handler must be a function.");
    this.handlers.push(handler);
  }

  watch(options: { intervalMs: number }): void {
    const ms = options?.intervalMs;
    // setInterval turns anything above its 32-bit limit into 1 ms
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 10 || ms > MAX_BUSY_TIMEOUT_MS) throw new LibraryError("INVALID_ARGUMENT", `watch needs intervalMs from 10 to ${MAX_BUSY_TIMEOUT_MS}.`);
    this.stopped = false;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.signatures.clear();
    this.timer = setInterval(() => { void this.poll(); }, ms);
    this.timer.unref?.(); // polling must not keep the process alive
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    for (const off of this.subscribed.values()) off();
    this.subscribed.clear();
  }

  /** Same-process workspaces are told at once through the shared registry (saveWork, mergeBack, attach, detach). */
  private refreshSubscriptions(): void {
    if (this.stopped) return;
    for (const inst of this.ws.allInstances()) {
      if (this.subscribed.has(inst.filePath)) continue;
      const file = inst.filePath;
      this.subscribed.set(file, subscribe(file, (event) => {
        // this workspace left the file (detach or destroy): stop listening, so the process-wide registry does not keep
        // the workspace alive or call into it forever (ISSUE H-2)
        if (event.kind === "detached" && event.branch === this.ws.sandboxBranchName) {
          this.subscribed.get(file)?.();
          this.subscribed.delete(file);
          return;
        }
        this.schedule();
      }));
    }
  }

  /** One cheap read of dolt_branches per instance; hints are recomputed only when a hash (or, with includeUncommitted, a dirty flag) moved. */
  private async poll(): Promise<void> {
    if (this.stopped) return;
    this.refreshSubscriptions();
    let changed = false;
    for (const inst of this.ws.allInstances()) {
      try {
        const sig = await branchSignature(inst, this.ws.sandboxPrefix, this.includeUncommitted);
        const prev = this.signatures.get(inst.id);
        this.signatures.set(inst.id, sig);
        if (prev !== undefined && prev !== sig) changed = true;
      } catch { /* an unreachable instance is skipped; hints never throw into the timer */ }
    }
    if (changed) this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.handlers.length === 0) return;
    if (this.running) { this.again = true; return; }
    this.running = true;
    void this.run();
  }

  private async run(): Promise<void> {
    try {
      do {
        this.again = false;
        let hints: ConflictHint[] | undefined;
        try { hints = await this.conflictHints(); } catch { hints = undefined; } // advisory: a failure is not reported to the handler
        if (this.stopped) return;
        if (hints !== undefined && hints.length > 0) {
          const signature = JSON.stringify(hints);
          if (signature !== this.lastEmitted) {
            this.lastEmitted = signature;
            for (const h of [...this.handlers]) {
              try {
                // an async handler that rejects must not become an unhandled rejection, which ends a default Node process (ISSUE H-1)
                const result: unknown = h(hints);
                if (result instanceof Promise) result.catch(() => undefined);
              } catch { /* a handler must not break the module */ }
            }
          }
        } else if (hints !== undefined) {
          this.lastEmitted = "";
        }
      } while (this.again);
    } finally {
      this.running = false;
    }
  }
}

/** A stable order within one instance: kind, other branch, state, table, table level before row level, key. */
function sorted(hints: ConflictHint[]): ConflictHint[] {
  return [...hints].sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
}

/**
 * Advisory conflict-risk hints for a workspace. `conflictHints()` computes them on demand. Same-process workspaces are notified
 * instantly when one of them saves, merges back, attaches or detaches; other processes are detected only through `watch`.
 * Table-level hints can be false alarms (same table, different rows), and "source-moved" hints may name tables the app does not care
 * about (D41), for example a table written by a trigger.
 */
export function enableHints(workspace: Workspace, options: HintsOptions = {}): Hints {
  if (typeof workspace?.allInstances !== "function") throw new LibraryError("INVALID_ARGUMENT", "enableHints needs a Workspace.");
  checkOptionNames(options, ["includeUncommitted"]);
  return new HintsImpl(workspace, options.includeUncommitted === true);
}
