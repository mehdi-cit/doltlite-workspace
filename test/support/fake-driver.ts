import type { IDatabaseConnection, IDatabaseDriverAdapter, IStatement } from "../../src/adapter/types.js";

export type CallKind = "exec" | "all" | "get" | "run";
export interface Call { target: string; kind: CallKind; sql: string; params: unknown[] }
/** Return rows (all/get), a run result (run), undefined to fall through to the defaults, or throw. */
export type Handler = (sql: string, params: unknown[], kind: CallKind, target: string) => unknown;

/** An error shaped like the real driver's (docs/DRIVER_API.md): code, errcode, errstr, operation. */
export function dbError(errcode: number, message: string, errstr = message): Error {
  return Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode, errstr, operation: "step" });
}

const SQL_WORDS = new Set(["count", "case", "when", "then", "else", "end", "in", "values", "from", "where", "and", "or", "not", "select", "insert", "into", "as"]);

/** A small emulation of SQLite's EXPLAIN output, enough for the guard: function calls, transaction control, ATTACH, virtual-table writes. */
function emulateExplain(sql: string): { opcode: string; p1?: number; p2?: number; p4: string | null }[] {
  const text = sql.replace(/^\s*EXPLAIN\s+/i, "").trim();
  const upper = text.toUpperCase();
  const rows: { opcode: string; p1?: number; p2?: number; p4: string | null }[] = [{ opcode: "Init", p4: null }];
  if (/^CREATE\s+TEMP(ORARY)?\b/.test(upper)) rows.push({ opcode: "SetCookie", p1: 1, p2: 1, p4: null });
  else if (/^(BEGIN|COMMIT|END|ROLLBACK)\b/.test(upper)) rows.push({ opcode: "AutoCommit", p4: null });
  else if (/^(SAVEPOINT|RELEASE)\b/.test(upper)) rows.push({ opcode: "Savepoint", p4: "s" });
  else if (/^ATTACH\b/.test(upper)) rows.push({ opcode: "Function", p4: "sqlite_attach(3)" });
  else if (/^(DELETE|INSERT|UPDATE)\b/.test(upper) && /dolt_(nonlocal_tables|workspace_|ignore|docs)/i.test(text)) rows.push({ opcode: "VUpdate", p4: "vtab:1" });
  else {
    const seen: string[] = [];
    for (const m of text.replace(/'[^']*'/g, "''").matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const name = (m[1] as string).toLowerCase();
      if (!SQL_WORDS.has(name) && !seen.includes(name)) { seen.push(name); rows.push({ opcode: "Function", p4: `${name}(1)` }); }
    }
  }
  return rows;
}

function firstStatement(sql: string): string {
  const i = sql.indexOf(";");
  return i === -1 ? sql : sql.slice(0, i + 1);
}

/** Scripted fake adapter: records every SQL string and its parameters, tracks transactions from BEGIN/COMMIT/ROLLBACK. */
export class FakeDriver implements IDatabaseDriverAdapter {
  readonly calls: Call[] = [];
  readonly opened: { target: string; options?: { readOnly?: boolean } | undefined }[] = [];
  readonly connections: FakeConnection[] = [];
  /** Every SQL string passed to prepare(), in order. */
  readonly prepared: string[] = [];
  handler: Handler;

  constructor(handler: Handler = () => undefined) {
    this.handler = handler;
  }

  open(target: string, options?: { readOnly?: boolean }): IDatabaseConnection {
    this.opened.push({ target, options });
    const c = new FakeConnection(this, target);
    this.connections.push(c);
    return c;
  }

  get sqls(): string[] {
    return this.calls.map((c) => c.sql);
  }
}

export class FakeConnection implements IDatabaseConnection {
  inTx = false;
  closed = false;

  constructor(private readonly driver: FakeDriver, readonly target: string) {}

  get isTransaction(): boolean {
    return this.inTx;
  }

  private track(sql: string): void {
    const s = sql.trim().toUpperCase();
    if (s.startsWith("BEGIN")) this.inTx = true;
    else if (s === "COMMIT" || s === "ROLLBACK") this.inTx = false;
  }

  private answer(kind: CallKind, sql: string, params: unknown[]): unknown {
    this.driver.calls.push({ target: this.target, kind, sql, params });
    const custom = this.driver.handler(sql, params, kind, this.target);
    if (custom !== undefined) return custom;
    if (/^\s*EXPLAIN/i.test(sql)) return emulateExplain(sql);
    if (/^\s*PRAGMA\s+(trusted_schema|writable_schema|query_only)\s*$/i.test(sql)) return [{ v: 0 }];
    return kind === "run" ? { changes: 0, lastInsertRowid: 0 } : [];
  }

  prepare(sql: string): IStatement {
    this.driver.prepared.push(sql);
    const conn = this;
    let lastRows: unknown[] = [];
    return {
      sourceSQL: firstStatement(sql),
      all: (...p: unknown[]) => { lastRows = conn.answer("all", sql, p) as unknown[]; return lastRows; },
      get: (...p: unknown[]) => { const r = conn.answer("get", sql, p); return Array.isArray(r) ? r[0] : r; },
      run: (...p: unknown[]) => { conn.track(sql); return conn.answer("run", sql, p) as { changes: number; lastInsertRowid: number }; },
      columns: () => (lastRows.length > 0 ? Object.keys(lastRows[0] as object).map((name) => ({ name })) : []),
      setReadBigInts: () => undefined
    };
  }

  exec(sql: string): void {
    this.answer("exec", sql, []);
    this.track(sql);
  }

  close(): void {
    this.closed = true;
  }
}
