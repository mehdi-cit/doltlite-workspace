// Independent model of main, ordinary branches and sandboxes: a commit graph of small snapshots and a hand-written
// column-by-column three-way merge. No library code is used here.
//
// Merge rules. Documented (GUIDE 6): cell by cell against the common ancestor; same change on both sides is clean; edit/delete,
// delete/edit and insert/insert (different) conflict; a plan takes whole rows (row > table > default > force = sandbox);
// UNIQUE clashes are constraint violations that no plan fixes; a conflict anywhere blocks every file.
// Not documented, assumed here and confirmed by the runs (a difference would be reported):
//  M1 a row changed and changed back (or deleted and re-inserted identical) counts as unchanged (snapshots are compared);
//  M2 changing a primary key is delete + insert;
//  M3 unmergedCommits / behindSource count the commits reachable from one side only, merge commits included (git "a..b");
//  M4 a merge or sync whose "other" has any commit that "into" lacks adds a merge commit, even when no data changes;
//  M5 an unresolved conflicting row keeps the "into" side while UNIQUE is checked;
//  M6 the merge base is the lowest common ancestor in the commit graph (criss-cross graphs are counted and abandoned).

export const TABLES = {
  ti: { ddl: "CREATE TABLE ti(id INTEGER PRIMARY KEY, a TEXT, b INTEGER, c)", pk: ["id"], cols: { a: "text", b: "int", c: "any" }, keys: [[1], [2], [3], [4]] },
  tt: { ddl: "CREATE TABLE tt(k TEXT PRIMARY KEY, a TEXT, b INTEGER)", pk: ["k"], cols: { a: "text", b: "int" }, keys: [["k1"], ["K1"], [""], ["é x"]] },
  tc: { ddl: "CREATE TABLE tc(k1 INTEGER, k2 TEXT, a TEXT, b INTEGER, PRIMARY KEY(k1, k2)) WITHOUT ROWID", pk: ["k1", "k2"], cols: { a: "text", b: "int" }, keys: [[1, "a"], [1, "b"], [2, "a"], [2, "b"]] },
  tr: { ddl: "CREATE TABLE tr(x TEXT, y INTEGER, a TEXT, c, PRIMARY KEY(x, y))", pk: ["x", "y"], cols: { a: "text", c: "any" }, keys: [["p", 1], ["p", 2], ["q", 1]] },
  tw: { ddl: "CREATE TABLE tw(k TEXT PRIMARY KEY, a TEXT, b INTEGER, c) WITHOUT ROWID", pk: ["k"], cols: { a: "text", b: "int", c: "any" }, keys: [["m"], ["n"], ["o"]] },
  tk: { ddl: "CREATE TABLE tk(id INTEGER PRIMARY KEY)", pk: ["id"], cols: {}, keys: [[1], [2], [3]] },
  tu: { ddl: "CREATE TABLE tu(id INTEGER PRIMARY KEY, u TEXT UNIQUE, v INTEGER)", pk: ["id"], cols: { u: "uni", v: "int" }, keys: [[1], [2], [3], [4]], unique: "u" }
};
export const colsOf = (t) => [...TABLES[t].pk, ...Object.keys(TABLES[t].cols)];
export const keyOf = (t, row) => JSON.stringify(TABLES[t].pk.map((c) => row[c]));
export const sideHash = (seed, text) => { let h = seed >>> 0; for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return (h ^ (h >>> 13)) >>> 0; };

export const clone = structuredClone;
export const emptyData = (tables) => Object.fromEntries(tables.map((t) => [t, new Map()]));
const sameRow = (a, b) => a === b || (a !== undefined && b !== undefined && Object.keys(a).every((k) => a[k] === b[k]));
export const sameTable = (a, b) => a.size === b.size && [...a].every(([k, r]) => sameRow(r, b.get(k)));
export const sameData = (a, b) => Object.keys(a).every((t) => sameTable(a[t], b[t]));
export const rowsOf = (table, map) => [...map.values()].map((r) => JSON.stringify(colsOf(table).map((c) => r[c]))).sort();

export function uniqueBroken(data) {
  return Object.keys(data).filter((t) => {
    const u = TABLES[t].unique; if (!u) return false;
    const v = [...data[t].values()].map((r) => r[u]).filter((x) => x !== null);
    return new Set(v).size !== v.length;
  });
}

/** Apply edits to `data` in place; false (and the caller discards the copy) when SQLite would refuse one. */
export function applyEdits(data, edits) {
  for (const e of edits) {
    const t = data[e.table], key = JSON.stringify(e.key), cur = t.get(key);
    if (e.kind === "ins") { if (cur) return false; t.set(key, clone(e.row)); }
    else if (e.kind === "del") t.delete(key);
    else if (e.kind === "upd") { if (!cur) continue; t.set(key, { ...cur, ...e.set }); }
    else { // rekey
      if (!cur) continue;
      const to = JSON.stringify(e.to); if (to !== key && t.has(to)) return false;
      const row = { ...cur }; TABLES[e.table].pk.forEach((c, i) => { row[c] = e.to[i]; });
      t.delete(key); t.set(to, row);
    }
    if (uniqueBroken({ [e.table]: t }).length) return false;
  }
  return true;
}

export function commit(file, parents, data) { file.commits.push({ parents, data: clone(data) }); return file.commits.length - 1; }
export function reach(file, id) {
  const seen = new Set([id]), todo = [id];
  while (todo.length) for (const p of file.commits[todo.pop()].parents) if (!seen.has(p)) { seen.add(p); todo.push(p); }
  return seen;
}
export const onlyIn = (file, a, b) => { const rb = reach(file, b); return [...reach(file, a)].filter((c) => !rb.has(c)); };
export class CrissCross extends Error {}
export function mergeBase(file, a, b) {
  const rb = reach(file, b), common = [...reach(file, a)].filter((c) => rb.has(c));
  const lowest = common.filter((c) => !common.some((d) => d !== c && reach(file, d).has(c)));
  if (lowest.length !== 1) throw new CrissCross(`merge bases ${lowest}`);
  return lowest[0];
}

/** Three-way merge. `ours` is the branch merged into. Conflicting rows keep ours. */
export function merge3(base, ours, theirs) {
  const merged = clone(ours), conflicts = [];
  for (const table of Object.keys(ours)) {
    const keys = new Set([...base[table].keys(), ...ours[table].keys(), ...theirs[table].keys()]);
    for (const key of [...keys].sort()) {
      const b = base[table].get(key), o = ours[table].get(key), t = theirs[table].get(key);
      if (sameRow(o, t) || sameRow(t, b)) continue;                       // same on both, or only ours changed
      if (sameRow(o, b)) { if (t) merged[table].set(key, clone(t)); else merged[table].delete(key); continue; }
      if (b && o && t) {
        const row = {}; let clash = false;
        for (const c of colsOf(table)) {
          if (o[c] === t[c]) row[c] = o[c];
          else if (o[c] === b[c]) row[c] = t[c];
          else if (t[c] === b[c]) row[c] = o[c];
          else clash = true;
        }
        if (!clash) { merged[table].set(key, row); continue; }
      }
      conflicts.push({ table, key, base: b, ours: o, theirs: t });
    }
  }
  return { merged, conflicts };
}

/** What mergeBack ("back") or syncFromSource ("sync") of workspace `w` would do, per file. */
export function plan(state, w, direction, opts = {}) {
  const sb = state.ws[w];
  return state.files.map((file, f) => {
    const sbHead = sb.files[f].head, srcHead = file.branches[sb.source];
    const into = direction === "back" ? srcHead : sbHead, other = direction === "back" ? sbHead : srcHead;
    if (onlyIn(file, other, into).length === 0) return { skipped: true, conflicts: [], left: [], violations: [] };
    const { merged, conflicts } = merge3(file.commits[mergeBase(file, into, other)].data, file.commits[into].data, file.commits[other].data);
    let violations = uniqueBroken(merged); const provisional = violations.length > 0;
    const left = [];
    const rowPlan = opts.plans?.[f];
    for (const c of conflicts) {
      const choice = rowPlan?.tables?.[c.table];
      let side = typeof choice === "string" ? choice : choice?.rows.find((r) => JSON.stringify(Object.values(r.pk)) === c.key)?.take;
      side ??= rowPlan?.default ?? (opts.force ? "sandbox" : undefined);
      if (side === undefined) { left.push(c); continue; }
      const oursIsSandbox = direction === "sync";
      const row = (side === "sandbox") === oursIsSandbox ? c.ours : c.theirs;
      if (row) merged[c.table].set(c.key, clone(row)); else merged[c.table].delete(c.key);
    }
    if (!provisional) violations = uniqueBroken(merged);
    return { skipped: false, conflicts, left, violations, merged, into, other };
  });
}

export function doMerge(state, w, direction, per) {
  const sb = state.ws[w];
  per.forEach((p, f) => {
    if (p.skipped) return;
    const id = commit(state.files[f], [p.into, p.other], p.merged);
    if (direction === "back") state.files[f].branches[sb.source] = id;
    else { sb.files[f].head = id; sb.files[f].work = clone(p.merged); }
  });
}
