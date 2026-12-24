// H2 helpers: hostile names. Each case is run for every name in NAMES; expectations are written before the run.
import fs from "node:fs";
import path from "node:path";
import { L, raw, assert, same, checkFile, tempDir } from "./lib.mjs";
import { codeOf } from "./h-helpers.mjs";

export const COMMITTER = { name: "Test Drive H2", email: "h2.test-drive@example.invalid" };
export const MARKER = "marker";

/** Names that must be treated as data or refused, never run. Each is a plain JS string. */
export const NAMES = [
  "a'b", 'a"b', "a`b", "[a]", "a;b", "x'; DROP TABLE marker; --", "Robert'); DROP TABLE marker;--", "a--b", "a/*b*/c",
  "emoji-\u{1F642}", "uml\u00fcaut", "rtl\u202eb", "zero\u200bwidth", "nul\u0000byte", "with space", "new\nline", "tab\tstop",
  "%s", "$1", "?", ":name", "@x", "back\\slash", "..", "con", "dots.in.name", "CaSe", "a".repeat(250), "x".repeat(200)
];

/** Tries `fn`; returns "ok" or the documented code it raised. A raise of anything else (a native error with no code, a TypeError) returns "UNDOCUMENTED:<name>". */
export async function outcome(fn) {
  try { await fn(); return "ok"; }
  catch (e) {
    const c = codeOf(e);
    if (c !== "native") return c;
    return `UNDOCUMENTED:${e?.name}:${String(e?.message).slice(0, 120)}`;
  }
}

/** A file with the marker table (one row), the products table and a branch "other"; returns its path. */
export async function h2File(tag) {
  const dir = tempDir(tag);
  const file = path.join(dir, "shop.db");
  await L.createDatabase(file, { schema: `CREATE TABLE ${MARKER}(id INTEGER PRIMARY KEY, note TEXT); CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE log(id INTEGER PRIMARY KEY, v TEXT);`, commitMessage: "schema", committer: COMMITTER });
  raw(file, `INSERT INTO ${MARKER} VALUES (1, 'keep'); INSERT INTO products VALUES (1, 'seed');`, [], { exec: true });
  raw(file, "SELECT dolt_commit('-Am', 'seed')");
  raw(file, "SELECT dolt_branch('other')");
  return { dir, file };
}

/** The state that hostile names must never change: marker row, products, table list, branch list. */
export function guardState(file) {
  return JSON.stringify({
    marker: raw(file, `SELECT * FROM ${MARKER} ORDER BY id`),
    products: raw(file, "SELECT * FROM products ORDER BY id"),
    tables: raw(file, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name),
    branches: raw(file, "SELECT name FROM dolt_branches ORDER BY name").map((r) => r.name),
    tags: raw(file, "SELECT tag_name FROM dolt_tags ORDER BY tag_name").map((r) => r.tag_name)
  });
}
