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

const bad = (what: string): MapperError => new MapperError("INVALID_VALUE", `Not a serialized change set: ${what}.`);

/** A column value: a JSON scalar or one tagged object. Anything else is refused here, not later at the driver (ISSUE X-7). */
function decode(v: unknown): unknown {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v !== "object" || Array.isArray(v)) throw bad(`unexpected value ${JSON.stringify(v)}`);
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 1) throw bad(`a value object must have exactly one tag ($bigint, $base64 or $date), got ${JSON.stringify(keys)}`);
  if (typeof o.$bigint === "string") {
    if (!/^-?\d+$/.test(o.$bigint)) throw bad(`$bigint "${o.$bigint}" is not an integer`);
    return BigInt(o.$bigint);
  }
  if (typeof o.$base64 === "string") {
    try { return fromBase64(o.$base64); } catch { throw bad("$base64 is not valid base64"); }
  }
  if (typeof o.$date === "string") {
    const d = new Date(o.$date);
    if (Number.isNaN(d.getTime())) throw bad(`$date "${o.$date}" is not a date`);
    return d;
  }
  throw bad(`unknown value tag ${JSON.stringify(keys[0])}`);
}

function decodeRow(row: unknown, what: string): Row {
  if (typeof row !== "object" || row === null || Array.isArray(row)) throw bad(`${what} must be an object`);
  return mapRow(row as Row, decode);
}

function arrayOf(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) throw bad(`${what} must be an array`);
  return v;
}

function text(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0) throw bad(`${what} must be a non-empty string`);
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
    tables: j.tables.map((raw: unknown, i: number) => {
      if (typeof raw !== "object" || raw === null) throw bad(`tables[${i}] must be an object`);
      const t = raw as Record<string, unknown>;
      return {
        db: text(t.db, `tables[${i}].db`),
        table: text(t.table, `tables[${i}].table`),
        keyColumns: arrayOf(t.keyColumns, `tables[${i}].keyColumns`).map((c, k) => text(c, `tables[${i}].keyColumns[${k}]`)),
        inserts: arrayOf(t.inserts, `tables[${i}].inserts`).map((r) => decodeRow(r, `tables[${i}].inserts[]`)),
        updates: arrayOf(t.updates, `tables[${i}].updates`).map((u) => {
          if (typeof u !== "object" || u === null) throw bad(`tables[${i}].updates[] must be an object`);
          const x = u as { key?: unknown; set?: unknown };
          return { key: decodeRow(x.key, `tables[${i}].updates[].key`) as Key, set: decodeRow(x.set, `tables[${i}].updates[].set`) };
        }),
        deletes: arrayOf(t.deletes, `tables[${i}].deletes`).map((k) => decodeRow(k, `tables[${i}].deletes[]`) as Key)
      };
    })
  };
}
