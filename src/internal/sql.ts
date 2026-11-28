import { LibraryError } from "../errors.js";

/** Quote an identifier: wrap in double quotes and double embedded double quotes (D32). The only way identifiers enter SQL. */
export function quoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) throw new LibraryError("INVALID_ARGUMENT", "An identifier must be a non-empty string.");
  if (name.includes("\0")) throw new LibraryError("INVALID_ARGUMENT", "An identifier must not contain a NUL character.");
  return `"${name.replace(/"/g, '""')}"`;
}

const COMMIT_HASH = /^[0-9a-f]{40}$/;

/** True for a 40-character lowercase hex string (a commit hash). */
export function isCommitHash(value: unknown): value is string {
  return typeof value === "string" && COMMIT_HASH.test(value);
}

/** Validate a numeric pragma value before it is embedded (D32): a non-negative safe integer. */
export function assertNonNegativeInt(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new LibraryError("INVALID_ARGUMENT", `${what} must be a non-negative integer.`);
  }
  return value;
}

/**
 * Skip whitespace, semicolons and comments from position `from` and return the position of the next significant
 * character (or the end of the string). An unterminated block comment runs to the end, as in SQLite.
 */
export function skipTrivia(sql: string, from = 0, semicolons = true): number {
  let i = from;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") {
      i++;
    } else if (semicolons && c === ";") {
      i++;
    } else if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? n : nl + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
    } else {
      break;
    }
  }
  return i;
}

/** The part of `input` after the prepared statement's own text (`sourceSQL`, D34). */
export function remainderAfter(input: string, sourceSQL: string): string {
  return input.startsWith(sourceSQL) ? input.slice(sourceSQL.length) : input.slice(input.indexOf(sourceSQL) + sourceSQL.length);
}

/** True if `rest` holds only whitespace, semicolons and comments, so the input held exactly one statement (D34). */
export function isOnlyTrivia(rest: string): boolean {
  return skipTrivia(rest) >= rest.length;
}
