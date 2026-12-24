// Helpers of section H (test drive). Independent reads with the bare driver only (lib.raw); never the library under test.
import { raw, same } from "./lib.mjs";

/** Ordinary branches (not sandboxes with the given prefixes), their heads, their content, and the tags. */
export function ordinarySnapshot(file, { skipPrefixes = ["ws-h1agt", "ws-h2agt", "ws-h3agt", "ws-h4agt", "ws-h5agt"] } = {}) {
  const out = { branches: {}, tags: [] };
  for (const { name, hash } of raw(file, "SELECT name, hash FROM dolt_branches ORDER BY name")) {
    if (skipPrefixes.includes(name)) continue;
    out.branches[name] = { hash, tables: dumpTables(`${file}@${name}`) };
  }
  out.tags = raw(file, "SELECT tag_name FROM dolt_tags ORDER BY tag_name").map((r) => r.tag_name);
  return out;
}

/** Every user table of one branch, every row, in a fixed order. */
export function dumpTables(target) {
  const tables = {};
  for (const { name } of raw(target, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'dolt%' ORDER BY name")) {
    tables[name] = raw(target, `SELECT * FROM "${name.replace(/"/g, '""')}" ORDER BY 1`);
  }
  return tables;
}

/** Throws (CHECK FAILED) unless the two snapshots are equal. `what` names the step. */
export function sameSnapshot(a, b, what) { same(b, a, `${what}: ordinary branches or tags changed`); }

/** The codes a LibraryError can carry, or "native" for a native DoltLite error (any error that is not a LibraryError). */
export function codeOf(error) {
  if (error && error.code && typeof error.code === "string" && error.name === "LibraryError") return error.code;
  if (error && error.name === "WorkspaceOperationError") return "WORKSPACE_OPERATION_ERROR";
  return "native";
}
