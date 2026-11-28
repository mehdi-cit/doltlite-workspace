import { makeTempDir } from "./tmp.js";
import { createDoltliteDb } from "./fixtures.js";
import { openDb, type Db } from "./driver.js";

export type Row = Record<string, unknown>;

export function scalar(db: Db, sql: string, ...p: unknown[]): unknown {
  const r = db.prepare(sql).get(...p) as Row | undefined;
  return r === undefined ? undefined : Object.values(r)[0];
}

/** Run fn and return the thrown error (or undefined). */
export function err(fn: () => unknown): (Error & { errcode?: number; errstr?: string; code?: string }) | undefined {
  try { fn(); return undefined; } catch (e) { return e as Error; }
}

export const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);";
export const SEED = "INSERT INTO t VALUES (1,'base'),(2,'base');";

/** A fresh database on `main` with the t table committed, plus an optional commit on `ws-a` and on `main`. */
export function fixture(opts: { onWs?: string; onMain?: string; name?: string; schema?: string; seed?: string; noBranch?: boolean } = {}) {
  const dir = makeTempDir();
  const file = createDoltliteDb(dir, opts.name ?? "p.db", { schema: opts.schema ?? SCHEMA, seed: opts.seed ?? SEED });
  if (opts.noBranch !== true) {
    const m0 = openDb(file, "main");
    m0.prepare("SELECT dolt_branch('ws-a','main')").get();
    m0.close();
    commitOn(file, "ws-a", opts.onWs, "ws work");
  }
  commitOn(file, "main", opts.onMain, "main work");
  return { dir, file };
}

export function commitOn(file: string, branch: string, sql: string | undefined, msg: string): void {
  if (!sql) return;
  const c = openDb(file, branch);
  try { c.exec(sql); c.prepare("SELECT dolt_commit('-Am', ?)").get(msg); } finally { c.close(); }
}

/** Explain a statement and return opcode rows. WARNING: PRAGMA assignments take effect at prepare time. */
export function explain(db: Db, sql: string): Row[] {
  return db.prepare("EXPLAIN " + sql).all() as Row[];
}
