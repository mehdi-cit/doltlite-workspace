// Helpers of section F (tester T3). Built on lib.mjs, which is not changed.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { L, raw, commitOn, same } from "./lib.mjs";

export const COMMITTER = { name: "F Tester", email: "f-tester@example.invalid" };
export const PRODUCTS = "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL);";

const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");

/** Exact read with the bare driver. lib raw() turns big integers into doubles, so integers here are read as bigint. */
export function exact(target, sql, params = []) {
  const d = new DatabaseSync(target);
  try {
    d.exec("PRAGMA busy_timeout = 10000");
    const st = d.prepare(sql);
    st.setReadBigInts(true);
    return st.all(...params);
  } finally { d.close(); }
}
/** Integers that fit in a double become numbers, so that plain expectations can be written. */
export function plainRows(rows) {
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" && v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v])));
}
export const codeOf = (e) => (e instanceof L.LibraryError ? e.code : (e?.code ?? "NONE"));

/** The call must throw a LibraryError (or WorkspaceOperationError) with this code. */
export async function expectCode(fn, code, msg) {
  let got;
  try { await fn(); } catch (e) { got = e; }
  if (!got) throw new Error(`CHECK FAILED: ${msg}: no error, expected ${code}`);
  if (codeOf(got) !== code) throw new Error(`CHECK FAILED: ${msg}: expected code ${code}, got ${codeOf(got)}: ${String(got.message).slice(0, 300)}`);
  return got;
}
/** Control: a wrong expectation must make the check fail. Records the note "control". */
export function control(note, id, label, actual, wrong) {
  let failed = false, msg = "";
  try { same(actual, wrong, label); } catch (e) { failed = true; msg = String(e.message).split("\n")[0]; }
  if (!failed) throw new Error(`CHECK FAILED: control ${id} (${label}) did not fail with a wrong expectation`);
  note("control", `${id} ${label}: wrong expectation made the check FAIL as it must: ${msg.slice(0, 200)}`);
}
export const pad = (n) => String(n).padStart(2, "0");
export const branchNames = (file) => raw(file, "SELECT name FROM dolt_branches ORDER BY name").map((r) => r.name);
export function insertSql(rows) { return `INSERT INTO products (id, name, price_cents) VALUES ${rows.map((r) => `(${r[0]}, '${r[1]}', ${r[2]})`).join(", ")}`; }
export const asObj = (rows) => rows.map((r) => ({ id: r[0], name: r[1], price_cents: r[2] }));
export const productsOn = (target) => plainRows(exact(target, "SELECT id, name, price_cents FROM products ORDER BY id"));
export async function setupDb(dir, name, schema = PRODUCTS) {
  const file = path.join(dir, name);
  await L.createDatabase(file, { schema, commitMessage: "schema v1", committer: COMMITTER });
  return file;
}
export { commitOn, raw, L, same };
