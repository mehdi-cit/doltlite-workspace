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
  /**
   * Optional. Called with the plain file path before every connection the library opens (with or without a branch). Throw LibraryError
   * NOT_A_DOLTLITE_DATABASE when the file is not a database of this driver: the DoltLite driver would otherwise read the whole
   * "<file>@<branch>" string as a new file name and silently create a stray database next to the file (ISSUE A-5).
   */
  assertDatabaseFile?(filePath: string, busyTimeoutMs: number): void;
}
