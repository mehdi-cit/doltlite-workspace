import { AsyncLocalStorage } from "node:async_hooks";
import { LibraryError } from "../errors.js";
import { acquireMany, Mutex } from "./mutex.js";

/**
 * The files whose write mutexes the current async flow already holds while it runs caller code (a mergeBack `validate` hook).
 * The mutex is not re-entrant, so asking for one of them again from inside that code would wait forever (ISSUE M-1).
 */
const heldByCaller = new AsyncLocalStorage<ReadonlySet<string>>();

/** Run caller code (a validate hook) knowing that this flow holds the mutexes of `paths`. */
export function runWhileHolding<T>(paths: Iterable<string>, fn: () => T): T {
  return heldByCaller.run(new Set(paths), fn);
}

export const REGISTRY_FORMAT_VERSION = 1;
const REGISTRY_KEY = Symbol.for("doltlite-workspace.registry");

export type HintEvent = { kind: "saved" | "merged" | "attached" | "detached"; filePath: string; branch: string };
export type HintListener = (event: HintEvent) => void;

export interface Registry {
  formatVersion: number;
  /** One write mutex per canonical file path (no "@branch" suffix). */
  mutexes: Map<string, Mutex>;
  /** In-process notification registry for the hints module, keyed by canonical file path. */
  listeners: Map<string, Set<HintListener>>;
  /**
   * Open connections per canonical file path in this process (ISSUE M-3). Optional so that a registry created by an older
   * copy of the library stays compatible; created on first use.
   */
  openConnections?: Map<string, number>;
}

/** Count a connection opened (+1) or closed (-1) on a file, in this process. */
export function trackConnection(canonicalPath: string, delta: 1 | -1): void {
  const reg = getRegistry();
  const counts = (reg.openConnections ??= new Map());
  const next = (counts.get(canonicalPath) ?? 0) + delta;
  if (next <= 0) counts.delete(canonicalPath);
  else counts.set(canonicalPath, next);
}

/** How many connections this process has open on a file (any branch, workspace-owned or standalone). */
export function openConnectionCount(canonicalPath: string): number {
  return getRegistry().openConnections?.get(canonicalPath) ?? 0;
}

/** The process-wide registry on globalThis, shared by duplicate installs. An incompatible version throws at first use (D34). */
export function getRegistry(): Registry {
  const g = globalThis as unknown as Record<symbol, Registry | undefined>;
  let reg = g[REGISTRY_KEY];
  if (reg === undefined) {
    reg = { formatVersion: REGISTRY_FORMAT_VERSION, mutexes: new Map(), listeners: new Map() };
    g[REGISTRY_KEY] = reg;
  }
  if (reg.formatVersion !== REGISTRY_FORMAT_VERSION) {
    throw new Error(
      `doltlite-workspace: the shared registry has format version ${String(reg.formatVersion)}, ` +
        `this copy of the library needs ${REGISTRY_FORMAT_VERSION}. Two incompatible copies are installed.`
    );
  }
  return reg;
}

/** The write mutex of one canonical file path. */
export function mutexFor(canonicalPath: string): Mutex {
  if (heldByCaller.getStore()?.has(canonicalPath) === true) {
    throw new LibraryError(
      "INVALID_ARGUMENT",
      "This call needs a file that mergeBack has locked, and it was made from inside mergeBack's validate hook, so it would wait forever. " +
        "Inside validate, read through the view passed to it (view.query); make other workspace calls after mergeBack returns."
    );
  }
  const { mutexes } = getRegistry();
  let m = mutexes.get(canonicalPath);
  if (m === undefined) {
    m = new Mutex();
    mutexes.set(canonicalPath, m);
  }
  return m;
}

/** Lock several files in sorted order. Returns the release function; call it in `finally`. */
export function lockFiles(canonicalPaths: Iterable<string>): Promise<() => void> {
  const entries: [string, Mutex][] = [];
  for (const p of canonicalPaths) entries.push([p, mutexFor(p)]);
  return acquireMany(entries);
}

export function notify(event: HintEvent): void {
  const set = getRegistry().listeners.get(event.filePath);
  if (set === undefined) return;
  for (const l of [...set]) {
    try { l(event); } catch { /* a listener must never break the operation */ }
  }
}

export function subscribe(filePath: string, listener: HintListener): () => void {
  const { listeners } = getRegistry();
  let set = listeners.get(filePath);
  if (set === undefined) {
    set = new Set();
    listeners.set(filePath, set);
  }
  set.add(listener);
  return () => { set.delete(listener); };
}
