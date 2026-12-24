import { LibraryError } from "../errors.js";

/**
 * Refuse an options argument that is not a plain object or has a name the call does not know. A misspelled option would otherwise be
 * ignored without a word: `mergeBack({ validat: rule })` would merge without the rule.
 */
export function checkOptionNames(options: unknown, allowed: readonly string[], what = "options"): void {
  if (options === undefined) return;
  if (typeof options !== "object" || options === null || Array.isArray(options)) throw new LibraryError("INVALID_ARGUMENT", `${what} must be an object.`);
  const unknown = Object.keys(options).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw new LibraryError("INVALID_ARGUMENT", `${what} has unknown name(s): ${unknown.map((k) => JSON.stringify(k.slice(0, 60))).join(", ")}. Known: ${allowed.join(", ")}.`);
  }
}

/** A `tables` filter: undefined, or a list of names. A single string would otherwise look like "nothing changed". */
export function checkTableList(tables: unknown): void {
  if (tables !== undefined && !(Array.isArray(tables) && tables.every((t) => typeof t === "string"))) throw new LibraryError("INVALID_ARGUMENT", "tables must be an array of table names.");
}
