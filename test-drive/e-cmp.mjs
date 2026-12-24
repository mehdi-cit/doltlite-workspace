// E2: compareRevisions and ws.diff against a full comparison in JavaScript of both sides, read with the bare driver.
// Rules (probed with the bare driver, g-probe): a row is "modified" when any column of the union of both sides differs, a column
// a side lacks counting as NULL; a renamed column keeps its values (columns are matched by their history, not by name); a new
// column with a default counts every row. Rows are matched by primary key. A renamed table may be reported as renamed or removed+added.
import path from "node:path";
import { L, DatabaseSync, tempDir, rng, commitOn, raw } from "./lib.mjs";

export class Differs extends Error {}
const q = (s) => `"${s.replaceAll('"', '""')}"`;
const fail = (m) => { throw new Differs(m); };
const NAMES = ["t1", "T x", "stat", "summary", "order", "é", 'we"ird', "dolt x", "u2", "u3", "u4"];
const TYPES = ["TEXT", "INTEGER", "REAL", "BLOB", ""];
function value(r, type) {
  if (r.chance(0.2)) return null;
  const t = type === "" ? r.pick(TYPES.slice(0, 4)) : type;
  if (t === "TEXT") return r.pick(["", "a", "b", "é", "é", "😀", "x".repeat(r.pick([1, 300, 5000]))]);
  if (t === "INTEGER") return r.pick([0n, 1n, -1n, 9223372036854775807n, -9223372036854775808n, 9007199254740993n, BigInt(r.int(9))]);
  if (t === "REAL") return r.pick([0.5, -1.25, 1e300, 1e-300, r.int(5) + 0.1]);
  return new Uint8Array(r.pick([[], [0], [0, 1, 2], [255, 0, 255], Array(4000).fill(r.int(3))]));
}
const PK = { int: { ddl: ["id INTEGER NOT NULL"], cols: ["id"], key: (r) => [BigInt(r.int(12))] }, text: { ddl: ["k TEXT NOT NULL"], cols: ["k"], key: (r) => [r.pick(["a", "A", "b", "", "é", "z z", "10", "9"])] }, comp: { ddl: ["k1 INTEGER NOT NULL", "k2 TEXT NOT NULL"], cols: ["k1", "k2"], key: (r) => [BigInt(r.int(4)), r.pick(["a", "b", "c"])] } };

/** Everything of one commit, read directly: table -> { cols: {name: lineage}, pk: [names], rows: Map }. */
export function snapshot(target, lineage) {
  const d = new DatabaseSync(target);
  try {
    const all = (sql) => { const s = d.prepare(sql); s.setReadBigInts(true); return s.all(); };
    const out = {};
    for (const { name } of all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
      const info = all(`PRAGMA table_info(${q(name)})`);
      const pk = info.filter((c) => c.pk).sort((a, b) => Number(a.pk - b.pk)).map((c) => c.name);
      const rows = new Map();
      for (const row of all(`SELECT * FROM ${q(name)}`)) rows.set(enc(pk.map((c) => row[c])), { ...row });
      out[name] = { pk, cols: info.map((c) => c.name), rows };
    }
    return out;
  } finally { d.close(); }
}
/** The library's JSON encoding of a value: big integers as decimal strings, blobs as { $base64 }. */
export const json = (v) => (typeof v === "bigint" ? (v <= 9007199254740991n && v >= -9007199254740991n ? Number(v) : String(v)) : v instanceof Uint8Array ? { $base64: Buffer.from(v).toString("base64") } : v);
const enc = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `i${x}` : x instanceof Uint8Array ? `b${Buffer.from(x).toString("hex")}` : x));
const typed = (v) => (v === null || v === undefined ? "n" : `${typeof v}:${enc(v)}`);

/** Expected row differences between two tables. `lin(side, table, col)` names the column's history. */
export function tableDiff(a, b, linA, linB) {
  const colsA = new Map((a?.cols ?? []).map((c) => [linA(c), c])), colsB = new Map((b?.cols ?? []).map((c) => [linB(c), c]));
  const union = [...new Set([...colsA.keys(), ...colsB.keys()])];
  const rows = [];
  for (const key of new Set([...(a?.rows.keys() ?? []), ...(b?.rows.keys() ?? [])])) {
    const x = a?.rows.get(key), y = b?.rows.get(key);
    if (x && y && union.every((l) => typed(x[colsA.get(l)]) === typed(y[colsB.get(l)]))) continue;
    rows.push({ key, type: x && y ? "modified" : x ? "removed" : "added", x, y });
  }
  return { rows, added: rows.filter((r) => r.type === "added").length, removed: rows.filter((r) => r.type === "removed").length, modified: rows.filter((r) => r.type === "modified").length, colsA, colsB };
}
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** One reported row in comparable form: the values under from_<name of the column before> and to_<name after>. */
const expectRow = (row, colsA, colsB) => [row.type, ...[...colsA.values()].map((c) => [`from_${c}`, row.x ? json(row.x[c] ?? null) : null]), ...[...colsB.values()].map((c) => [`to_${c}`, row.y ? json(row.y[c] ?? null) : null])];
const gotRow = (row, colsA, colsB) => [row.diff_type, ...[...colsA.values()].map((c) => [`from_${c}`, has(row, `from_${c}`) ? row[`from_${c}`] : "MISSING"]), ...[...colsB.values()].map((c) => [`to_${c}`, has(row, `to_${c}`) ? row[`to_${c}`] : "MISSING"])];
export const isPhantom = (row, colsA, colsB) => row.diff_type === "modified" && [...new Set([...colsA.keys(), ...colsB.keys()])].every((l) => JSON.stringify(row[`from_${colsA.get(l)}`] ?? null) === JSON.stringify(row[`to_${colsB.get(l)}`] ?? null));
export const sameRows = (got, want, colsA, colsB, what) => {
  const g = got.map((r) => JSON.stringify(gotRow(r, colsA, colsB))).sort(), w = want.map((r) => JSON.stringify(expectRow(r, colsA, colsB))).sort();
  if (g.length !== w.length) fail(`${what}: ${w.length} rows expected, ${g.length} listed`);
  for (let i = 0; i < g.length; i++) if (g[i] !== w[i]) fail(`${what}: row differs\n expected ${w[i].slice(0, 400)}\n actual   ${g[i].slice(0, 400)}`);
};

/** A random schema and random changes. Returns the statements, so a failing case can be replayed. */
export function genSchema(r) {
  const tables = {};
  for (let i = 1 + r.int(3); i > 0; i--) {
    const name = r.pick(NAMES); if (tables[name] || Object.keys(tables).some((n) => n.toLowerCase() === name.toLowerCase())) continue;
    tables[name] = { pk: r.pick(["int", "int", "text", "comp"]), wr: r.chance(0.3), cols: Object.fromEntries(Array.from({ length: 1 + r.int(3) }, (_, j) => [`c${j}`, r.pick(TYPES)])) };
  }
  return tables;
}
export const createSql = (name, t) => `CREATE TABLE ${q(name)}(${[...PK[t.pk].ddl, ...Object.entries(t.cols).map(([c, ty]) => `${c} ${ty}`)].join(", ")}, PRIMARY KEY(${PK[t.pk].cols})) ${t.wr ? "WITHOUT ROWID" : ""}`;
const lit = (v) => (v === null ? "NULL" : typeof v === "bigint" ? (v === -9223372036854775808n ? "(-9223372036854775807-1)" : String(v)) : typeof v === "number" ? (Number.isInteger(v) ? v.toFixed(1) : String(v)) : v instanceof Uint8Array ? `x'${Buffer.from(v).toString("hex")}'` : `'${v.replaceAll("'", "''")}'`);
export const insertSql = (r, name, t, key = PK[t.pk].key(r)) => `INSERT OR REPLACE INTO ${q(name)}(${[...PK[t.pk].cols, ...Object.keys(t.cols)]}) VALUES (${[...key, ...Object.values(t.cols).map((ty) => value(r, ty))].map(lit)})`;

/** Mutate the schema description `tables` and return SQL. New names are never reused. `lin` maps "table.col" to the history id. */
export function mutate(r, tables, lin, counter, schemaRate) {
  const names = Object.keys(tables), x = r.next();
  if (names.length === 0 || (x < schemaRate * 0.15 && names.length < 5)) {
    const name = `n${++counter.n}`, t = { pk: r.pick(["int", "text", "comp"]), wr: r.chance(0.3), cols: { c0: r.pick(TYPES) } };
    tables[name] = t; return [createSql(name, t), ...(r.chance(0.8) ? [insertSql(r, name, t)] : [])];
  }
  const name = r.pick(names), t = tables[name], cols = Object.keys(t.cols);
  if (x < schemaRate) {
    const kind = r.pick(["add", "adddef", "drop", "rencol", "droptab", "rentab", "repk", "index", "view"]);
    if (kind === "add" || kind === "adddef") { const c = `a${++counter.n}`, ty = r.pick(TYPES); t.cols[c] = ty; return [`ALTER TABLE ${q(name)} ADD COLUMN ${c} ${ty}${kind === "adddef" ? " DEFAULT 7" : ""}`]; }
    if (kind === "drop" && counter.mode === "drop" && cols.length > 1) { const c = r.pick(cols); delete t.cols[c]; return [`DROP VIEW IF EXISTS v`, `DROP INDEX IF EXISTS ${q("ix_" + name)}`, `ALTER TABLE ${q(name)} DROP COLUMN ${c}`]; }
    if (kind === "rencol" && counter.mode === "rename") { const c = r.pick(cols), d = `r${++counter.n}`; t.cols[d] = t.cols[c]; delete t.cols[c]; lin.set(d, lin.get(c) ?? c); return [`ALTER TABLE ${q(name)} RENAME COLUMN ${c} TO ${d}`]; }
    if (kind === "droptab") { delete tables[name]; return [`DROP VIEW IF EXISTS v`, `DROP TABLE ${q(name)}`]; }
    if (kind === "rentab") { const d = `m${++counter.n}`; tables[d] = t; delete tables[name]; return [`DROP VIEW IF EXISTS v`, `DROP INDEX IF EXISTS ${q("ix_" + name)}`, `ALTER TABLE ${q(name)} RENAME TO ${d}`]; }
    if (kind === "index") return [`CREATE INDEX IF NOT EXISTS ${q("ix_" + name)} ON ${q(name)}(${r.pick(cols)})`];
    if (kind === "view") return [`DROP VIEW IF EXISTS v`, `CREATE VIEW v AS SELECT * FROM ${q(name)}`];
    if (kind === "repk") { // rebuild with another primary key shape; values of the old key columns are kept where possible
      const pk = t.pk === "int" ? "comp" : "int", tmp = `z${++counter.n}`, nt = { ...t, pk }; tables[name] = nt;
      const sel = pk === "comp" ? `id, 'a'` : `rowid_`;
      const from = pk === "comp" ? `SELECT ${sel}, ${cols} FROM ${q(name)}` : `SELECT row_number() OVER (ORDER BY ${PK[t.pk].cols}), ${cols} FROM ${q(name)}`;
      return [`DROP VIEW IF EXISTS v`, `DROP INDEX IF EXISTS ${q("ix_" + name)}`, createSql(tmp, nt), `INSERT INTO ${tmp} ${from}`, `DROP TABLE ${q(name)}`, `ALTER TABLE ${tmp} RENAME TO ${q(name)}`];
    }
    return [insertSql(r, name, t)];
  }
  const rows = x < schemaRate + (1 - schemaRate) * 0.45 ? "ins" : x < schemaRate + (1 - schemaRate) * 0.65 ? "del" : "upd";
  if (rows === "ins") return Array.from({ length: 1 + r.int(5) }, () => insertSql(r, name, t));
  const where = `(${PK[t.pk].cols}) IN (SELECT ${PK[t.pk].cols} FROM ${q(name)} ORDER BY ${PK[t.pk].cols} LIMIT ${1 + r.int(3)} OFFSET ${r.int(5)})`;
  if (rows === "del") return [`DELETE FROM ${q(name)} WHERE ${where}`];
  const c = r.pick(cols); return [`UPDATE ${q(name)} SET ${c} = ${lit(value(r, t.cols[c]))} WHERE ${where}`];
}

function apply(file, branch, sql) { try { commitOn(file, branch, sql.join(";\n")); return true; } catch (e) { if (!/nothing to commit/.test(e.message)) throw new Error(`setup: ${e.message}\n${sql.join(";\n").slice(0, 600)}`); return false; } }

/** Check one comparison `before`..`after` of the file. */
export async function checkCompare(file, before, after, linOf, r, stats, sabotage) {
  const a = snapshot(`${file}@${before}`), b = snapshot(`${file}@${after}`);
  const T = (m) => process.env.TRACE && process.stderr.write(m + "\n"); T("snapshots ok");
  if (sabotage) Object.values(b)[0]?.rows.set("sabotage", {});
  let c;
  try { c = await L.compareRevisions(file, before, after, { includeRows: true, limit: 100000 }); }
  catch (e) { if (/could not be matched/.test(e.message)) { stats.couldNotBeMatched = (stats.couldNotBeMatched ?? 0) + 1; return; } throw e; } // issue E-5
  stats.comparisons++; T("compareRevisions ok " + JSON.stringify(c.tables.map((t) => [t.name, t.change, t.primaryKeyChanged, t.rows?.length])));
  const seen = new Set();
  for (const t of c.tables) {
    const oldName = t.change === "added" ? undefined : t.previousName ?? t.name, newName = t.change === "removed" ? undefined : t.name;
    if (oldName !== undefined) { if (!a[oldName]) fail(`table ${oldName} reported ${t.change} but not in before`); seen.add("a" + oldName); }
    if (newName !== undefined) { if (!b[newName]) fail(`table ${newName} reported ${t.change} but not in after`); seen.add("b" + newName); }
    const x = a[oldName], y = b[newName];
    const d = tableDiff(x, y, linOf, linOf);
    const what = `${t.change} ${t.name}${t.previousName ? ` (was ${t.previousName})` : ""} pkChanged=${!!t.primaryKeyChanged}`;
    const got = { added: t.rowsAdded, removed: t.rowsRemoved, modified: t.rowsModified };
    const phantoms = x && y && enc(x.cols) !== enc(y.cols) && Array.isArray(t.rows) ? t.rows.filter((row) => isPhantom(row, d.colsA, d.colsB)) : [];
    if (phantoms.length) { stats.phantomRows = (stats.phantomRows ?? 0) + phantoms.length; got.modified -= phantoms.length; }
    const pkChanged = x && y && enc(x.pk) !== enc(y.pk);
    stats.tables++; stats[t.change] = (stats[t.change] ?? 0) + 1;
    if (pkChanged) {
      stats.pkChanged = (stats.pkChanged ?? 0) + 1;
      if (!t.primaryKeyChanged) fail(`${what}: primary key changed from ${x.pk} to ${y.pk} but primaryKeyChanged is not set; counts ${JSON.stringify(got)}`);
      if (y.rows.size - got.added !== x.rows.size - got.removed) fail(`${what}: counts ${JSON.stringify(got)} do not explain ${x.rows.size} -> ${y.rows.size} rows`);
    } else {
      if (t.primaryKeyChanged) fail(`${what}: primaryKeyChanged set but the key is the same`);
      if (t.rowsUnavailable === true && x && y && enc(x.cols) !== enc(y.cols) && got.modified > d.modified) got.modified = d.modified; // phantom rows that cannot be listed (issue E-3)
      // columns that differ between the sides are compared by position, not by name: changed rows are not counted (issue E-7)
      if (x && y && enc(x.cols) !== enc(y.cols) && got.added === d.added && got.removed === d.removed && got.modified < d.modified) { stats.positionalUndercount = (stats.positionalUndercount ?? 0) + 1; continue; }
      if (got.added !== d.added || got.removed !== d.removed || got.modified !== d.modified) fail(`${what}: counts expected ${JSON.stringify({ added: d.added, removed: d.removed, modified: d.modified })} actual ${JSON.stringify(got)}; columns ${x?.cols} -> ${y?.cols}`);
    }
    if (t.rowsUnavailable) { stats.unavailable = (stats.unavailable ?? 0) + 1; if (![t.name, t.previousName ?? ""].some((n) => ["stat", "summary"].includes(n.toLowerCase()))) fail(`${what}: rowsUnavailable`); continue; } // documented, also after such a table was renamed (E-7)
    if (!Array.isArray(t.rows)) fail(`${what}: no rows`);
    if (!pkChanged) { sameRows(t.rows.filter((row) => !phantoms.includes(row)), d.rows, d.colsA, d.colsB, what); stats.rows += t.rows.length; }
    else if (t.rows.length !== got.added + got.removed + got.modified) fail(`${what}: ${t.rows.length} rows listed for counts ${JSON.stringify(got)}`);
    // paging: pages of a random size make up the same list
    if (t.rows.length > 1) {
      const size = 1 + r.int(4), pages = [];
      for (let off = 0; off < t.rows.length + size; off += size) pages.push(...((await L.compareRevisions(file, before, after, { includeRows: true, limit: size, offset: off, tables: [t.name] })).tables[0]?.rows ?? []));
      if (JSON.stringify(pages) !== JSON.stringify(t.rows)) fail(`${what}: pages of ${size} differ from the full list (${pages.length} vs ${t.rows.length})`);
    }
  }
  // every table that differs must be listed
  for (const [side, snap, other] of [["a", a, b], ["b", b, a]]) for (const name of Object.keys(snap)) {
    if (seen.has(side + name)) continue;
    const y = other[name];
    if (!y) fail(`table ${name} exists only ${side === "a" ? "before" : "after"} but is not listed: ${JSON.stringify(c.tables.map((t) => [t.name, t.change, t.previousName]))}`);
    const d = tableDiff(snap[name], y, linOf, linOf);
    if (d.rows.length || enc(snap[name].cols) !== enc(y.cols) || enc(snap[name].pk) !== enc(y.pk)) fail(`table ${name} differs but is not listed (${d.rows.length} rows)`);
  }
  if (c.identical !== (c.tables.length === 0 && c.schema.length === 0)) fail("identical flag");
  // swapping the sides swaps the result
  let s;
  try { s = await L.compareRevisions(file, after, before, { includeRows: true, limit: 100000 }); }
  catch (e) { if (/could not be matched/.test(e.message)) { stats.couldNotBeMatched = (stats.couldNotBeMatched ?? 0) + 1; return; } throw e; }
  const flip = { added: "removed", removed: "added", modified: "modified", renamed: "renamed" };
  const view = (t, swap) => [swap ? t.previousName ?? t.name : t.name, swap && t.previousName ? t.name : t.previousName ?? null, swap ? flip[t.change] : t.change, swap ? t.rowsRemoved : t.rowsAdded, swap ? t.rowsAdded : t.rowsRemoved, t.rowsModified, t.schemaChanged, !!t.primaryKeyChanged];
  const l = c.tables.map((t) => JSON.stringify(view(t, false))).sort(), m = s.tables.map((t) => JSON.stringify(view(t, true))).sort();
  if (l.join() !== m.join()) fail(`swap: ${l} vs swapped ${m}`);
  const ss = (list, swap) => list.map((x) => JSON.stringify([x.kind, swap ? (x.change === "renamed" ? "?" : x.name) : x.change === "renamed" ? "?" : x.name, swap ? flip[x.change] : x.change, swap ? x.after : x.before, swap ? x.before : x.after])).sort();
  if (ss(c.schema, false).join() !== ss(s.schema, true).join()) fail(`swap schema: ${ss(c.schema, false)} vs ${ss(s.schema, true)}`);
}

/** ws.diff: merge base (= where the sandbox was made) to the sandbox head, and HEAD to WORKING. */
async function checkWsDiff(file, ws, base, head, working, linOf, stats) {
  const crashes = false; // issue E-1 (tables named stat or summary with includeUncommitted) is fixed: nothing is left out any more
  const entries = (await ws.diff({ includeRows: true, includeUncommitted: !crashes, limit: 100000 }))[0].tables;
  for (const [uncommitted, a, b] of crashes ? [[false, base, head]] : [[false, base, head], [true, head, working]]) {
    const list = entries.filter((e) => !!e.uncommitted === uncommitted), seen = new Set();
    for (const e of list) {
      const label = `ws.diff ${uncommitted ? "uncommitted " : ""}${e.diffType} ${e.name}`;
      if (e.name === "dolt_schemas") { stats.wsListsDoltSchemas = (stats.wsListsDoltSchemas ?? 0) + 1; continue; }
      let x = a[e.name], y = b[e.name];
      if (!x && y && e.diffType === "renamed") x = Object.entries(a).find(([n]) => !b[n])?.[1];
      if (!x && !y) fail(`${label}: unknown table`);
      seen.add(e.name);
      stats.wsTables++;
      if (process.env.DUMP === e.name) process.stderr.write(JSON.stringify({ uncommitted, stat: e.stat, rows: e.rows, base: [...(x?.rows.values() ?? [])], head: [...(y?.rows.values() ?? [])] }, (_k, v) => (typeof v === "bigint" ? String(v) : /commit/.test(_k) ? undefined : v)).slice(0, 3000) + "\n");
      if (e.primaryKeyChanged) continue;
      const noRows = e.rowsUnavailable === true && e.rows === undefined; // before the filter below gives e.rows a value
      const d = tableDiff(x, y, linOf, linOf);
      const got = e.stat === undefined ? undefined : { added: e.stat.rows_added, removed: e.stat.rows_deleted, modified: e.stat.rows_modified };
      const want = { added: d.added, removed: d.removed, modified: d.modified };
      // after a column change the driver also counts and lists rows whose values are the same (issue E-3): keep only real ones
      if (x && y && enc(x.cols) !== enc(y.cols) && got) {
        const common = [...x.rows.keys()].filter((k) => y.rows.has(k)).length;
        if (got.modified >= want.modified && got.modified <= common) { stats.phantomRows = (stats.phantomRows ?? 0) + got.modified - want.modified; got.modified = want.modified; }
        const real = new Set(d.rows.map((row) => JSON.stringify(x.pk.map((c) => json((row.y ?? row.x)[c])))));
        e.rows = (e.rows ?? []).filter((row) => real.has(JSON.stringify(x.pk.map((c) => row[`to_${c}`] ?? row[`from_${c}`]))));
      }
      if (e.diffType !== "renamed" && JSON.stringify(got ?? { added: 0, removed: 0, modified: 0 }) !== JSON.stringify(want)) fail(`${label}: stat expected ${JSON.stringify(want)} actual ${JSON.stringify(got)}; columns ${x?.cols} -> ${y?.cols}`);
      if (["stat", "summary"].includes(e.name.toLowerCase())) { stats.wsShadowed = (stats.wsShadowed ?? 0) + 1; if (!noRows) fail(`${label}: rowsUnavailable expected for a table named ${e.name}`); continue; } // documented since k-5
      if (e.diffType === "renamed") continue;
      // columns of the newer side must be there; columns that only the older side has are noted, not required
      let colsB = d.colsB, colsA = new Map([...d.colsA].filter(([l]) => !y || colsB.has(l)));
      const now = uncommitted ? undefined : working[e.name];
      // committed rows must have the committed columns, also those the uncommitted state no longer has (issue E-6, fixed): checked below
      if (now && (e.rows ?? []).length && [...colsB.keys(), ...colsA.keys()].some((l) => !new Set(now.cols.map(linOf)).has(l))) stats.wsCommittedColumnsGoneInWorking = (stats.wsCommittedColumnsGoneInWorking ?? 0) + 1;
      if (y && [...d.colsA.keys()].some((l) => !colsB.has(l)) && (e.rows ?? []).length) stats.wsRowsHideDroppedColumns = (stats.wsRowsHideDroppedColumns ?? 0) + 1;
      const renamed = [...colsA].some(([l, c]) => colsB.get(l) !== undefined && colsB.get(l) !== c);
      if (renamed) { stats.wsRenamedColumnSkipped = (stats.wsRenamedColumnSkipped ?? 0) + 1; if ((e.rows ?? []).length !== d.rows.length) fail(`${label}: ${d.rows.length} rows expected, ${e.rows?.length}`); continue; }
      if (e.diffType === "dropped" && (e.rows ?? []).some((row) => [...d.colsA.values()].some((c) => !has(row, `from_${c}`)))) { stats.wsDroppedTableRowsMissColumns = (stats.wsDroppedTableRowsMissColumns ?? 0) + 1; if (e.rows.length !== d.rows.length) fail(`${label}: ${d.rows.length} rows expected, ${e.rows.length}`); continue; } // issue E-4
      if (x && y && enc(x.cols) !== enc(y.cols) && (e.rows ?? []).length < d.rows.length) { stats.positionalUndercount = (stats.positionalUndercount ?? 0) + 1; continue; } // issue E-7
      sameRows(e.rows ?? [], d.rows, y ? colsA : d.colsA, y ? colsB : new Map(), label);
    }
    for (const n of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (seen.has(n) || list.some((e) => e.diffType === "renamed")) continue;
      const x = a[n], y = b[n];
      if (!x || !y || tableDiff(x, y, linOf, linOf).rows.length || enc(x.cols) !== enc(y.cols)) fail(`ws.diff ${uncommitted ? "uncommitted" : ""}: table ${n} differs but is not listed: ${JSON.stringify(list.map((e) => [e.name, e.diffType]))}`);
    }
  }
}

/** One case: random schema, three branches, a workspace; `schemaRate` = share of schema changes. */
export async function cmpCase(seed, schemaRate, stats, log = [], sabotage = false) {
  const r = rng(seed), file = path.join(tempDir("cmp"), "c.db");
  const tables = genSchema(r), lin = new Map(), counter = { n: 0, mode: seed % 2 ? "drop" : "rename" };
  const linOf = (c) => lin.get(c) ?? c;
  const init = [];
  for (const [n, t] of Object.entries(tables)) { init.push(createSql(n, t)); for (let i = r.int(9); i > 0; i--) init.push(insertSql(r, n, t)); }
  await L.createDatabase(file, { schema: init.join(";\n") }); log.push(["init", init]);
  const descs = { main: tables };
  for (const b of ["a", "b"]) { await L.createBranch(file, b, { from: "main" }); descs[b] = structuredClone(tables); }
  const commits = [raw(file, "SELECT dolt_hashof('main') AS h")[0].h];
  for (let i = 3 + r.int(10); i > 0; i--) {
    const b = r.pick(["main", "a", "b"]), sql = mutate(r, descs[b], lin, counter, schemaRate);
    log.push([b, sql]);
    if (apply(file, b, sql)) commits.push(raw(file, `SELECT dolt_hashof('${b}') AS h`)[0].h);
  }
  for (let i = 0; i < 4; i++) {
    const x = r.pick(["main", "a", "b", ...commits]), y = r.pick(["a", "b", "main", ...commits]);
    process.env.TRACE && process.stderr.write(`compare ${x} ${y}\n`);
    try { await checkCompare(file, x, y, linOf, r, stats, sabotage); } catch (e) { e.pair = [x, y]; throw e; }
  }
  // ws.diff
  const source = r.pick(["main", "a", "b"]);
  const ws = new L.Workspace({ defaultSourceBranch: source });
  try {
    await ws.attachInstance("d", file);
    const base = snapshot(`${file}@${source}`), desc = structuredClone(descs[source]);
    const edit = async () => { const sql = mutate(r, desc, lin, counter, schemaRate); log.push(["sandbox", sql]); try { await ws.executeBatch("d", sql.map((s) => ({ sql: s }))); } catch (e) { if (e.code) { stats.sandboxRefused = (stats.sandboxRefused ?? 0) + 1; return false; } throw e; } return true; };
    let ok = true;
    for (let i = 1 + r.int(5); i > 0 && ok; i--) ok = await edit();
    const T = (m) => process.env.TRACE && process.stderr.write(m + "\n");
    T("save"); await ws.saveWork("s"); T("colleague");
    apply(file, source, mutate(r, structuredClone(descs[source]), lin, counter, 0)); // a colleague: must not appear
    const sb = `${file}@${ws.sandboxBranchName}`, head = snapshot(sb);
    for (let i = r.int(3); i > 0 && ok; i--) ok = await edit();
    T("wsdiff"); if (ok) { await checkWsDiff(file, ws, base, head, snapshot(sb), linOf, stats); stats.wsCases = (stats.wsCases ?? 0) + 1; }
  } finally { await ws.destroy({ discard: true }); }
}
export const newStats = () => ({ cases: 0, comparisons: 0, tables: 0, rows: 0, wsTables: 0 });

if (process.argv[1].endsWith("e-cmp.mjs")) {
  const [from, to, rate] = process.argv.slice(2);
  const stats = newStats(), found = new Map();
  for (let seed = Number(from); seed < Number(to); seed++) {
    try { await cmpCase(seed, Number(rate), stats); stats.cases++; }
    catch (e) { const sig = String(e.message).split("\n")[0].replace(/\d+/g, "").slice(0, 70); const f = found.get(sig) ?? { n: 0, seeds: [], message: String(e.message).slice(0, 900), pair: e.pair }; f.n++; f.seeds.push(seed); found.set(sig, f); }
  }
  console.log(JSON.stringify(stats));
  for (const f of found.values()) console.log(`--- ${f.n}x seeds ${f.seeds.slice(0, 8)} pair ${f.pair}\n${f.message}`);
  process.exit(0);
}
