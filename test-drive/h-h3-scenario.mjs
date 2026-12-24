// H3 helpers: trigger every documented error code and serialise it (imported by h.mjs).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync as StockSqlite } from "node:sqlite";
import { L, raw, tempDir, assert } from "./lib.mjs";

const COMMITTER = { name: "Test Drive H3", email: "h3.test-drive@example.invalid" };
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);";

/** A driver wrapper whose guard self-test fails: the library must refuse with UNSUPPORTED_DRIVER. */
export function brokenDriver() {
  const real = L.doltliteAdapter;
  return {
    open(target, options) {
      const c = real.open(target, options);
      return new Proxy(c, {
        get(t, k) {
          if (k === "prepare") return (sql) => (/^\s*EXPLAIN/i.test(sql) ? { all: () => [], get: () => undefined, run: () => ({ changes: 0, lastInsertRowid: 0 }), columns: () => [], setReadBigInts() {}, sourceSQL: sql } : t.prepare(sql));
          const v = t[k];
          return typeof v === "function" ? v.bind(t) : v;
        }
      });
    },
    assertDatabaseFile: real.assertDatabaseFile?.bind(real)
  };
}

/** A driver whose every open fails: a folder listing then meets files it cannot read. */
export function unreadableDriver() {
  const real = L.doltliteAdapter;
  return { open(target, options) { if (/unreadable/.test(target)) throw Object.assign(new Error("EACCES: simulated"), { code: "EACCES" }); return real.open(target, options); }, assertDatabaseFile: real.assertDatabaseFile?.bind(real) };
}

/** Serialisation checks: the message, JSON and String() of an error hold no absolute path, no stack, no drive letter. */
export function leaks(err, dir) {
  const texts = [String(err?.message ?? ""), String(err), JSON.stringify(err), JSON.stringify(err?.toJSON ? err.toJSON() : null)];
  const bad = [];
  for (const t of texts) {
    if (dir && t.includes(dir)) bad.push("temp folder path");
    if (/[A-Za-z]:[\\/]/.test(t)) bad.push("drive path");
    if (/\/(tmp|Users|home|var)\//.test(t)) bad.push("unix path");
    if (/\n\s+at /.test(t) || /"stack"/.test(t)) bad.push("stack");
  }
  return [...new Set(bad)];
}

/** Each entry: the code the docs name, and how to trigger it. Returns { code, got, leak, note }. */
export function triggers(dir) {
  const t = [];
  const add = (code, fn) => t.push({ code, fn });
  const fresh = async (name) => {
    const file = path.join(dir, `${name}.db`);
    if (!fs.existsSync(file)) {
      await L.createDatabase(file, { schema: SCHEMA, commitMessage: "schema", committer: COMMITTER });
      raw(file, "INSERT INTO products VALUES (1,'seed',100)", [], { exec: true });
      raw(file, "SELECT dolt_commit('-Am', 'seed')");
      raw(file, "SELECT dolt_branch('other')");
    }
    return file;
  };
  const ws = (name) => new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: name });
  add("NO_SOURCE_BRANCH", async () => { const f = await fresh("nsb"); const w = new L.Workspace({ committer: COMMITTER }); try { await w.attachInstance("shop", f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("SOURCE_BRANCH_MISSING", async () => { const f = await fresh("sbm"); const w = ws("ws-h3sbm"); try { await w.attachInstance("shop", f, { sourceBranch: "nope" }); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("SANDBOX_EXISTS", async () => { const f = await fresh("sex"); const a = ws("ws-h3dup"); const b = ws("ws-h3dup"); try { await a.attachInstance("shop", f); await b.attachInstance("shop", f); } finally { await a.destroy({ discard: true }).catch(() => {}); await b.destroy({ discard: true }).catch(() => {}); } });
  add("SANDBOX_MISSING", async () => { const f = await fresh("sms"); const w = ws("ws-h3none"); try { await w.attachInstance("shop", f, { resume: true }); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("INVALID_SANDBOX_NAME", async () => { const f = await fresh("isn"); const w = ws("bad-name"); try { await w.attachInstance("shop", f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("UNSAVED_WORK", async () => { const f = await fresh("uw"); const w = ws("ws-h3uw"); try { await w.attachInstance("shop", f); await w.executeInstance("shop", "INSERT INTO products VALUES (2,'x',1)"); await w.mergeBack(); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("SOURCE_DIRTY", async () => {
    const f = await fresh("sd"); const w = ws("ws-h3sd");
    try {
      await w.attachInstance("shop", f); await w.executeInstance("shop", "INSERT INTO products VALUES (2,'x',1)"); await w.saveWork("x");
      raw(`${f}@main`, "INSERT INTO products VALUES (3,'dirty',1)", [], { exec: true });
      await w.mergeBack();
    } finally { await w.destroy({ discard: true }).catch(() => {}); raw(`${f}@main`, "SELECT dolt_reset('--hard')"); }
  });
  add("UNMERGED_WORK", async () => { const f = await fresh("um"); const w = ws("ws-h3um"); try { await w.attachInstance("shop", f); await w.executeInstance("shop", "INSERT INTO products VALUES (2,'x',1)"); await w.saveWork("x"); await w.destroy(); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("TRANSACTION_CONTROL_NOT_ALLOWED", async () => { const f = await fresh("tc"); const w = ws("ws-h3tc"); try { await w.attachInstance("shop", f); await w.executeInstance("shop", "BEGIN"); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("NOT_ALLOWED_IN_WORKSPACE", async () => { const f = await fresh("nai"); const w = ws("ws-h3nai"); try { await w.attachInstance("shop", f); await w.queryInstance("shop", "SELECT dolt_checkout('other')"); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("FILE_NOT_FOUND", async () => { const w = ws("ws-h3fnf"); try { await w.attachInstance("shop", path.join(dir, "missing.db")); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("FILE_EXISTS", async () => { const f = await fresh("fe"); await L.createDatabase(f, { schema: SCHEMA }); });
  add("FILE_IN_USE", async () => { const f = await fresh("fiu"); const w = ws("ws-h3fiu"); try { await w.attachInstance("shop", f); await L.compactDatabase(f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("UNSUPPORTED_DATABASE", async () => { const w = ws("ws-h3usd"); try { await w.attachInstance("shop", ":memory:"); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("UNSUPPORTED_DRIVER", async () => { const f = await fresh("ud"); const w = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h3ud" }, brokenDriver()); try { await w.attachInstance("shop", f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("NOT_A_DOLTLITE_DATABASE", async () => { const f = path.join(dir, "text.db"); fs.writeFileSync(f, "this is not a database\n"); const w = ws("ws-h3nad"); try { await w.attachInstance("shop", f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("NOT_A_DOLTLITE_DATABASE (stock SQLite)", async () => { const f = path.join(dir, "stock.db"); const s = new StockSqlite(f); s.exec("CREATE TABLE t(a)"); s.close(); const w = ws("ws-h3stk"); try { await w.attachInstance("shop", f); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("FOLDER_NOT_FOUND", async () => { await L.listDatabases(path.join(dir, "no-such-folder")); });
  add("BRANCH_EXISTS", async () => { const f = await fresh("be"); await L.createBranch(f, "other", { from: "main" }); });
  add("BRANCH_MISSING", async () => { const f = await fresh("bm"); await L.deleteBranch(f, "nope"); });
  add("INVALID_BRANCH_NAME", async () => { const f = await fresh("ibn"); await L.createBranch(f, "a b", { from: "main" }); });
  add("BRANCH_PROTECTED", async () => { const f = await fresh("bp"); await L.deleteBranch(f, "main"); });
  add("BRANCH_IN_USE", async () => { const f = await fresh("biu"); const w = new L.Workspace({ committer: COMMITTER, sandboxBranchName: "ws-h3biu" }); try { await w.attachInstance("shop", f, { sourceBranch: "other" }); await L.deleteBranch(f, "other"); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("REVISION_MISSING", async () => { const f = await fresh("rm"); await L.createBranch(f, "h3-x", { from: "nope" }); });
  add("SANDBOX_NOT_ALLOWED", async () => { const f = await fresh("sna"); const w = ws("ws-h3sna"); try { await w.attachInstance("shop", f); await L.deleteBranch(f, "ws-h3sna", { prefix: "ws-" }); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  add("INVALID_ARGUMENT", async () => { const f = await fresh("ia"); const w = ws("ws-h3ia"); try { await w.attachInstance("shop", f); await w.queryInstance("shop", "SELECT 1; SELECT 2"); } finally { await w.destroy({ discard: true }).catch(() => {}); } });
  return t;
}

/** Runs one trigger; returns what happened. */
export async function runTrigger(t, dir) {
  const want = t.code.split(" ")[0];
  try { await t.fn(); return { want, got: "no error", err: null }; }
  catch (e) { return { want, got: e?.code ?? e?.name ?? "non-error", err: e, lib: e?.name === "LibraryError", leak: leaks(e, dir) }; }
}

/** A workspace merge refused by conflicts: WorkspaceOperationError, checked for leaks like the others. */
export async function conflictError(dir) {
  const f = path.join(dir, "wo.db");
  await L.createDatabase(f, { schema: SCHEMA, commitMessage: "schema", committer: COMMITTER });
  raw(f, "INSERT INTO products VALUES (1,'seed',100)", [], { exec: true }); raw(f, "SELECT dolt_commit('-Am', 'seed')");
  const a = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h3woa" });
  const b = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h3wob" });
  try {
    await a.attachInstance("shop", f); await b.attachInstance("shop", f);
    await a.executeInstance("shop", "UPDATE products SET name = 'a' WHERE id = 1"); await a.saveWork("a");
    await b.executeInstance("shop", "UPDATE products SET name = 'b' WHERE id = 1"); await b.saveWork("b");
    await b.mergeBack();
    try { await a.mergeBack(); return { err: null }; }
    catch (e) { return { err: e, name: e?.name, leak: leaks(e, dir), hasOperation: e?.operation, hasReports: Array.isArray(e?.reports) }; }
  } finally { await a.destroy({ discard: true }).catch(() => {}); await b.destroy({ discard: true }).catch(() => {}); }
}
