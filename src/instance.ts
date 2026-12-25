import path from "node:path";
import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError } from "./errors.js";
import type { Clock } from "./internal/busy.js";
import { Conn } from "./internal/connection.js";
import { checkOptionNames } from "./internal/options.js";
import { canonicalizePath } from "./internal/paths.js";
import { assertBusyTimeout } from "./internal/sql.js";
import * as vc from "./ops/vc.js";
import { runExecute, runExecuteBatch, runQuery } from "./ops/query.js";
import type { BatchResult, BatchStatement, ConflictReport, ExecuteResult, StatusRow } from "./types.js";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface Committer { name: string; email?: string }

export interface DoltLiteInstanceOptions {
  /**
   * Default: the file's base name (for example "products.db"). It labels errors (`instanceId`), so it is never the absolute
   * path (ISSUE E-3; formerly the canonical path, D34). `filePath` still holds the canonical path.
   */
  id?: string;
  /** Standalone only; default: the database's default branch. */
  branch?: string;
  busyTimeoutMs?: number;
  committer?: Committer;
}

/** What a workspace adds to an instance it owns. */
export interface OwnerState {
  sandboxBranch: string;
  sourceBranch: string;
  /** The sandbox connection: always on the sandbox branch, carries the execution guard. */
  conn: Conn | undefined;
}

/** @internal */
export interface InstanceState {
  adapter: IDatabaseDriverAdapter;
  busyTimeoutMs: number;
  committer: Committer | undefined;
  clock: Clock | undefined;
  /** Standalone only. */
  branch: string | undefined;
  /** Standalone connection, opened on first use. */
  conn: Conn | undefined;
  /** Set when a workspace owns this instance. */
  owner: OwnerState | undefined;
}

/**
 * One workspace's view of one database file (spec 3.1). Standalone use has no guard and opens its connection on first use.
 * A workspace-owned instance is created by the workspace and uses the sandbox connection and the guard.
 */
export class DoltLiteInstance {
  readonly id: string;
  readonly filePath: string;
  /** @internal */
  readonly state: InstanceState;

  constructor(filePath: string, adapter: IDatabaseDriverAdapter, options: DoltLiteInstanceOptions = {}) {
    checkOptionNames(options, ["id", "branch", "busyTimeoutMs", "committer"]);
    checkOptionNames(options.committer, ["name", "email"], "committer");
    this.filePath = canonicalizePath(filePath);
    this.id = options.id ?? path.basename(this.filePath);
    if (typeof this.id !== "string" || this.id.length === 0) throw new LibraryError("INVALID_ARGUMENT", "An instance id must be a non-empty string.");
    this.state = {
      adapter,
      busyTimeoutMs: assertBusyTimeout(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS),
      committer: options.committer,
      clock: undefined,
      branch: options.branch,
      conn: undefined,
      owner: undefined
    };
  }

  /** True when a workspace owns this instance. */
  get isWorkspaceOwned(): boolean {
    return this.state.owner !== undefined;
  }

  /** @internal The connection operations run on: the sandbox connection when owned, else the standalone one (opened lazily). */
  connection(): Conn {
    const owner = this.state.owner;
    if (owner !== undefined) {
      if (owner.conn === undefined || owner.conn.isClosed) {
        throw new LibraryError("INVALID_ARGUMENT", `The instance "${this.id}" has no open connection (it was detached, or its workspace was closed or destroyed). After close or detachInstance({ keep: true }), attach the file again with resume: true.`, this.id);
      }
      return owner.conn;
    }
    if (this.state.conn === undefined || this.state.conn.isClosed) {
      this.state.conn = Conn.open({
        adapter: this.state.adapter,
        filePath: this.filePath,
        branch: this.state.branch,
        busyTimeoutMs: this.state.busyTimeoutMs,
        committer: this.state.committer,
        guarded: false,
        ...(this.state.clock === undefined ? {} : { clock: this.state.clock })
      });
    }
    return this.state.conn;
  }

  /** Read-only, exactly one statement. Guarded when workspace-owned (D9, D26). */
  query(sql: string, params?: unknown[]): Promise<unknown[]> {
    return runQuery(this, sql, params);
  }

  /** One call is one atomic unit (D13). Guarded when workspace-owned. */
  execute(sql: string, params?: unknown[]): Promise<ExecuteResult> {
    return runExecute(this, sql, params);
  }

  /** Several statements with their own parameters as one atomic unit (one transaction). Guarded when workspace-owned. */
  executeBatch(statements: readonly BatchStatement[]): Promise<BatchResult> {
    return runExecuteBatch(this, statements);
  }

  branch(name: string, startPoint?: string): Promise<void> {
    return vc.branch(this, name, startPoint);
  }

  /** dolt_connect_branch. Throws on a workspace-owned instance. */
  checkout(branch: string): Promise<void> {
    return vc.checkout(this, branch);
  }

  /** `active_branch()`. */
  currentBranch(): Promise<string> {
    return vc.currentBranch(this);
  }

  /** No argument stages everything (`-A`, D34). */
  add(pathspec?: string): Promise<void> {
    return vc.add(this, pathspec);
  }

  /** The raw scalar of dolt_commit: the hash, or a status string (D24). */
  commit(message: string): Promise<string> {
    return vc.commit(this, message);
  }

  /** Rolls back on conflict and returns a report. Throws on a workspace-owned instance (D34). */
  merge(branch: string): Promise<{ success: boolean; conflicts?: ConflictReport }> {
    return vc.merge(this, branch);
  }

  status(): Promise<StatusRow[]> {
    return vc.status(this);
  }

  /** Close a standalone instance. A workspace-owned instance is ended with detachInstance or destroy. */
  async close(): Promise<void> {
    if (this.state.owner !== undefined) {
      throw new LibraryError("INVALID_ARGUMENT", "A workspace-owned instance cannot be closed directly. Use detachInstance or destroy.", this.id);
    }
    const conn = this.state.conn;
    if (conn === undefined) return;
    this.state.conn = undefined;
    await conn.enqueue(() => conn.close());
  }
}

/** @internal Create the instance a workspace owns (called by attach after the sandbox exists). */
export function createOwnedInstance(args: {
  id: string;
  filePath: string;
  adapter: IDatabaseDriverAdapter;
  busyTimeoutMs: number;
  committer: Committer | undefined;
  clock: Clock | undefined;
  sandboxBranch: string;
  sourceBranch: string;
  conn: Conn;
}): DoltLiteInstance {
  const instance = new DoltLiteInstance(args.filePath, args.adapter, {
    id: args.id,
    busyTimeoutMs: args.busyTimeoutMs,
    ...(args.committer === undefined ? {} : { committer: args.committer })
  });
  instance.state.clock = args.clock;
  instance.state.owner = { sandboxBranch: args.sandboxBranch, sourceBranch: args.sourceBranch, conn: args.conn };
  return instance;
}
