// Adapter interfaces (spec section 5). They follow the node:sqlite style that @dolthub/doltlite reproduces.
// DEVIATIONS 1: the driver has no setAuthorizer, so AuthorizerCallback and setAuthorizer are not part of the adapter.

export interface IStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  /** Text of the prepared statement only (sqlite3_sql, D34). */
  readonly sourceSQL: string;
  /** Empty for statements that return no rows (D34). */
  columns(): { name: string }[];
  setReadBigInts(enabled: boolean): void;
}

export interface IDatabaseConnection {
  prepare(sql: string): IStatement;
  exec(sql: string): void;
  close(): void;
  /** True while a transaction is open (the driver calls this `inTransaction`, DEVIATIONS 2). */
  readonly isTransaction: boolean;
}

export interface IDatabaseDriverAdapter {
  /** A plain file path, or "<file>@<branch>" built by the library. readOnly is used by the hints module (D24). */
  open(target: string, options?: { readOnly?: boolean }): IDatabaseConnection;
}
