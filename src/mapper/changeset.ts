// ChangeSet helpers: plain data in, plain data out. Values are column values (number, bigint, string, null, Uint8Array).
import { MapperError } from "./errors.js";
import type { ChangeSet, Key, Row, RowTarget, TableChange } from "./types.js";
import { isBytes, pick } from "./util.js";

export function emptyChangeSet(): ChangeSet {
  return { version: 1, tables: [] };
}

export function isEmpty(cs: ChangeSet): boolean {
  return cs.tables.every((t) => t.inserts.length === 0 && t.updates.length === 0 && t.deletes.length === 0);
}

/** How many rows are inserted, updated and deleted in total. */
export function countChanges(cs: ChangeSet): { inserts: number; updates: number; deletes: number } {
  const n = { inserts: 0, updates: 0, deletes: 0 };
  for (const t of cs.tables) {
    n.inserts += t.inserts.length;
    n.updates += t.updates.length;
    n.deletes += t.deletes.length;
  }
  return n;
}

/**
 * The rows a change set inserts, as known rows. Pass them as `existing` to the `diff` of another source, so it sees rows the first
 * source is about to create: no id is handed out twice, and an object that touches one of them is found by `merge` as a conflict.
 */
export function rowsInserted(cs: ChangeSet): RowTarget[] {
  const out: RowTarget[] = [];
  for (const t of cs.tables) for (const row of t.inserts) out.push({ target: { db: t.db, table: t.table }, key: pick(row, t.keyColumns), row: { ...row } });
  return out;
}

export function tableOf(cs: ChangeSet, db: string, table: string): TableChange | undefined {
  return cs.tables.find((t) => t.db === db && t.table === table);
}

// ---- JSON form -----------------------------------------------------------------------------------------------------------

const toBase64 = (b: Uint8Array): string => {
  let s = "";
  for (const byte of b) s += String.fromCharCode(byte);
  return btoa(s);
};
const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function encode(v: unknown): unknown {
  if (typeof v === "bigint") return { $bigint: v.toString() };
  if (isBytes(v)) return { $base64: toBase64(v) };
  if (v instanceof Date) return { $date: v.toISOString() };
  return v;
}

function decode(v: unknown): unknown {
  if (typeof v === "object" && v !== null) {
    const o = v as Record<string, unknown>;
    if (typeof o.$bigint === "string") return BigInt(o.$bigint);
    if (typeof o.$base64 === "string") return fromBase64(o.$base64);
    if (typeof o.$date === "string") return new Date(o.$date);
  }
  return v;
}

const mapRow = (row: Row, f: (v: unknown) => unknown): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, f(v)]));

/** A form that survives `JSON.stringify`: bigint, byte arrays and dates become small tagged objects. */
export function serializeChangeSet(cs: ChangeSet): unknown {
  return {
    version: cs.version,
    tables: cs.tables.map((t) => ({
      db: t.db,
      table: t.table,
      keyColumns: [...t.keyColumns],
      inserts: t.inserts.map((r) => mapRow(r, encode)),
      updates: t.updates.map((u) => ({ key: mapRow(u.key, encode), set: mapRow(u.set, encode) })),
      deletes: t.deletes.map((k) => mapRow(k, encode))
    }))
  };
}

/** The inverse of `serializeChangeSet`. */
export function deserializeChangeSet(json: unknown): ChangeSet {
  const j = json as { version?: unknown; tables?: unknown };
  if (typeof j !== "object" || j === null || j.version !== 1 || !Array.isArray(j.tables)) {
    throw new MapperError("INVALID_VALUE", "Not a serialized change set (version 1).");
  }
  return {
    version: 1,
    tables: (j.tables as Record<string, any>[]).map((t) => ({
      db: String(t.db),
      table: String(t.table),
      keyColumns: (t.keyColumns as string[]).map(String),
      inserts: (t.inserts as Row[]).map((r) => mapRow(r, decode)),
      updates: (t.updates as { key: Key; set: Row }[]).map((u) => ({ key: mapRow(u.key, decode), set: mapRow(u.set, decode) })),
      deletes: (t.deletes as Key[]).map((k) => mapRow(k, decode))
    }))
  };
}
