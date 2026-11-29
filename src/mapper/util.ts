// Small pure helpers shared by the mapper's modules.
import type { Key, Row, RowTarget } from "./types.js";

export function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array;
}

/** A JSON-stable form of a value, so keys compare the same whatever the integer type or key order. */
function stable(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : { $bigint: v.toString() };
  // an integer number beyond the safe range gets the same form as the bigint of the same value (ISSUE X-5)
  if (typeof v === "number" && Number.isInteger(v) && !Number.isSafeInteger(v)) return { $bigint: BigInt(v).toString() };
  if (isBytes(v)) return { $hex: Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("") };
  if (v instanceof Date) return { $date: v.toISOString() };
  return v === undefined ? null : v;
}

/** A canonical string for a key: columns sorted, values stable. */
export function keyString(key: Key): string {
  const cols = Object.keys(key).sort();
  return JSON.stringify(cols.map((c) => [c, stable(key[c])]));
}

export function rowId(rt: { target: { db: string; table: string }; key: Key }): string {
  return `${rt.target.db}|${rt.target.table}|${keyString(rt.key)}`;
}

export function pick(row: Row, columns: readonly string[]): Key {
  const out: Key = {};
  for (const c of columns) out[c] = row[c];
  return out;
}

export function hasUnset(key: Key): boolean {
  // NaN is no key: SQLite would store it as NULL (ISSUE X-3)
  return Object.values(key).some((v) => v === undefined || v === null || (typeof v === "number" && Number.isNaN(v)));
}

/** Equality for column values: numbers and bigints compare by value, byte arrays by content, dates by time. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (isBytes(a) && isBytes(b)) return a.length === b.length && a.every((x, i) => x === b[i]);
  if ((typeof a === "bigint" && typeof b === "number") || (typeof a === "number" && typeof b === "bigint")) {
    const n = typeof a === "number" ? a : (b as number);
    return Number.isInteger(n) && BigInt(a as bigint | number) === BigInt(b as bigint | number); // 1.5 is never a bigint (ISSUE X-4)
  }
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return false;
}

export function rowsEqual(a: Row, b: Row): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => k in b && valuesEqual(a[k], b[k]));
}

export function cloneValue<T>(v: T): T {
  return isBytes(v) ? (new Uint8Array(v) as T) : v;
}

export function cloneRow(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) if (v !== undefined) out[k] = cloneValue(v);
  return out;
}

export function cloneTarget(rt: RowTarget): RowTarget {
  const key: Key = {};
  for (const [k, v] of Object.entries(rt.key)) key[k] = cloneValue(v);
  return { target: { db: rt.target.db, table: rt.target.table }, key, row: cloneRow(rt.row) };
}

/** Stable order of two strings (not locale dependent). */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
