// H5 (imported by h.mjs): wrong arguments to every public call. One fresh world per call; expectations written here.
import fs from "node:fs";
import path from "node:path";
import { L, raw, tempDir, same, assert, checkFile } from "./lib.mjs";
import { codeOf, ordinarySnapshot, sameSnapshot } from "./h-helpers.mjs";

const hintsModule = await import("../dist/hints/index.js");
export const COMMITTER = { name: "Test Drive H5", email: "h5.test-drive@example.invalid" };
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);";
const LIBRARY_CODES = new Set(L.LIBRARY_ERROR_CODES ?? [
  "NO_SOURCE_BRANCH", "SOURCE_BRANCH_MISSING", "SANDBOX_EXISTS", "SANDBOX_MISSING", "INVALID_SANDBOX_NAME", "UNSAVED_WORK", "SOURCE_DIRTY", "UNMERGED_WORK",
  "TRANSACTION_CONTROL_NOT_ALLOWED", "NOT_ALLOWED_IN_WORKSPACE", "FILE_NOT_FOUND", "FILE_EXISTS", "FILE_IN_USE", "UNSUPPORTED_DATABASE", "UNSUPPORTED_DRIVER",
  "NOT_A_DOLTLITE_DATABASE", "INVALID_ARGUMENT", "FOLDER_NOT_FOUND", "FILE_UNREADABLE", "BRANCH_EXISTS", "BRANCH_MISSING", "BRANCH_PROTECTED", "BRANCH_IN_USE",
  "INVALID_BRANCH_NAME", "REVISION_MISSING", "SANDBOX_NOT_ALLOWED"
]);

/** The bad values. Each is tried in every slot of every call. */
export const VALUES = [
  ["null", null], ["NaN", NaN], ["Infinity", Infinity], ["-1", -1], ["1.5", 1.5], ["7", 7], ["true", true], ["empty string", ""],
  ["object", {}], ["empty array", []], ["array of two", [1, 2]], ["function", () => 1], ["symbol", Symbol("s")], ["bigint", 1n],
  ["Date", new Date(0)], ["1 MB string", "x".repeat(1 << 20)], ["__proto__ key", JSON.parse('{"__proto__":{"h5polluted":"yes"}}')],
  ["constructor.prototype", { constructor: { prototype: { h5polluted: "yes" } } }], ["NUL in string", "a\u0000b"], ["2^53+2", 2 ** 53 + 2],
  ["array with NaN", [NaN]], ["array with object", [{}]], ["Map", new Map([["a", 1]])], ["undefined", undefined]
];

/** A world: a file with products on main (seed row), a branch "other", and a workspace with a saved change (not merged). */
export async function world5(tag) {
  const dir = tempDir(`h5-${tag}`);
  const file = path.join(dir, "shop.db");
  await L.createDatabase(file, { schema: SCHEMA, commitMessage: "schema", committer: COMMITTER });
  raw(file, "INSERT INTO products VALUES (1, 'seed', 100)", [], { exec: true });
  raw(file, "SELECT dolt_commit('-Am', 'seed')");
  raw(file, "SELECT dolt_branch('other')");
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5agt" });
  await ws.attachInstance("shop", file);
  await ws.executeInstance("shop", "INSERT INTO products VALUES (2, 'saved', 200)");
  await ws.saveWork("h5 saved change");
  return { dir, file, ws };
}
export const stateOf = (w) => JSON.stringify({ ord: ordinarySnapshot(w.file, { skipPrefixes: [] }), sandbox: raw(`${w.file}@ws-h5agt`, "SELECT * FROM products ORDER BY id") });

/** The calls. `slot`: what the value replaces. `optional`: undefined is a legal value there (it must then succeed). */
export function callSpecs() {
  const S = [];
  const add = (name, optional, call) => S.push({ name, optional, call });
  // Workspace: attach and instances
  add("attachInstance(id)", false, (w, v) => w.fresh().attachInstance(v, w.file));
  add("attachInstance(path)", false, (w, v) => w.fresh().attachInstance("h5b", v));
  add("attachInstance(options)", true, (w, v) => w.fresh().attachInstance("h5b", w.file, v));
  add("queryInstance(id)", false, (w, v) => w.ws.queryInstance(v, "SELECT 1"));
  add("queryInstance(sql)", false, (w, v) => w.ws.queryInstance("shop", v));
  add("queryInstance(params)", true, (w, v) => w.ws.queryInstance("shop", "SELECT ? AS x", v));
  add("executeInstance(id)", false, (w, v) => w.ws.executeInstance(v, "SELECT 1"));
  add("executeInstance(sql)", false, (w, v) => w.ws.executeInstance("shop", v));
  add("executeInstance(params)", true, (w, v) => w.ws.executeInstance("shop", "INSERT INTO products(id, name, price) VALUES (?, 'x', 1)", v));
  add("executeBatch(id)", false, (w, v) => w.ws.executeBatch(v, [{ sql: "SELECT 1" }]));
  add("executeBatch(statements)", false, (w, v) => w.ws.executeBatch("shop", v));
  add("executeBatch(statement.sql)", false, (w, v) => w.ws.executeBatch("shop", [{ sql: v }]));
  add("executeBatch(statement.params)", true, (w, v) => w.ws.executeBatch("shop", [{ sql: "INSERT INTO products(id, name, price) VALUES (?, 'x', 1)", params: v }]));
  add("getInstance(id)", false, (w, v) => w.ws.getInstance(v));
  // Workspace: reading and history
  add("diff(options)", true, (w, v) => w.ws.diff(v));
  add("diff(limit)", true, (w, v) => w.ws.diff({ limit: v }));
  add("diff(offset)", true, (w, v) => w.ws.diff({ offset: v, includeRows: true }));
  add("diff(instanceId)", true, (w, v) => w.ws.diff({ instanceId: v }));
  add("diff(tables)", true, (w, v) => w.ws.diff({ tables: v }));
  add("diff(format)", true, (w, v) => w.ws.diff({ format: v }));
  add("log(options)", true, (w, v) => w.ws.log(v));
  add("log(limit)", true, (w, v) => w.ws.log({ limit: v }));
  add("log(instanceId)", true, (w, v) => w.ws.log({ instanceId: v }));
  add("previewSync(options)", true, (w, v) => w.ws.previewSync(v));
  add("previewSync(rowLimit)", true, (w, v) => w.ws.previewSync({ includeRows: true, rowLimit: v }));
  add("previewMerge(options)", true, (w, v) => w.ws.previewMerge(v));
  add("previewMerge(rowLimit)", true, (w, v) => w.ws.previewMerge({ includeRows: true, rowLimit: v }));
  // Workspace: changing calls
  add("saveWork(message)", false, (w, v) => w.ws.saveWork(v));
  add("syncFromSource(options)", true, (w, v) => w.ws.syncFromSource(v));
  add("syncFromSource(force)", true, (w, v) => w.ws.syncFromSource({ force: v }));
  add("syncFromSource(resolutions)", true, (w, v) => w.ws.syncFromSource({ resolutions: v }));
  add("mergeBack(options)", true, (w, v) => w.ws.mergeBack(v));
  add("mergeBack(force)", true, (w, v) => w.ws.mergeBack({ force: v }));
  add("mergeBack(resolutions)", true, (w, v) => w.ws.mergeBack({ resolutions: v }));
  add("mergeBack(validate)", true, (w, v) => w.ws.mergeBack({ validate: v }));
  add("mergeBack(validateTimeoutMs)", true, (w, v) => w.ws.mergeBack({ validate: () => [], validateTimeoutMs: v }));
  add("detachInstance(id)", false, (w, v) => w.ws.detachInstance(v, { discard: true }));
  add("detachInstance(options)", true, (w, v) => w.ws.detachInstance("shop", v));
  add("destroy(options)", true, (w, v) => w.ws.destroy(v));
  // Agent view: the same checks through agentView()
  add("agent.queryInstance(sql)", false, (w, v) => w.ws.agentView().queryInstance("shop", v));
  add("agent.executeInstance(params)", true, (w, v) => w.ws.agentView().executeInstance("shop", "INSERT INTO products(id, name, price) VALUES (?, 'x', 1)", v));
  add("agent.saveWork(message)", false, (w, v) => w.ws.agentView().saveWork(v));
  add("agent.diff(options)", true, (w, v) => w.ws.agentView().diff(v));
  add("agent.syncFromSource(options)", true, (w, v) => w.ws.agentView().syncFromSource(v));
  add("agent.previewMerge(options)", true, (w, v) => w.ws.agentView().previewMerge(v));
  // Exports: database files and housekeeping
  add("createDatabase(path)", false, (w, v) => L.createDatabase(v, { schema: SCHEMA }));
  add("createDatabase(schema)", true, (w, v) => L.createDatabase(path.join(w.dir, "h5new.db"), { schema: v }));
  add("createDatabase(commitMessage)", true, (w, v) => L.createDatabase(path.join(w.dir, "h5new2.db"), { schema: SCHEMA, commitMessage: v }));
  add("createDatabase(committer)", true, (w, v) => L.createDatabase(path.join(w.dir, "h5new3.db"), { schema: SCHEMA, committer: v }));
  add("listSandboxes(path)", false, (w, v) => L.listSandboxes(v));
  add("listSandboxes(options)", true, (w, v) => L.listSandboxes(w.file, v));
  add("findSandbox(name)", false, (w, v) => L.findSandbox(v, { shop: w.file }));
  add("findSandbox(files)", false, (w, v) => L.findSandbox("ws-h5agt", v));
  add("deleteSandboxes(path)", false, (w, v) => L.deleteSandboxes(v, ["ws-h5agt"]));
  add("deleteSandboxes(names)", false, (w, v) => L.deleteSandboxes(w.file, v));
  add("deleteSandboxes(options)", true, (w, v) => L.deleteSandboxes(w.file, ["ws-h5agt"], v));
  add("compactDatabase(path)", false, (w, v) => L.compactDatabase(v));
  add("listDatabases(folder)", false, (w, v) => L.listDatabases(v));
  add("listBranches(path)", false, (w, v) => L.listBranches(v));
  add("listBranches(options)", true, (w, v) => L.listBranches(w.file, v));
  add("createBranch(path)", false, (w, v) => L.createBranch(v, "h5x", { from: "main" }));
  add("createBranch(name)", false, (w, v) => L.createBranch(w.file, v, { from: "main" }));
  add("createBranch(from)", false, (w, v) => L.createBranch(w.file, "h5x", { from: v }));
  add("createBranch(options)", false, (w, v) => L.createBranch(w.file, "h5x", v));
  add("renameBranch(name)", false, (w, v) => L.renameBranch(w.file, v, "h5y"));
  add("renameBranch(newName)", false, (w, v) => L.renameBranch(w.file, "other", v));
  add("deleteBranch(name)", false, (w, v) => L.deleteBranch(w.file, v));
  add("deleteBranch(options)", true, (w, v) => L.deleteBranch(w.file, "other", v));
  add("compareRevisions(before)", false, (w, v) => L.compareRevisions(w.file, v, "main"));
  add("compareRevisions(after)", false, (w, v) => L.compareRevisions(w.file, "main", v));
  add("compareRevisions(options)", true, (w, v) => L.compareRevisions(w.file, "main", "other", v));
  add("readConflicts(preview)", false, (w, v) => L.readConflicts(w.ws, v));
  add("readConflicts(ws)", false, (w, v) => L.readConflicts(v, { clean: true, instances: [] }));
  add("resolveConflicts(conflicts)", false, (w, v) => L.resolveConflicts(w.ws, v, []));
  add("resolveConflicts(decisions)", false, (w, v) => L.resolveConflicts(w.ws, [], v));
  add("resolveConflicts(options)", true, (w, v) => L.resolveConflicts(w.ws, [], [], v));
  add("setFaultHook(hook)", true, (w, v) => { L.setFaultHook(w.ws, v); return "set"; });
  add("setFaultHook(ws)", false, (w, v) => { L.setFaultHook(v, () => {}); return "set"; });
  add("DoltLiteInstance(path)", false, (w, v) => { new L.DoltLiteInstance(v, L.doltliteAdapter); return "made"; });
  add("DoltLiteInstance(options)", true, (w, v) => { new L.DoltLiteInstance(w.file, L.doltliteAdapter, v); return "made"; });
  add("instance.query(sql)", false, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter); try { return await i.query(v); } finally { await i.close(); } });
  add("instance.commit(message)", false, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter, { committer: COMMITTER }); try { await i.execute("INSERT INTO products(id, name, price) VALUES (5, 'c', 1)"); await i.add(); try { return await i.commit(v); } catch (e) { await i.execute("DELETE FROM products WHERE id = 5"); await i.add(); throw e; } /* takes back this spec's own insert, not anything commit() did */ } finally { await i.close(); } });
  add("instance.branch(name)", false, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter); try { return await i.branch(v); } finally { await i.close(); } });
  add("instance.checkout(name)", false, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter); try { return await i.checkout(v); } finally { await i.close(); } });
  add("instance.merge(branch)", false, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter); try { return await i.merge(v); } finally { await i.close(); } });
  add("instance.add(pathspec)", true, async (w, v) => { const i = new L.DoltLiteInstance(w.file, L.doltliteAdapter); try { return await i.add(v); } finally { await i.close(); } });
  add("enableHints(options)", true, (w, v) => { const h = hintsModule.enableHints(w.ws, v); h.stop(); return "ok"; });
  add("hints.watch(intervalMs)", false, (w, v) => { const h = hintsModule.enableHints(w.ws, {}); try { h.watch({ intervalMs: v }); } finally { h.stop(); } return "ok"; });
  add("toJsonValue(value)", false, (w, v) => { L.toJsonValue(v); return "returned"; });
  return S;
}

/** Classifies a thrown value: a documented code, "native" (the driver error, rethrown unchanged by the docs) or UNDOCUMENTED. */
export function classify(e) {
  if (e && (e.name === "LibraryError" || e.name === "WorkspaceOperationError")) return e.name === "LibraryError" ? (LIBRARY_CODES.has(e.code) ? e.code : `UNDOCUMENTED-CODE:${e.code}`) : "WorkspaceOperationError";
  if (e && (e.errcode !== undefined || e.code === "ERR_SQLITE_ERROR")) return "native";
  return `UNDOCUMENTED:${e?.constructor?.name ?? typeof e}:${String(e?.message ?? e).split("\n")[0].slice(0, 110)}`;
}

/** Runs every spec with every value in a fresh world. Returns { problems, accepted, codes }. */
export async function runH5(specsIn = null) {
  const problems = [], accepted = [], codes = {};
  const specs = specsIn ?? callSpecs();
  let n = 0;
  for (const spec of specs) {
    for (const [label, v] of VALUES) {
      n++;
      const w = await world5(`c${n}`);
      w.extra = [];
      w.fresh = () => { const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER }); w.extra.push(x); return x; };
      const before = stateOf(w);
      let outcome;
      try { await spec.call(w, v); outcome = "accepted"; }
      catch (e) { outcome = classify(e); }
      if (outcome === "accepted") { if (v !== undefined) accepted.push(`${spec.name} <- ${label}`); }
      else { codes[outcome] = (codes[outcome] ?? 0) + 1; }
      if (outcome.startsWith("UNDOCUMENTED")) problems.push(`${spec.name} <- ${label}: ${outcome}`);
      const after = stateOf(w);
      if (outcome !== "accepted" && after !== before) problems.push(`${spec.name} <- ${label}: refused (${outcome}) but state changed`);
      if (({}).h5polluted !== undefined || Object.prototype.h5polluted !== undefined) problems.push(`${spec.name} <- ${label}: Object.prototype polluted`);
      if (!/destroy|detach/.test(spec.name)) {
        try { same((await w.ws.queryInstance("shop", "SELECT COUNT(*) AS n FROM products"))[0].n >= 1, true, "usable"); }
        catch (e) { problems.push(`${spec.name} <- ${label}: workspace unusable afterwards (${classify(e)})`); }
      }
      for (const x of w.extra) await x.destroy({ discard: true }).catch(() => {});
      await w.ws.destroy({ discard: true }).catch(() => {});
      for (const p of checkFile(w.file)) problems.push(`${spec.name} <- ${label}: ${p}`);
    }
  }
  if (specsIn === null) fs.mkdirSync(path.join(import.meta.dirname, ".work", "h"), { recursive: true });
  if (specsIn === null) fs.writeFileSync(path.join(import.meta.dirname, ".work", "h", "h5-full.json"), JSON.stringify({ problems, accepted, codes, cases: n }, null, 1));
  return { problems, accepted, codes, cases: n, calls: specs.length };
}

/** Two deliberately wrong calls: one writes to the workspace and then refuses; one throws a TypeError. The checks must report both. */
export function controlSpecs() {
  return [
    { name: "control: refusal after a write", optional: false, call: async (w) => { await w.ws.executeInstance("shop", "INSERT INTO products(id, name, price) VALUES (77, 'c', 1)"); throw new L.LibraryError("INVALID_ARGUMENT", "refused on purpose"); } },
    { name: "control: a TypeError", optional: false, call: async () => { null.x; } }
  ];
}
