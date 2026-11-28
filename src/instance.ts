import type { IDatabaseDriverAdapter } from "./adapter/types.js";
import { LibraryError } from "./errors.js";
import type { Clock } from "./internal/busy.js";
import { Conn } from "./internal/connection.js";
import { canonicalizePath } from "./internal/paths.js";
import { assertNonNegativeInt } from "./internal/sql.js";

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

export interface Committer { name: string; email?: string }

export interface DoltLiteInstanceOptions {
  /** Default: the canonical file path (D34). */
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
 * Query, execute, commit and the other methods are added in Phase 3.
 */
export class DoltLiteInstance {
  readonly id: string;
  readonly filePath: string;
  /** @internal */
  readonly state: InstanceState;

  constructor(filePath: string, adapter: IDatabaseDriverAdapter, options: DoltLiteInstanceOptions = {}) {
    this.filePath = canonicalizePath(filePath);
    this.id = options.id ?? this.filePath;
    if (typeof this.id !== "string" || this.id.length === 0) throw new LibraryError("INVALID_ARGUMENT", "An instance id must be a non-empty string.");
    this.state = {
      adapter,
      busyTimeoutMs: assertNonNegativeInt(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS, "busyTimeoutMs"),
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
        throw new LibraryError("INVALID_ARGUMENT", `The instance "${this.id}" has no open connection (it was detached or its workspace was destroyed).`, this.id);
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
