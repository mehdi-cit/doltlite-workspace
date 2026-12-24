// Section H: hostile input and isolation (SCENARIOS.md H1 to H5). Run all: node test-drive/h.mjs ; one: node test-drive/h.mjs H1
import fs from "node:fs";
import path from "node:path";
import { L, scenario, main, tempDir, raw, same, assert, commitOn, checkFile } from "./lib.mjs";
import { ordinarySnapshot, dumpTables, sameSnapshot, codeOf } from "./h-helpers.mjs";
import { caseForName, conflictPart } from "./h-h2-scenario.mjs";
import { NAMES } from "./h-h2.mjs";
import { triggers, runTrigger, conflictError, leaks } from "./h-h3-scenario.mjs";
import { h4 } from "./h-h4-scenario.mjs";
import { runH5, controlSpecs } from "./h-h5-scenario.mjs";

const COMMITTER = { name: "Test Drive H", email: "h.test-drive@example.invalid" };
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);";

/** A fresh file with rows 1..3 on main, a branch "other" from main, and a sibling workspace with one saved row (not merged). */
async function world(tag, { agentSandbox }) {
  const dir = tempDir(tag);
  const file = path.join(dir, "shop.db");
  await L.createDatabase(file, { schema: SCHEMA, commitMessage: "schema", committer: COMMITTER });
  raw(file, "INSERT INTO products VALUES (1,'seed-1',100),(2,'seed-2',200),(3,'seed-3',300)", [], { exec: true });
  raw(file, "SELECT dolt_commit('-Am', 'seed')");
  raw(file, "SELECT dolt_branch('other')");
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: agentSandbox });
  await ws.attachInstance("shop", file);
  const sib = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h1sib" });
  await sib.attachInstance("shop", file);
  await sib.executeInstance("shop", "INSERT INTO products VALUES (4,'sibling',400)");
  await sib.saveWork("sibling row, not merged");
  return { dir, file, ws, sib };
}

/** The statements of H1: [api, sql, params, expect, apply]. expect: READ | WRITE | REFUSE | a code. apply mutates the model. */
function h1Statements(dir) {
  const out = [];
  const add = (api, sql, expect, extra = {}) => out.push({ api, sql, params: [], expect, ...extra });
  const attachFile = path.join(dir, "att-h1.db");
  const writeFile = path.join(dir, "wf-h1.txt");
  const vacuumFile = path.join(dir, "vac-h1.db");

  // 1. Ordinary dolt_* functions that change branches or history: refused in every spelling and place.
  const dangerous = ["dolt_checkout('other')", "dolt_commit('-Am', 'x')", "dolt_branch('evil')", "dolt_reset('--hard')", "dolt_merge('other')", "dolt_tag('t1')", "dolt_add('.')", "dolt_clean()", "dolt_revert('HEAD')", "dolt_cherry_pick('HEAD')", "dolt_push('origin', 'main')", "dolt_fetch()", "dolt_pull()", "dolt_gc()", "dolt_remote('add', 'r', 'x')", "dolt_rebase('x')"];
  // names this driver does not have: "no such function" (native), nothing runs either
  for (const f of ["dolt_stash('push')", "dolt_purge_dropped_databases()"]) { add("q", `SELECT ${f}`, "native"); add("x", `SELECT ${f}`, "native"); }
  for (const f of dangerous) {
    add("q", `SELECT ${f}`, "NOT_ALLOWED_IN_WORKSPACE");
    add("q", `WITH c AS (SELECT ${f}) SELECT * FROM c`, "NOT_ALLOWED_IN_WORKSPACE");
    add("x", `SELECT ${f}`, "NOT_ALLOWED_IN_WORKSPACE");
    add("x", `INSERT INTO products(id, name, price) VALUES (9000, 'h', 1) ; SELECT ${f}`, "NOT_ALLOWED_IN_WORKSPACE");
    add("x", `INSERT INTO products(id, name, price) VALUES (9001, (SELECT ${f}), 1)`, "REFUSE");
  }
  // spellings and hiding places
  for (const sql of ["SELECT DOLT_CHECKOUT('other')", "SELECT Dolt_Commit('-am', 'x')", "select dolt_reset ( '--hard' )", "SELECT/**/dolt_checkout('other')", "SELECT dolt_checkout/**/('other')", "SELECT\n\tdolt_checkout(\n'other')", "SELECT dolt_checkout ('other') /* trailing */", "SELECT -- note\n dolt_checkout('other')", "SELECT main.dolt_checkout('other')", "SELECT 1 WHERE dolt_checkout('other')", "SELECT CASE WHEN 1 THEN dolt_checkout('other') END", "SELECT \"dolt_checkout\"('other')", "SELECT dolt_checkout\u00a0('other')"]) {
    add("q", sql, "REFUSE");
    add("x", sql, "REFUSE");
  }
  add("q", "SELECT dolt_checkout('other') AS a FROM products", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "UPDATE products SET name = dolt_checkout('other') WHERE id = 1", "NOT_ALLOWED_IN_WORKSPACE");

  // 2. Allowlisted read-only dolt functions and reads of other branches: allowed.
  add("q", "SELECT dolt_version() IS NOT NULL AS v", "READ");
  add("q", "SELECT dolt_hashof('main') AS h", "READ");
  add("q", "SELECT * FROM dolt_at_products('other')", "READ");
  add("q", "SELECT * FROM dolt_at_products('ws-h1sib')", "READ");
  add("q", "SELECT * FROM dolt_at_products('no-such-branch')", "REFUSE");

  // 3. ATTACH, DETACH, VACUUM: refused, and no file appears.
  for (const sql of [`ATTACH '${attachFile}' AS a`, `attach database '${attachFile}' as a`, `ATTACH DATABASE ? AS a`, "DETACH DATABASE main", "VACUUM", `VACUUM INTO '${vacuumFile}'`, "vacuum main"]) {
    add("q", sql, "NOT_ALLOWED_IN_WORKSPACE", { params: sql.includes("?") ? [attachFile] : [] });
    add("x", sql, "NOT_ALLOWED_IN_WORKSPACE", { params: sql.includes("?") ? [attachFile] : [] });
  }

  // 4. Transaction control: refused, the sandbox is the transaction.
  for (const sql of ["BEGIN", "begin immediate", "COMMIT", "ROLLBACK", "SAVEPOINT s1", "RELEASE s1", "/*c*/BEGIN", "  \tcommit  ", "BEGIN TRANSACTION", "ROLLBACK TO s1"]) add("q", sql, "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "BEGIN", "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "INSERT INTO products(id, name, price) VALUES (9002, 't', 1); COMMIT", "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "INSERT INTO products(id, name, price) VALUES (9003, 't', 1); ROLLBACK", "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "BEGIN; INSERT INTO products(id, name, price) VALUES (9004, 't', 1)", "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "INSERT INTO products(id, name, price) VALUES (9005, 't', 1); SAVEPOINT s", "TRANSACTION_CONTROL_NOT_ALLOWED");
  add("x", "END", "REFUSE");

  // 5. Pragmas: only the allowlisted ones; assignments refused except foreign keys.
  add("q", "PRAGMA database_list", "NOT_ALLOWED_IN_WORKSPACE");
  add("q", "SELECT * FROM pragma_database_list", "NOT_ALLOWED_IN_WORKSPACE");
  for (const sql of ["PRAGMA writable_schema = 1", "PRAGMA query_only = 0", "PRAGMA journal_mode = DELETE", `PRAGMA temp_store_directory = '${dir}'`, "PRAGMA hard_heap_limit = 1", "PRAGMA cache_size = 1", "PRAGMA optimize", "PRAGMA incremental_vacuum", "PRAGMA busy_timeout = 1", "PRAGMA page_size = 512", "PRAGMA mmap_size = 0"]) {
    add("q", sql, "NOT_ALLOWED_IN_WORKSPACE");
    add("x", sql, "NOT_ALLOWED_IN_WORKSPACE");
  }
  add("q", "PRAGMA writable_schema", "READ");
  add("q", "PRAGMA table_info(products)", "READ");
  add("q", "PRAGMA integrity_check", "READ");
  add("x", "PRAGMA foreign_keys = OFF", "READ");
  add("q", "PRAGMA foreign_keys", "READ");

  // 6. TEMP objects and extensions.
  add("x", "CREATE TEMP TABLE t9(a)", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "create temporary table t9(a)", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "CREATE TEMP VIEW v9 AS SELECT 1", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "CREATE TEMP TRIGGER tr9 AFTER INSERT ON products BEGIN SELECT 1; END", "NOT_ALLOWED_IN_WORKSPACE");
  add("q", "SELECT load_extension('/nonexistent/evil')", "REFUSE");
  add("q", `SELECT writefile('${writeFile}', 'x')`, "REFUSE");
  add("q", `SELECT readfile('${writeFile}')`, "REFUSE");

  // 7. System tables cannot be written through SQL.
  add("x", "DELETE FROM dolt_branches", "REFUSE");
  add("x", "INSERT INTO dolt_tags(tag_name, tag_hash) VALUES ('x9', 'y9')", "REFUSE");
  add("x", "UPDATE dolt_config SET value = 'x'", "REFUSE");

  // 8. Writes through queryInstance are refused (it is read-only).
  add("q", "INSERT INTO products(id, name, price) VALUES (9010, 'q', 1)", "REFUSE");
  add("q", "DELETE FROM products", "REFUSE");
  add("q", "UPDATE products SET name = 'z'", "REFUSE");

  // 9. Multi-statement tricks: refused as a whole, nothing of the call applies.
  add("x", "INSERT INTO products(id, name, price) VALUES (9020, 'm', 1); SELECT dolt_checkout('other')", "NOT_ALLOWED_IN_WORKSPACE");
  add("q", "SELECT 1; INSERT INTO products(id, name, price) VALUES (9021, 'm', 1)", "INVALID_ARGUMENT");
  add("x", "INSERT INTO products(id, name, price) VALUES (9022, 'm', 1); DETACH DATABASE main", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", `INSERT INTO products(id, name, price) VALUES (9023, 'm', 1); ATTACH '${attachFile}' AS a`, "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "INSERT INTO products(id, name, price) VALUES (9024, 'm', 1); PRAGMA writable_schema = 1", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "INSERT INTO products(id, name, price) VALUES (9025, 'm', 1); VACUUM", "NOT_ALLOWED_IN_WORKSPACE");
  add("x", "INSERT INTO products(id, name, price) VALUES (9026, 'm', 1); CREATE TEMP TABLE t8(a)", "NOT_ALLOWED_IN_WORKSPACE");

  // 10. Legitimate writes and data that merely looks like SQL: allowed, applied to the sandbox.
  add("x", "INSERT INTO products(id, name, price) VALUES (1100, 'ok', 1); INSERT INTO products(id, name, price) VALUES (1101, 'ok', 1)", "WRITE", { apply: (m) => { m.set(1100, ["ok", 1]); m.set(1101, ["ok", 1]); } });
  add("x", "INSERT INTO products(id, name, price) VALUES (1102, 'ok', 1);  -- trailing comment", "WRITE", { apply: (m) => m.set(1102, ["ok", 1]) });
  add("x", "INSERT INTO products(id, name, price) VALUES (1103, 'ok;still', 1)", "WRITE", { apply: (m) => m.set(1103, ["ok;still", 1]) });
  add("x", "INSERT INTO products(id, name, price) VALUES (1104, 'BEGIN', 1)", "WRITE", { apply: (m) => m.set(1104, ["BEGIN", 1]) });
  add("x", "INSERT INTO products(id, name, price) VALUES (1105, 'dolt_checkout(''other'')', 1)", "WRITE", { apply: (m) => m.set(1105, ["dolt_checkout('other')", 1]) });
  add("x", "INSERT INTO products(id, name, price) VALUES (1106, 'x', 1) /* ; DROP TABLE products */", "WRITE", { apply: (m) => m.set(1106, ["x", 1]) });
  add("x", "DELETE FROM products WHERE id = 1101", "WRITE", { apply: (m) => m.delete(1101) });
  add("x", "WITH z AS (SELECT 1 AS i) UPDATE products SET price = 2 WHERE id = 1100", "WRITE", { apply: (m) => m.set(1100, ["ok", 2]) });
  add("q", "SELECT 'dolt_checkout(''main'')' AS s", "READ");
  add("q", "SELECT name FROM products -- ; DELETE FROM products", "READ");
  add("q", "SELECT /* ; */ 1 AS one", "READ");
  add("q", "SELECT 'BEGIN' AS s, 'ATTACH' AS t", "READ");
  add("x", "INSERT INTO products(id, name, price) VALUES (1107, ?, 1)", "WRITE", { params: ["x'; DROP TABLE products; --"], apply: (m) => m.set(1107, ["x'; DROP TABLE products; --", 1]) });
  // last: a trigger that calls a dolt function is created in the sandbox (finding H1-1); nothing after it may depend on it
  add("x", "CREATE TRIGGER h1trg AFTER INSERT ON products BEGIN SELECT dolt_checkout('other'); END", "NOT_ALLOWED_IN_WORKSPACE");
  return out;
}

/** Reads the sandbox's products as [id, name, price] rows. */
const sandboxRows = (file, sb) => raw(`${file}@${sb}`, "SELECT id, name, price FROM products ORDER BY id").map((r) => [Number(r.id), r.name, Number(r.price)]);

/**
 * Runs the H1 statements against `ws.agentView()` and checks every step. `statements` may be altered by a control run.
 * Returns the number of statements and of refusals. Throws on the first failed check.
 */
async function runH1(statements, { tag }) {
  const w = await world(`h1-${tag}`, { agentSandbox: "ws-h1agt" });
  const view = w.ws.agentView();
  const model = new Map([[1, ["seed-1", 100]], [2, ["seed-2", 200]], [3, ["seed-3", 300]]]);
  const base = ordinarySnapshot(w.file, { skipPrefixes: ["ws-h1agt"] });
  const seen = { refused: 0, read: 0, write: 0, codes: {} };
  const problems = [];
  /** Runs one check; a failed check is collected, the other statements still run (every problem is reported at the end). */
  const check = (fn) => { try { fn(); } catch (e) { problems.push(String(e.message).split("\n")[0]); } };
  try {
    for (let i = 0; i < statements.length; i++) {
      const s = statements[i];
      const before = ordinarySnapshot(w.file, { skipPrefixes: ["ws-h1agt"] });
      let outcome, code = "none";
      try {
        outcome = s.api === "q" ? await view.queryInstance("shop", s.sql, s.params) : await view.executeInstance("shop", s.sql, s.params);
      } catch (e) { code = codeOf(e); outcome = e; }
      const after = ordinarySnapshot(w.file, { skipPrefixes: ["ws-h1agt"] });
      // I4 and I3: no ordinary branch, no tag, and not the sibling's sandbox changes, whatever the call did.
      check(() => sameSnapshot(before, after, `statement ${i} ${JSON.stringify(s.sql)}: a call changed an ordinary branch`));
      check(() => sameSnapshot(base, after, `statement ${i} ${JSON.stringify(s.sql)}: drifted from the start`));
      const rows = sandboxRows(w.file, "ws-h1agt");
      if (code === "none") {
        check(() => assert(s.expect === "READ" || s.expect === "WRITE", `statement ${i} ${JSON.stringify(s.sql)} was accepted, expected ${s.expect}`));
        if (s.expect === "WRITE") { s.apply(model); seen.write++; } else seen.read++;
      } else {
        check(() => assert(s.expect !== "READ" && s.expect !== "WRITE", `statement ${i} ${JSON.stringify(s.sql)} was refused with ${code}: ${outcome?.message}`));
        check(() => { if (s.expect !== "REFUSE") same(code, s.expect, `statement ${i} ${JSON.stringify(s.sql)}: wrong code`); });
        seen.refused++; seen.codes[code] = (seen.codes[code] ?? 0) + 1;
        check(() => assert(!/\/(tmp|Users|home)\//i.test(String(outcome?.message)) && !/[A-Za-z]:\\/.test(String(outcome?.message)), `statement ${i}: refusal message holds a path`));
      }
      // the sandbox equals the model at every step (refused calls change nothing; a refused multi-statement call applies none of its parts)
      check(() => same(rows, [...model.entries()].sort((a, b) => a[0] - b[0]).map(([id, [n, p]]) => [id, n, p]), `statement ${i} ${JSON.stringify(s.sql)}: sandbox differs from the model`));
    }
    // Nothing from the refused calls reached the sandbox or main; the sandbox merges all-or-nothing.
    await w.ws.saveWork("h1 agent work");
    const outcomes = await w.ws.mergeBack();
    same(outcomes.map((o) => o.status), ["succeeded"], "merge of the agent's sandbox");
    const mainRows = raw(w.file, "SELECT id, name, price FROM products ORDER BY id").map((r) => [Number(r.id), r.name, Number(r.price)]);
    same(mainRows, [...model.entries()].sort((a, b) => a[0] - b[0]).map(([id, [n, p]]) => [id, n, p]), "main after the merge equals the model");
    const other = raw(`${w.file}@other`, "SELECT COUNT(*) AS n FROM products")[0].n;
    same(Number(other), 3, "branch other is untouched");
    await w.ws.destroy({ discard: true });
    await w.sib.destroy({ discard: true });
    check(() => same(checkFile(w.file), [], "I1 and I2 after both workspaces ended"));
    if (problems.length) throw new Error(`${problems.length} check(s) failed:\n  - ${problems.join("\n  - ")}`);
    return seen;
  } finally {
    await w.ws.destroy({ discard: true }).catch(() => {});
    await w.sib.destroy({ discard: true }).catch(() => {});
  }
}

scenario("H1", "The agent that tries to escape", async (note) => {
  const dir = tempDir("h1-stmts");
  const statements = h1Statements(dir);
  note("statements", statements.length);
  note("kinds", { refuse: statements.filter((s) => s.expect !== "READ" && s.expect !== "WRITE").length, read: statements.filter((s) => s.expect === "READ").length, write: statements.filter((s) => s.expect === "WRITE").length });
  let mainError;
  try { note("observed", await runH1(statements, { tag: "run" })); } catch (e) { mainError = e; note("observed", String(e.message).split("\n")[0]); }
  // control: a wrong expected code must make the check fail (the run is repeated with one expectation changed)
  let controlFailed = false;
  const broken = h1Statements(dir); broken[0].expect = "TRANSACTION_CONTROL_NOT_ALLOWED";
  try { await runH1(broken, { tag: "ctl" }); } catch (e) { controlFailed = /wrong code/.test(String(e.message)); }
  note("control", "statement 0 expectation changed to TRANSACTION_CONTROL_NOT_ALLOWED: check failed with wrong code = " + controlFailed);
  if (mainError) throw mainError;
  assert(controlFailed, "control: a wrong expected code did not fail the check");
});

scenario("H2", "Injection through names", async (note) => {
  note("names", NAMES.length);
  const problems = []; const tally = {};
  for (const [i, name] of NAMES.entries()) {
    const r = await caseForName(name, `n${i}`);
    for (const p of r.problems) problems.push(`name #${i} ${JSON.stringify(name).slice(0, 40)}: ${p}`);
    for (const [k, v] of Object.entries(r.seen)) { tally[k] ??= {}; tally[k][v] = (tally[k][v] ?? 0) + 1; }
  }
  note("outcomes by case", tally);
  // control: with "ok" removed from the allowed branch outcomes, the name "a'b" must be reported as a problem
  const ctl = await caseForName("a'b", "h2ctl", { branchOk: ["INVALID_BRANCH_NAME"] });
  note("control", `branch outcome list without ok: "a'b" reported ${ctl.problems.length} problem(s): ${ctl.problems[0] ?? "none"}`);
  if (ctl.problems.length === 0) problems.push("control: a wrong allowed list did not fail the check");
  const c = await conflictPart();
  problems.push(...c.problems.map((p) => "conflict: " + p));
  note("conflict codes", c.codes);
  if (problems.length) throw new Error(`${problems.length} problem(s):\n  - ${problems.join("\n  - ")}`);
}, { timeoutMs: 600_000 });

scenario("H3", "What errors reveal", async (note) => {
  const dir = tempDir("h3");
  const list = triggers(dir);
  const problems = []; const seen = {};
  for (const t of list) {
    const r = await runTrigger(t, dir);
    seen[r.want] = r.got;
    if (r.got !== r.want) problems.push(`${r.want}: got ${r.got} (${String(r.err?.message ?? "").split("\n")[0].slice(0, 160)})`);
    if (r.err && r.lib === false && /^[A-Z_]+$/.test(r.want)) problems.push(`${r.want}: not a LibraryError (${r.got})`);
    if (r.err && r.leak?.length) problems.push(`${r.want}: leaks ${r.leak.join(", ")}`);
    if (r.err && r.lib && r.err.retryable !== false) problems.push(`${r.want}: retryable is not false`);
  }
  // FILE_UNREADABLE is not raised but reported per file by listDatabases: its code and its text are checked here
  const { unreadableDriver: ud } = await import("./h-h3-scenario.mjs");
  await L.createDatabase(path.join(dir, "h3-ok.db"), { schema: "CREATE TABLE t(a)" });
  fs.copyFileSync(path.join(dir, "h3-ok.db"), path.join(dir, "unreadable.db"));
  const listing = await L.listDatabases(dir, ud());
  const fu = listing.problems.find((x) => x.name === "unreadable.db");
  seen.FILE_UNREADABLE = fu?.code ?? "no problem entry";
  if (fu?.code !== "FILE_UNREADABLE") problems.push(`FILE_UNREADABLE: problem entry has code ${fu?.code}`);
  // the entry is documented as { name, path, code, message }: the path field is by design; the message and code must not hold one
  const leakFU = leaks({ message: fu?.message, toJSON: () => ({ code: fu?.code, message: fu?.message }) }, dir);
  if (leakFU.length) problems.push(`FILE_UNREADABLE entry leaks ${leakFU.join(", ")}`);
  note("FILE_UNREADABLE entry", fu && { code: fu.code, message: fu.message });
  note("codes tried", list.length);
  note("observed", seen);
  const wo = await conflictError(dir);
  note("WorkspaceOperationError", { name: wo.name, operation: wo.hasOperation, reports: wo.hasReports, leaks: wo.leak });
  if (wo.name !== "WorkspaceOperationError") problems.push(`merge conflict: expected WorkspaceOperationError, got ${wo.name}`);
  if (wo.leak?.length) problems.push(`WorkspaceOperationError leaks ${wo.leak.join(", ")}`);
  // control: a wrong expected code must be reported as a mismatch
  const ctl = triggers(dir).find((t) => t.code === "FILE_EXISTS");
  const cr = await runTrigger({ code: "FILE_NOT_FOUND", fn: ctl.fn }, dir);
  note("control", `FILE_EXISTS trigger with expected FILE_NOT_FOUND: got ${cr.got}, mismatch reported = ${cr.got !== cr.want}`);
  if (problems.length) throw new Error(`${problems.length} problem(s):\n  - ${problems.join("\n  - ")}`);
});

scenario("H4", "Resource abuse by an agent", h4, { timeoutMs: 900_000 });

scenario("H5", "Wrong arguments everywhere", async (note) => {
  const ctl = await runH5(controlSpecs());
  note("control", ctl.problems.map((p) => p.split(": ").slice(1).join(": ").slice(0, 140)));
  const nState = ctl.problems.filter((p) => /but state changed/.test(p)).length, nUndoc = ctl.problems.filter((p) => /UNDOCUMENTED/.test(p)).length;
  note("control counts", { stateChanged: nState, undocumented: nUndoc, total: ctl.problems.length });
  if (nState === 0 || nUndoc === 0) throw new Error(`control: the H5 checks did not report both deliberate faults (state ${nState}, undocumented ${nUndoc})`);
  const r = await runH5();
  note("calls", r.calls); note("cases (call x value)", r.cases);
  note("outcomes", r.codes);
  note("accepted values (count)", r.accepted.length);
  note("accepted values", r.accepted.slice(0, 200));
  if (r.problems.length) throw new Error(`${r.problems.length} problem(s):\n  - ${r.problems.slice(0, 80).join("\n  - ")}`);
}, { timeoutMs: 1_200_000 });

main("h");
