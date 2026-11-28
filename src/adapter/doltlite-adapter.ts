import { createRequire } from "node:module";
import type { IDatabaseConnection, IDatabaseDriverAdapter, IStatement } from "./types.js";

interface RawStatement {
  all(...p: unknown[]): unknown[];
  get(...p: unknown[]): unknown;
  run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  readonly sourceSQL: string;
  columns(): { name: string | null }[];
  setReadBigInts(enabled: boolean): void;
}
interface RawDatabase {
  prepare(sql: string): RawStatement;
  exec(sql: string): void;
  close(): void;
  readonly inTransaction: boolean;
}
interface DriverModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => RawDatabase;
}

let driver: DriverModule | undefined;

/** Load the peer dependency on first use (no top-level await, and no import cost for users who only import types). */
function loadDriver(): DriverModule {
  if (driver === undefined) {
    const require = createRequire(import.meta.url);
    driver = require("@dolthub/doltlite") as DriverModule;
  }
  return driver;
}

class Statement implements IStatement {
  constructor(private readonly raw: RawStatement) {}
  all(...params: unknown[]): unknown[] { return this.raw.all(...params); }
  get(...params: unknown[]): unknown { return this.raw.get(...params); }
  run(...params: unknown[]) { return this.raw.run(...params); }
  get sourceSQL(): string { return this.raw.sourceSQL; }
  columns(): { name: string }[] { return this.raw.columns().map((c) => ({ name: c.name ?? "" })); }
  setReadBigInts(enabled: boolean): void { this.raw.setReadBigInts(enabled); }
}

class Connection implements IDatabaseConnection {
  constructor(private readonly raw: RawDatabase) {}
  prepare(sql: string): IStatement { return new Statement(this.raw.prepare(sql)); }
  exec(sql: string): void { this.raw.exec(sql); }
  close(): void { this.raw.close(); }
  get isTransaction(): boolean { return this.raw.inTransaction; }
}

/** Default adapter: wraps @dolthub/doltlite and hides its API differences (docs/DRIVER_API.md). */
export const doltliteAdapter: IDatabaseDriverAdapter = {
  open(target: string, options?: { readOnly?: boolean }): IDatabaseConnection {
    const { DatabaseSync } = loadDriver();
    const raw = options?.readOnly === true ? new DatabaseSync(target, { readOnly: true }) : new DatabaseSync(target);
    return new Connection(raw);
  }
};
