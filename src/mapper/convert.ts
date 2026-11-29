// Value converters and the field() shorthand. A converter is a plain pair of functions: any application type can have one.
import { MapperError } from "./errors.js";
import type { Converter, FieldSpec } from "./types.js";

/** Build a converter: `read` turns a column value into a property value, `write` turns it back. */
export function converter<A, B = unknown>(read: (value: unknown) => A, write: (value: A) => B): Converter<A, B> {
  return { read, write };
}

/** Declare a field: the column it maps to and an optional converter. `fields: { price: field("price_cents", myMoney) }` */
export function field(column: string, conv?: Converter<any, any>): FieldSpec {
  return conv === undefined ? { column } : { column, converter: conv };
}

/** Let null through unchanged around another converter. */
export function nullable<A, B>(conv: Converter<A, B>): Converter<A | null, B | null> {
  return { read: (v) => (v === null || v === undefined ? null : conv.read(v)), write: (v) => (v === null ? null : conv.write(v)) };
}

/** 0 and 1 (also 0n, 1n, true, false) to boolean and back. */
export const boolean01: Converter<boolean, number> = {
  read: (v) => {
    if (v === 1 || v === 1n || v === true) return true;
    if (v === 0 || v === 0n || v === false) return false;
    throw new MapperError("INVALID_VALUE", `Expected 0 or 1 for a boolean column, got ${String(v)}.`);
  },
  write: (b) => (b ? 1 : 0)
};

/** ISO 8601 text (as `Date.toISOString()` writes it) to Date and back. */
/** SQLite's own date-time text (`datetime()`, `CURRENT_TIMESTAMP`): no zone, which SQLite means as UTC. */
const SQLITE_DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

export const isoDate: Converter<Date, string> = {
  read: (v) => {
    // zone-less date-time text is UTC, as in SQLite; JavaScript would read it as local time (ISSUE X-2)
    const text = String(v);
    const m = SQLITE_DATETIME.exec(text);
    const d = new Date(m === null ? text : `${m[1] as string}T${m[2] as string}Z`);
    if (Number.isNaN(d.getTime())) throw new MapperError("INVALID_VALUE", `Not a date: ${String(v)}.`);
    return d;
  },
  write: (d) => d.toISOString()
};

/** JSON text to a value and back. */
export const jsonText: Converter<unknown, string> = {
  read: (v) => {
    try { return JSON.parse(String(v)); } catch { throw new MapperError("INVALID_VALUE", "Column does not hold valid JSON text."); }
  },
  write: (value) => JSON.stringify(value)
};

/** Text restricted to a set of values (a string union, a TypeScript enum with string values). */
export function enumOf<T extends string>(values: readonly T[]): Converter<T, string> {
  const allowed = new Set<string>(values);
  const check = (v: unknown): T => {
    if (typeof v !== "string" || !allowed.has(v)) throw new MapperError("INVALID_VALUE", `"${String(v)}" is not one of: ${values.join(", ")}.`);
    return v as T;
  };
  return { read: check, write: check };
}

/** Integers kept exact: a column value of any integer type to `bigint` and back to the smallest exact type (number when safe). */
export const exactInteger: Converter<bigint, number | bigint> = {
  read: (v) => {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
    throw new MapperError("INVALID_VALUE", `Not an integer: ${String(v)}.`);
  },
  write: (b) => (b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : b)
};

/** A BLOB column: a private copy of the bytes in both directions. */
export const bytes: Converter<Uint8Array, Uint8Array> = {
  read: (v) => {
    if (!(v instanceof Uint8Array)) throw new MapperError("INVALID_VALUE", "Expected a BLOB (Uint8Array).");
    return new Uint8Array(v);
  },
  write: (b) => new Uint8Array(b)
};
