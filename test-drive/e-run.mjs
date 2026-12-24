// Drives the library and the model with the same operations and compares after every step (E1, E4, E3).
import path from "node:path";
import { L, tempDir, rng, raw, commitOn, checkFile } from "./lib.mjs";
import { TABLES, colsOf, keyOf, clone, emptyData, rowsOf, sameData, sameTable, applyEdits, commit, onlyIn, plan, doMerge, CrissCross, sideHash, reach } from "./e-model.mjs";

const HOT = process.env.HOT === "1";
const ident = (s) => `"${s}"`;
function value(r, type) {
  if (r.chance(0.2)) return null;
  if (type === "text") return r.pick(["x", "y", "z", "", "ü"]);
  if (type === "uni") return r.pick(["u1", "u2", "u3", "u4", "u5", "u6", "u7"]);
  if (type === "int") return r.int(4);
  return r.pick([0, 1, "0", "s"]);
}
function genEdit(r, tables) {
  const table = r.pick(tables), def = TABLES[table], key = r.pick(HOT ? def.keys.slice(0, 2) : def.keys), x = HOT && r.chance(0.6) ? 0.9 : r.next(); // HOT=1: few keys, mostly updates, so that conflicts are frequent
  const full = () => Object.fromEntries(colsOf(table).map((c, i) => [c, i < def.pk.length ? key[i] : value(r, def.cols[c])]));
  if (x < 0.25) return { table, kind: "ins", key, row: full() };
  if (x < 0.4) return { table, kind: "del", key };
  if (x < 0.47 || Object.keys(def.cols).length === 0) return { table, kind: "rekey", key, to: r.pick(def.keys) };
  const set = {}; const names = Object.keys(def.cols);
  set[r.pick(names)] = null; if (r.chance(0.3)) set[r.pick(names)] = null;
  for (const c of Object.keys(set)) set[c] = value(r, def.cols[c]);
  return { table, kind: "upd", key, set };
}
export function genSetup(seed, { unique = true } = {}) {
  const r = rng(seed);
  const pool = Object.keys(TABLES).filter((t) => unique || t !== "tu");
  const tables = [...new Set(Array.from({ length: 1 + r.int(3) }, () => r.pick(pool)))];
  const files = r.chance(0.25) ? 2 : 1;
  const nws = 2 + r.int(2);
  const initial = Array.from({ length: files }, () => tables.flatMap((t) => TABLES[t].keys.filter(() => r.chance(0.75)).map((k) => ({ table: t, kind: "ins", key: k, row: Object.fromEntries(colsOf(t).map((c, i) => [c, i < TABLES[t].pk.length ? k[i] : value(r, TABLES[t].cols[c])])) }))));
  return { seed, tables, files, nws, initial };
}
export function genOp(r, setup) {
  const w = r.int(setup.nws), f = r.int(setup.files), x = r.next();
  const edits = () => Array.from({ length: r.chance(0.2) ? 2 + r.int(3) : 1 }, () => genEdit(r, setup.tables));
  if (x < 0.36) return { op: "edit", w, f, edits: edits(), save: r.chance(0.6) };
  if (x < 0.48) return { op: "peer", f, branch: r.chance(0.85) ? "main" : "b1", edits: edits() };
  if (x < 0.57) return { op: "save", w };
  if (x < 0.65) return { op: "sync", w, mode: r.pick(["none", "none", "force", "plan"]), seed: r.int(1e9) };
  if (x < 0.69) return { op: "preview", w, direction: r.pick(["back", "sync"]) };
  if (x < 0.83) return { op: "merge", w, mode: r.pick(["none", "none", "none", "force", "plan"]), seed: r.int(1e9) };
  if (x < 0.93) return { op: "resolve", w, seed: r.int(1e9) };
  if (x < 0.945) return { op: "discard", w, source: r.pick(["main", "main", "b1", "b2"]) };
  if (x < 0.96) return { op: "resume", w };
  if (x < 0.985) return { op: "branch", name: r.pick(["b1", "b2"]), from: r.pick(["main", "main", "b1"]) };
  return { op: "delbranch", name: r.pick(["b1", "b2"]), force: r.chance(0.3) };
}
export const genOps = (setup, n) => { const r = rng(setup.seed ^ 0x5bd1e995); return Array.from({ length: n }, () => genOp(r, setup)); };

/** Build the files, the workspaces and the model. */
export async function open(setup) {
  const dir = tempDir("e");
  const real = { files: [], ws: [], gen: 0 };
  const state = { files: [], ws: [] };
  for (let f = 0; f < setup.files; f++) {
    const file = path.join(dir, `f${f}.db`);
    const data = emptyData(setup.tables);
    const kept = setup.initial[f].filter((e) => { const copy = clone(data); if (!applyEdits(copy, [e])) return false; applyEdits(data, [e]); return true; });
    const sql = [...setup.tables.map((t) => TABLES[t].ddl), ...kept.map((e) => `INSERT INTO ${e.table}(${colsOf(e.table).map(ident)}) VALUES (${colsOf(e.table).map((c) => lit(e.row[c]))})`)].join(";\n");
    await L.createDatabase(file, { schema: sql });
    real.files.push(file);
    const m = { commits: [], branches: {} }; m.branches.main = commit(m, [], data); state.files.push(m);
  }
  for (let w = 0; w < setup.nws; w++) { state.ws.push(null); real.ws.push(null); await attach(setup, real, state, w, "main"); }
  return { real, state };
}
const lit = (v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${v.replaceAll("'", "''")}'`);

async function attach(setup, real, state, w, source) {
  const name = `ws-w${w}g${++real.gen}`;
  const ws = new L.Workspace({ defaultSourceBranch: source, sandboxBranchName: name });
  for (let f = 0; f < setup.files; f++) await ws.attachInstance(`d${f}`, real.files[f]);
  real.ws[w] = { ws, name, source };
  state.ws[w] = { source, files: state.files.map((m) => ({ head: m.branches[source], work: clone(m.commits[m.branches[source]].data) })) };
}

function stmt(e) {
  const def = TABLES[e.table], where = def.pk.map((c) => `${ident(c)} = ?`).join(" AND ");
  if (e.kind === "ins") { const cs = colsOf(e.table); return { sql: `INSERT INTO ${e.table}(${cs.map(ident)}) VALUES (${cs.map(() => "?")})`, params: cs.map((c) => e.row[c]) }; }
  if (e.kind === "del") return { sql: `DELETE FROM ${e.table} WHERE ${where}`, params: e.key };
  if (e.kind === "upd") { const cs = Object.keys(e.set); return { sql: `UPDATE ${e.table} SET ${cs.map((c) => `${ident(c)} = ?`)} WHERE ${where}`, params: [...cs.map((c) => e.set[c]), ...e.key] }; }
  return { sql: `UPDATE ${e.table} SET ${def.pk.map((c) => `${ident(c)} = ?`)} WHERE ${where}`, params: [...e.to, ...e.key] };
}

export class Mismatch extends Error { constructor(kind, msg) { super(`[${kind}] ${msg}`); this.kind = kind; } }
const J = (v) => JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.values()] : x));
const eq = (kind, actual, expected, what) => { if (J(actual) !== J(expected)) throw new Mismatch(kind, `${what}: model ${J(expected).slice(0, 500)} library ${J(actual).slice(0, 500)}`); };

async function call(fn) {
  try { return { ok: true, value: await fn() }; }
  catch (e) { return { ok: false, error: e, code: e?.code ?? e?.name, refusal: L.refusalOf(e), retryable: e?.retryable === true || !!e?.outcomes?.some((o) => o.error?.retryable) }; }
}
const describe = (r) => (r.ok ? "ok" : `${r.code} ${r.refusal} ${String(r.error.message).slice(0, 300)}`);

function options(setup, state, op, direction) {
  if (op.mode === "force") return { force: true };
  if (op.mode !== "plan") return {};
  // a plan built from the model's conflicts: default and/or per table and/or per row, possibly incomplete
  const base = plan(state, op.w, direction);
  const plans = base.map((p, f) => {
    const r = rng(sideHash(op.seed, `f${f}`));
    const out = { tables: {} };
    if (r.chance(0.4)) out.default = r.pick(["sandbox", "source"]);
    for (const t of new Set(p.conflicts.map((c) => c.table))) {
      const x = r.next();
      if (x < 0.3) out.tables[t] = r.pick(["sandbox", "source"]);
      else if (x < 0.9) out.tables[t] = { rows: p.conflicts.filter((c) => c.table === t && r.chance(0.85)).map((c) => ({ pk: Object.fromEntries(TABLES[t].pk.map((n, i) => [n, JSON.parse(c.key)[i]])), take: r.pick(["sandbox", "source"]) })) };
    }
    return out;
  });
  return { plans, resolutions: Object.fromEntries(plans.map((p, f) => [`d${f}`, p])) };
}

const unsaved = (state, w) => state.ws[w].files.some((x, f) => !sameData(x.work, state.files[f].commits[x.head].data));

/** The model's verdict for mergeBack / syncFromSource; applies it to `state` when it succeeds. */
export function modelMerge(state, w, direction, opts) {
  if (unsaved(state, w)) return { error: "UNSAVED_WORK" };
  const per = plan(state, w, direction, opts);
  const violated = per.some((p) => p.violations.length);
  if (violated) return { error: "refused", refusals: ["constraints", "other"], per };
  if (per.some((p) => p.left.length)) return { error: "refused", refusals: ["conflicts"], per };
  doMerge(state, w, direction, per);
  return { statuses: per.map((p) => (p.skipped ? "skipped" : "succeeded")), per };
}
export function compareMerge(expected, got, what) {
  if (expected.error === "UNSAVED_WORK") { eq("outcome", got.ok ? "ok" : got.code, "UNSAVED_WORK", what); return; }
  if (expected.error) { if (got.ok || !expected.refusals.includes(got.refusal)) throw new Mismatch("outcome", `${what}: model refuses (${expected.refusals}; left ${J(expected.per.map((p) => p.left))}), library ${describe(got)}`); return; }
  if (!got.ok) throw new Mismatch("outcome", `${what}: model succeeds, library ${describe(got)}`);
  eq("outcome", got.value.map((o) => o.status), expected.statuses, what + " outcomes");
}
export function compareSave(state, w, got) {
  const statuses = state.ws[w].files.map((x, f) => {
    if (sameData(x.work, state.files[f].commits[x.head].data)) return "skipped";
    x.head = commit(state.files[f], [x.head], x.work); return "succeeded";
  });
  if (got) { if (!got.ok) throw new Mismatch("outcome", `save: library ${describe(got)}`); eq("outcome", got.value.map((o) => o.status), statuses, "save outcomes"); }
}
export function modelEdit(state, w, f, edits) {
  const copy = clone(state.ws[w].files[f].work);
  if (!applyEdits(copy, edits)) return false;
  state.ws[w].files[f].work = copy; return true;
}
export const editCall = (real, w, f, edits) => call(() => (edits.length === 1 ? real.ws[w].ws.executeInstance(`d${f}`, stmt(edits[0]).sql, stmt(edits[0]).params) : real.ws[w].ws.executeBatch(`d${f}`, edits.map(stmt))));
export function peer(real, state, op) {
  const m = state.files[op.f];
  if (m.branches[op.branch] === undefined) return false;
  const before = m.commits[m.branches[op.branch]].data, after = clone(before);
  if (!applyEdits(after, op.edits) || sameData(before, after)) return false;
  const sql = op.edits.map((e) => { const s = stmt(e); let i = 0; return s.sql.replace(/\?/g, () => lit(s.params[i++])); }).join(";\n");
  commitOn(real.files[op.f], op.branch, sql);
  m.branches[op.branch] = commit(m, [m.branches[op.branch]], after);
  return true;
}

export async function step(setup, real, state, op, stats) {
  const w = op.w, what = `${op.op} w${w ?? "-"}`;
  const r = w === undefined ? undefined : real.ws[w];
  stats[op.op] = (stats[op.op] ?? 0) + 1;
  if (op.op === "edit") {
    const ok = modelEdit(state, w, op.f, op.edits), got = await editCall(real, w, op.f, op.edits);
    if (ok !== got.ok) throw new Mismatch("outcome", `${what}: model ${ok ? "accepts" : "refuses"}, library ${describe(got)}`);
    if (op.save) compareSave(state, w, await call(() => r.ws.saveWork("s")));
  } else if (op.op === "peer") peer(real, state, op);
  else if (op.op === "save") compareSave(state, w, await call(() => r.ws.saveWork("s")));
  else if (op.op === "sync" || op.op === "merge") {
    const direction = op.op === "sync" ? "sync" : "back";
    const o = options(setup, state, op, direction);
    const libOpts = o.force ? { force: true } : o.resolutions ? { resolutions: o.resolutions } : {};
    const expected = modelMerge(state, w, direction, o);
    const got = await call(() => (direction === "back" ? r.ws.mergeBack(libOpts) : r.ws.syncFromSource(libOpts)));
    if (expected.error === "refused") stats.refused = (stats.refused ?? 0) + 1;
    if (expected.per?.some((p) => p.conflicts.length)) stats.withConflicts = (stats.withConflicts ?? 0) + 1;
    if (expected.per?.some((p) => p.violations.length)) stats.withViolations = (stats.withViolations ?? 0) + 1;
    compareMerge(expected, got, what + " " + J(libOpts));
  } else if (op.op === "preview") {
    const back = op.direction === "back";
    const got = await call(() => (back ? r.ws.previewMerge() : r.ws.previewSync()));
    if (unsaved(state, w)) { eq("outcome", got.ok ? "ok" : got.code, "UNSAVED_WORK", what); return; }
    if (!got.ok) throw new Mismatch("outcome", `${what} ${op.direction}: library ${describe(got)}`);
    const per = plan(state, w, op.direction);
    eq("preview", got.value.clean, per.every((p) => !p.left.length && !p.violations.length), `${what} ${op.direction} clean`);
    got.value.instances.forEach((rep, f) => {
      const counts = {}; for (const c of per[f].conflicts) counts[c.table] = (counts[c.table] ?? 0) + 1;
      eq("preview", Object.fromEntries(rep.dataConflicts.map((c) => [c.table, c.count]).sort()), Object.fromEntries(Object.entries(counts).sort()), `${what} ${op.direction} conflicts d${f}`);
      eq("preview", rep.constraintViolations.map((c) => c.table).sort(), [...per[f].violations].sort(), `${what} ${op.direction} violations d${f}`);
      eq("preview", rep.schemaConflicts, [], `${what} schema conflicts`);
    });
  } else if (op.op === "resolve") await resolve(setup, real, state, op, stats);
  else if (op.op === "discard") {
    const source = state.files[0].branches[op.source] === undefined ? "main" : op.source;
    const got = await call(() => r.ws.destroy({ discard: true }));
    if (!got.ok) throw new Mismatch("outcome", `${what} destroy: ${describe(got)}`);
    await attach(setup, real, state, w, source);
  } else if (op.op === "resume") {
    await r.ws.close();
    const ws = new L.Workspace({ defaultSourceBranch: r.source, sandboxBranchName: r.name });
    for (let f = 0; f < setup.files; f++) await ws.attachInstance(`d${f}`, real.files[f], { resume: true });
    r.ws = ws;
  } else if (op.op === "branch") {
    for (let f = 0; f < setup.files; f++) {
      const m = state.files[f], exists = m.branches[op.name] !== undefined, fromOk = m.branches[op.from] !== undefined;
      const got = await call(() => L.createBranch(real.files[f], op.name, { from: op.from }));
      if (exists || !fromOk) { eq("branch", got.ok ? "ok" : true, true, `createBranch ${op.name} from ${op.from} should fail`); continue; }
      if (!got.ok) throw new Mismatch("branch", `createBranch ${op.name}: ${describe(got)}`);
      m.branches[op.name] = m.branches[op.from];
    }
  } else if (op.op === "delbranch") {
    for (let f = 0; f < setup.files; f++) {
      const m = state.files[f], head = m.branches[op.name];
      let expected = "ok";
      if (head === undefined) expected = "BRANCH_MISSING";
      else if (state.ws.some((s) => s.source === op.name)) expected = "BRANCH_IN_USE";
      else if (!op.force) {
        const others = new Set(Object.entries(m.branches).filter(([n]) => n !== op.name).flatMap(([, h]) => [...reach(m, h)]));
        if ([...reach(m, head)].some((c) => !others.has(c))) expected = "UNMERGED_WORK";
      }
      const got = await call(() => L.deleteBranch(real.files[f], op.name, { force: op.force }));
      eq("branch", got.ok ? "ok" : got.code, expected, `deleteBranch ${op.name} force=${op.force}`);
      if (expected === "ok") delete m.branches[op.name];
    }
  }
}

/** Path B: compare the conflict records with the model, decide from a seed, resolve, and predict the result. */
async function resolve(setup, real, state, op, stats) {
  const w = op.w, r = real.ws[w];
  if (unsaved(state, w)) return;
  const per = plan(state, w, "back");
  if (per.some((p) => p.violations.length) || !per.some((p) => p.conflicts.length)) return;
  const got = await call(async () => L.readConflicts(r.ws, await r.ws.previewMerge({ includeRows: true, rowLimit: 1000 })));
  if (!got.ok) throw new Mismatch("conflicts", `readConflicts: ${describe(got)}`);
  const conflicts = got.value;
  const want = per.flatMap((p, f) => p.conflicts.map((c) => {
    const key = Object.fromEntries(TABLES[c.table].pk.map((n, i) => [n, JSON.parse(c.key)[i]]));
    const row = (v) => (v === undefined ? null : Object.fromEntries(colsOf(c.table).map((n) => [n, v[n]])));
    return { id: `d${f}/${c.table}/${JSON.stringify(key)}`, base: row(c.base), sandbox: row(c.theirs), source: row(c.ours) };
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
  const norm = (v, t) => (v === null ? null : Object.fromEntries(colsOf(t).map((n) => [n, v[n]])));
  eq("conflicts", conflicts.map((c) => ({ id: c.conflictId, base: norm(c.base, c.table), sandbox: norm(c.sandbox, c.table), source: norm(c.source, c.table) })).sort((a, b) => (a.id < b.id ? -1 : 1)), want, "readConflicts records");
  const decisions = conflicts.map((c) => {
    const m = want.find((x) => x.id === c.conflictId);
    const rr = rng(sideHash(op.seed, c.conflictId));
    const take = rr.pick(m.sandbox && m.source ? ["sandbox", "source", "columns", "columns"] : ["sandbox", "source"]);
    if (take !== "columns") return { conflictId: c.conflictId, take };
    const columns = {};
    for (const n of colsOf(c.table)) {
      const b = m.base?.[n] ?? null, s = m.sandbox[n], o = m.source[n];
      if (b === s && b === o) continue;
      const must = b !== s && b !== o && s !== o;
      if (must || rr.chance(0.4)) columns[n] = rr.pick(["sandbox", "source"]);
    }
    return { conflictId: c.conflictId, take, columns };
  });
  stats.resolvedConflicts = (stats.resolvedConflicts ?? 0) + conflicts.length;
  const res = await call(() => L.resolveConflicts(r.ws, conflicts, decisions));
  // the model of the documented steps: sync with "source", one batch per database, save, merge
  const plans = per.map((p) => (p.conflicts.length ? { default: "source" } : undefined));
  const synced = modelMerge(state, w, "sync", { plans });
  if (synced.error) { compareMerge(synced, res, "resolve/sync"); return; }
  const batches = new Map();
  for (const c of conflicts) {
    const d = decisions.find((x) => x.conflictId === c.conflictId), m = want.find((x) => x.id === c.conflictId);
    if (d.take === "source") continue;
    let desired = m.sandbox;
    if (d.take === "columns") {
      desired = { ...m.source };
      for (const n of colsOf(c.table)) {
        const b = m.base?.[n] ?? null, s = m.sandbox[n], o = m.source[n];
        const def = s !== b && o !== b && s !== o ? null : s !== b && o === b ? "sandbox" : "source";
        if ((d.columns[n] ?? def) === "sandbox") desired[n] = s;
      }
    }
    const f = Number(c.instanceId.slice(1)), key = TABLES[c.table].pk.map((n) => c.key[n]);
    if (!batches.has(f)) batches.set(f, []);
    const list = batches.get(f), cur = state.ws[w].files[f].work[c.table].get(JSON.stringify(key));
    if (desired === null) list.push({ table: c.table, kind: "del", key });
    else if (cur === undefined) list.push({ table: c.table, kind: "ins", key, row: desired });
    else list.push({ table: c.table, kind: "upd", key, set: desired });
  }
  for (const [f, list] of batches) {
    if (!modelEdit(state, w, f, list)) { // SQLite refuses one of the writes: a documented UNIQUE error, the sandbox stays synced
      if (res.ok || !/UNIQUE/.test(res.error.message)) throw new Mismatch("outcome", `resolve: model expects a UNIQUE error, library ${describe(res)}`);
      stats.resolveUnique = (stats.resolveUnique ?? 0) + 1;
      const final = clone(state.ws[w].files[f].work);
      for (const e of list) { if (e.kind === "del") final[e.table].delete(JSON.stringify(e.key)); else final[e.table].set(JSON.stringify(e.key), { ...final[e.table].get(JSON.stringify(e.key)), ...(e.row ?? e.set) }); }
      if (Object.keys(final).every((t) => !TABLES[t].unique || new Set([...final[t].values()].map((x) => x.u).filter((x) => x !== null)).size === [...final[t].values()].filter((x) => x.u !== null).length)) stats.resolveTransientUnique = (stats.resolveTransientUnique ?? 0) + 1;
      return;
    }
  }
  compareSave(state, w, undefined);
  compareMerge(modelMerge(state, w, "back", {}), res, "resolve/merge");
}

function readData(target, tables) {
  return Object.fromEntries(tables.map((t) => [t, raw(target, `SELECT ${colsOf(t).map(ident)} FROM ${t}`)]));
}
const asRows = (t, rows) => rows.map((r) => JSON.stringify(colsOf(t).map((c) => r[c]))).sort();

/** Every branch, every sandbox and every status() against the model. */
export async function compare(setup, real, state, stats) {
  for (let f = 0; f < setup.files; f++) {
    const m = state.files[f];
    eq("branches", raw(real.files[f], "SELECT name FROM dolt_branches").map((x) => x.name).sort(), [...Object.keys(m.branches), ...real.ws.map((x) => x.name)].sort(), `branches of d${f}`);
    for (const [b, head] of Object.entries(m.branches)) {
      const got = readData(`${real.files[f]}@${b}`, setup.tables);
      for (const t of setup.tables) eq("data", asRows(t, got[t]), rowsOf(t, m.commits[head].data[t]), `data of d${f} ${b}.${t}`);
    }
    for (let w = 0; w < setup.nws; w++) {
      const got = readData(`${real.files[f]}@${real.ws[w].name}`, setup.tables);
      for (const t of setup.tables) eq("data", asRows(t, got[t]), rowsOf(t, state.ws[w].files[f].work[t]), `data of d${f} sandbox w${w}.${t}`);
    }
  }
  for (let w = 0; w < setup.nws; w++) {
    const statuses = await real.ws[w].ws.status();
    for (let f = 0; f < setup.files; f++) {
      const m = state.files[f], x = state.ws[w].files[f], s = statuses.find((q) => q.instanceId === `d${f}`), src = m.branches[state.ws[w].source];
      const dirty = setup.tables.filter((t) => !sameTable(x.work[t], m.commits[x.head].data[t])).sort();
      eq("status", { uncommitted: s.uncommitted.map((u) => u.table_name).sort(), unmerged: s.unmergedCommits, behind: s.behindSource, sourceDirty: s.sourceDirty, ignored: s.ignoredChanges, missing: s.sourceMissing ?? false },
        { uncommitted: dirty, unmerged: onlyIn(m, x.head, src).length, behind: onlyIn(m, src, x.head).length, sourceDirty: false, ignored: false, missing: false }, `status of w${w} d${f}`);
      stats.statusChecks = (stats.statusChecks ?? 0) + 1;
    }
  }
}

export async function close(setup, real, check = true) {
  for (const x of real.ws) if (x) await x.ws.destroy({ discard: true }).catch((e) => { if (check) throw new Mismatch("cleanup", e.message); });
  if (check) for (const f of real.files) { const bad = checkFile(f); if (bad.length) throw new Mismatch("checkFile", bad.join("; ")); }
}

/** One sequence. Returns null, or { kind, message, at }. */
export async function sequence(setup, ops, stats = {}, sabotage = undefined) {
  let ctx, at = -1;
  try {
    ctx = await open(setup);
    await compare(setup, ctx.real, ctx.state, stats);
    for (const [i, op] of ops.entries()) {
      at = i;
      await step(setup, ctx.real, ctx.state, op, stats);
      sabotage?.(ctx, i);
      await compare(setup, ctx.real, ctx.state, stats);
    }
    await close(setup, ctx.real);
    return null;
  } catch (e) {
    if (ctx) await close(setup, ctx.real, false);
    if (e instanceof CrissCross) { stats.crissCross = (stats.crissCross ?? 0) + 1; return null; }
    return { kind: e.kind ?? "crash", message: String(e.kind ? e.message : e.stack).slice(0, 1500), at };
  }
}

/** Delta debugging on the operation list, keeping the same kind of failure. */
export async function shrink(setup, ops, kind) {
  let cur = ops;
  const fails = async (s, o) => (await sequence(s, o))?.kind === kind;
  for (let size = Math.ceil(cur.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let i = 0; i < cur.length; ) {
      const next = [...cur.slice(0, i), ...cur.slice(i + size)];
      if (await fails(setup, next)) cur = next; else i += size;
    }
  }
  let s = setup;
  for (let f = 0; f < s.files; f++) for (let i = 0; i < s.initial[f].length; ) {
    const next = { ...s, initial: s.initial.map((l, j) => (j === f ? l.filter((_, k) => k !== i) : l)) };
    if (await fails(next, cur)) s = next; else i++;
  }
  return { setup: s, ops: cur, failure: await sequence(s, cur) };
}
