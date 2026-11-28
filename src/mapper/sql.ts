// OPTIONAL helper: ordered steps to parameterized SQLite statements. The rest of the mapper knows nothing about SQL.
import { MapperError } from "./errors.js";
import type { SqlStatement, Step } from "./types.js";

/** Quote an identifier: wrap in double quotes and double any embedded double quote. */
export function quoteIdentifier(name: string): string {
  if (typeof name !== "string" || name.length === 0 || name.includes("\0")) throw new MapperError("INVALID_VALUE", "An identifier must be a non-empty string without NUL characters.");
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * One statement per step. Identifiers are quoted and every value is a bound parameter, never part of the SQL text. An INSERT lists
 * only the columns the row has, so columns the mapping never wrote keep their defaults; an UPDATE sets only the changed columns.
 */
export function toSql(steps: readonly Step[]): SqlStatement[] {
  return steps.map((s): SqlStatement => {
    const table = quoteIdentifier(s.table);
    if (s.op === "insert") {
      const cols = Object.keys(s.row);
      if (cols.length === 0) throw new MapperError("INVALID_VALUE", `An insert into ${s.table} has no columns.`);
      return { db: s.db, table: s.table, sql: `INSERT INTO ${table} (${cols.map(quoteIdentifier).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, params: cols.map((c) => s.row[c]) };
    }
    const keyCols = Object.keys(s.key);
    if (keyCols.length === 0) throw new MapperError("INVALID_VALUE", `A ${s.op} of ${s.table} has no key.`);
    const where = keyCols.map((c) => `${quoteIdentifier(c)} = ?`).join(" AND ");
    if (s.op === "delete") return { db: s.db, table: s.table, sql: `DELETE FROM ${table} WHERE ${where}`, params: keyCols.map((c) => s.key[c]) };
    const setCols = Object.keys(s.set);
    if (setCols.length === 0) throw new MapperError("INVALID_VALUE", `An update of ${s.table} sets no column.`);
    return {
      db: s.db,
      table: s.table,
      sql: `UPDATE ${table} SET ${setCols.map((c) => `${quoteIdentifier(c)} = ?`).join(", ")} WHERE ${where}`,
      params: [...setCols.map((c) => s.set[c]), ...keyCols.map((c) => s.key[c])]
    };
  });
}
