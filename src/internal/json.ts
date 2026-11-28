/**
 * JSON encoding for user values (D31): bigint -> decimal string, Uint8Array -> { "$base64": "..." }.
 * Everything else is unchanged; arrays and plain objects are encoded recursively.
 */
export function toJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return { $base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toJsonValue(v);
    return out;
  }
  return value;
}

/** Native-row normalization (D31): a bigint within the safe range becomes a number; larger ones stay bigint. */
export function normalizeInteger(value: unknown): unknown {
  if (typeof value === "bigint" && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  return value;
}

/** Normalize every cell of a row object (read with big-int mode on). */
export function normalizeRow<T>(row: T): T {
  if (typeof row !== "object" || row === null) return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeInteger(v);
  return out as T;
}

/** lastInsertRowid / changes for ExecuteResult: number when safe, otherwise a decimal string (D31). */
export function integerToResult(value: number | bigint): number | string {
  const n = normalizeInteger(typeof value === "bigint" ? value : BigInt(value));
  return typeof n === "bigint" ? n.toString() : n === undefined ? 0 : (n as number);
}
