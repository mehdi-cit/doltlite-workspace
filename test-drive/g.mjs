import fs from "node:fs";
import path from "node:path";
import { L, DatabaseSync, scenario, main, tempDir, rng, raw, commitOn, checkFile, assert, same, sleep, retry, run, here } from "./lib.mjs";
import { SCHEMAS, placeOrder } from "./g-lib.mjs";

// Controls: each scenario ends by breaking an expected value or acting against the rule once, and records what its check reported.
let SABOTAGE = false;
function control(note, check) {
  SABOTAGE = true;
  try { check(); } catch (e) { note("control", String(e.message).split("\n")[0].slice(0, 200)); return; } finally { SABOTAGE = false; }
  throw new Error("CONTROL did not fail");
}
const head = (file, b = "main") => raw(file, "SELECT hash FROM dolt_branches WHERE name = ?", [b])[0]?.hash;
const thrown = async (p) => { try { await p; } catch (e) { return e; } return undefined; };

async function makeShop() {
  const dir = tempDir("g1"), files = {};
  for (const [k, schema] of Object.entries(SCHEMAS)) { files[k] = path.join(dir, `${k}.db`); await L.createDatabase(files[k], { schema }); }
  return { dir, files };
}
function checkShop(files, log, note) {
  const orders = raw(files.orders, "SELECT * FROM orders ORDER BY id"), lines = raw(files.orders, "SELECT * FROM lines ORDER BY order_id, product"), inv = raw(files.invoices, "SELECT * FROM invoices ORDER BY order_id");
  const good = log.filter((o) => o.merged).sort((a, b) => a.id - b.id);
  same(orders.map((o) => o.id), good.map((o) => o.id), "orders on main are exactly the accepted ones");
  same(inv.map((o) => [o.order_id, o.items]), good.map((o) => [o.id, o.picked.reduce((s, l) => s + l.qty, 0)]), "invoices");
  same(lines.map((l) => [l.order_id, l.product, l.qty]), good.flatMap((o) => [...o.picked].sort((a, b) => a.product - b.product).map((l) => [o.id, l.product, l.qty])), "lines");
  for (const p of raw(files.stock, "SELECT * FROM products")) same(p.stock, p.received - good.reduce((s, o) => s + o.picked.filter((l) => l.product === p.id).reduce((a, l) => a + l.qty, 0), 0) + (SABOTAGE ? 1 : 0), `stock of product ${p.id}`);
  assert(log.every((o) => (o.flaw === "none" ? o.merged : !o.merged)), "a broken order landed or a sound one did not: " + JSON.stringify(log.filter((o) => (o.flaw === "none") !== o.merged).slice(0, 3)));
  for (const f of Object.values(files)) same(checkFile(f), [], "checkFile " + path.basename(f));
  note("orders", `${log.length} placed, ${good.length} accepted, ${log.filter((o) => o.flaw !== "none").length} must be refused`);
}

scenario("G1", "Order entry over three files with validate rules, 5 clients", async (note) => {
  // in one process, 5 clients at once
  let { files } = await makeShop();
  const stats = {}, log = [];
  await Promise.all([1, 2, 3, 4, 5].map(async (c) => { const r = rng(c); for (let i = 0; i < 12; i++) log.push(await placeOrder(files, c * 1000 + i, c, r, stats)); }));
  checkShop(files, log, note);
  note("inProcess", JSON.stringify(stats));
  // 5 clients as 5 processes
  const shop = await makeShop();
  const out = await Promise.all([1, 2, 3, 4, 5].map((c) => run(path.join(here, "g-client.mjs"), [shop.dir, c, 12], { timeoutMs: 420_000 }).done));
  for (const o of out) assert(o.code === 0, "client failed: " + o.err.slice(-800));
  const parsed = out.map((o) => JSON.parse(o.out));
  checkShop(shop.files, parsed.flatMap((p) => p.log), note);
  control(note, () => checkShop(shop.files, parsed.flatMap((p) => p.log), () => {}));
  note("processes", JSON.stringify(parsed.reduce((s, p) => { for (const [k, v] of Object.entries(p.stats)) s[k] = (s[k] ?? 0) + v; return s; }, {})));
}, { timeoutMs: 600_000 });

scenario("G2", "One file of four is the problem", async (note) => {
  const PROBLEMS = ["conflict", "dirty source", "write lock", "read lock", "write lock in another process", "missing source branch", "unique violation"];
  let cases = 0; const reports = [], wrong = [];
  for (const problem of PROBLEMS) for (let bad = 0; bad < 4; bad++) {
    const dir = tempDir("g2"), files = [0, 1, 2, 3].map((i) => path.join(dir, `file${i}.db`));
    for (const f of files) { await L.createDatabase(f, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, u TEXT UNIQUE); INSERT INTO t VALUES(1,'a','x')" }); await L.createBranch(f, "staging", { from: "main" }); }
    const ws = new L.Workspace({ defaultSourceBranch: "staging", busyTimeoutMs: 400 });
    for (const [i, f] of files.entries()) await ws.attachInstance(`i${i}`, f);
    for (const i of [0, 1, 2, 3]) { await ws.executeInstance(`i${i}`, "UPDATE t SET v = 'mine' WHERE id = 1"); await ws.executeInstance(`i${i}`, "INSERT INTO t VALUES (2, 'new', 'mine')"); }
    await ws.saveWork("edit");
    const file = files[bad]; let repair, holder;
    if (problem === "conflict") { commitOn(file, "staging", "UPDATE t SET v = 'theirs' WHERE id = 1"); repair = () => commitOn(file, "staging", "UPDATE t SET v = 'a' WHERE id = 1"); }
    if (problem === "unique violation") { commitOn(file, "staging", "INSERT INTO t VALUES (3, 'p', 'mine')"); repair = () => commitOn(file, "staging", "DELETE FROM t WHERE id = 3"); }
    if (problem === "dirty source") { raw(`${file}@staging`, "INSERT INTO t VALUES (9, 'half', 'h')"); repair = () => raw(`${file}@staging`, "DELETE FROM t WHERE id = 9"); }
    if (problem === "write lock" || problem === "read lock") {
      const d = new DatabaseSync(`${file}@staging`); d.exec(problem === "write lock" ? "BEGIN IMMEDIATE; INSERT INTO t VALUES (8,'l','l')" : "BEGIN; SELECT * FROM t"); if (problem === "read lock") d.prepare("SELECT * FROM t").all();
      repair = () => { d.exec("ROLLBACK"); d.close(); };
    }
    if (problem === "write lock in another process") {
      holder = run(path.join(here, "g-hold.mjs"), [`${file}@main`]);
      await new Promise((r) => holder.child.stdout.once("data", r));
      repair = async () => { holder.child.kill(); await holder.done; };
    }
    if (problem === "missing source branch") { const at = head(file, "staging"); raw(file, "SELECT dolt_branch('-D', 'staging')"); repair = () => raw(file, "SELECT dolt_branch('staging', ?)", [at]); }
    const heads = () => files.map((f) => [head(f, "staging"), head(f, ws.sandboxBranchName), head(f, "main")]);
    const before = heads();
    const calls = [["mergeBack", () => ws.mergeBack()], ["previewMerge", () => ws.previewMerge()]];
    if (["conflict", "missing source branch", "unique violation"].includes(problem)) calls.push(["syncFromSource", () => ws.syncFromSource()]);
    let succeededAnyway = false;
    for (const [name, call] of calls) {
      let result; const e = await thrown(call().then((x) => { result = x; }));
      same(heads(), before.map((h, i) => (!e && name === "mergeBack" ? heads()[i] : h)), `${problem} in file${bad}: ${name} moved a branch`);
      const label = `${problem} in file${bad}: ${name}`;
      if (!e) {
        if (name === "previewMerge" && ["conflict", "unique violation"].includes(problem)) { same(result.instances.filter((x) => x.dataConflicts.length || x.constraintViolations.length).map((x) => x.instanceId), [`i${bad}`], label + " names the file"); continue; }
        if (problem === "read lock") { succeededAnyway = true; reports.push(label + " succeeded (a reader does not block)"); break; }
        wrong.push(label + " succeeded"); succeededAnyway = true; break;
      }
      const named = [e.instanceId, ...(e.outcomes ?? []).filter((o) => o.status === "failed").map((o) => o.instanceId)].filter(Boolean);
      const text = `${e.code ?? e.name}/${L.refusalOf(e)} named=${[...new Set(named)]} retryable=${e.retryable ?? e.outcomes?.some((o) => o.error?.retryable)}`;
      if (bad === 2) reports.push(`${label}: ${text}: ${e.message.slice(0, 170)}`);
      if (!(named.length === 1 && named[0] === `i${bad}`) && !e.message.includes(`i${bad}`)) wrong.push(`${label}: the report does not name the file: ${text} ${e.message.slice(0, 200)}`);
      if (!(e instanceof L.LibraryError) && !(e instanceof L.WorkspaceOperationError) && typeof e.retryable !== "boolean") wrong.push(`${label}: undocumented error ${e.message}`);
      if (name === "mergeBack") same(heads(), before, label);
    }
    await repair();
    if (!succeededAnyway) {
      const e = await thrown(ws.mergeBack());
      assert(!e, `${problem} in file${bad}: after the repair mergeBack still fails: ${e?.message}`);
      for (const f of files) same(raw(`${f}@staging`, "SELECT v FROM t WHERE id IN (1,2) ORDER BY id").map((x) => x.v), ["mine", SABOTAGE ? "x" : "new"], "merged after repair " + path.basename(f));
    }
    await ws.destroy({ discard: true });
    for (const f of files) same(checkFile(f), [], `${problem}: checkFile`);
    cases++;
  }
  note("cases", cases);
  { // control: a commit in one file must be seen by the head comparison
    const f = path.join(tempDir("g2c"), "c.db"); await L.createDatabase(f, { schema: "CREATE TABLE t(x)" });
    const was = head(f); commitOn(f, "main", "INSERT INTO t VALUES (1)");
    control(note, () => same(head(f), SABOTAGE ? was : "", "a branch moved"));
  }
  note("reportsForFile2", reports);
  assert(wrong.length === 0, wrong.join("\n"));
}, { timeoutMs: 600_000 });

scenario("G3", "The slow rule, 100 times each", async (note) => {
  const dir = tempDir("g3"), files = [0, 1].map((i) => path.join(dir, `s${i}.db`));
  for (const f of files) await L.createDatabase(f, { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  for (const [i, f] of files.entries()) await ws.attachInstance(`i${i}`, f);
  for (const i of [0, 1]) await ws.executeInstance(`i${i}`, "INSERT INTO t VALUES (1)");
  await ws.saveWork("e");
  const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
  const late = []; // what a validate that runs past its limit could still do
  const lateCalls = async (view) => {
    const q = await thrown(view.query("i0", "SELECT 1")), w = await thrown(ws.executeInstance("i0", "INSERT OR IGNORE INTO t VALUES (500)"));
    late.push([q?.code ?? "allowed", w?.code ?? "allowed"].join("/"));
  };
  const KINDS = {
    slow: async () => { await sleep(45); return []; },
    "never ending": () => new Promise(() => {}),
    blocking: () => { busy(30); return []; },
    "blocking then throws": () => { busy(30); throw new Error("too late"); },
    "late refusal": async () => { await sleep(45); return ["no"]; },
    "late throw": async () => { await sleep(45); throw new Error("late"); },
    "late calls": async (view) => { await sleep(45); await lateCalls(view); return []; },
    throwing: () => { throw new Error("rule crashed"); },
    "rejecting at once": async () => { throw new Error("rule crashed"); },
    "throws non-error": () => { throw null; }
  };
  const timers = () => process.getActiveResourcesInfo().filter((x) => x === "Timeout").length;
  const listeners = () => process.eventNames().reduce((s, n) => s + process.listenerCount(n), 0);
  const t0 = timers(), l0 = listeners(), before = files.map((f) => head(f));
  const seen = {};
  for (const [kind, validate] of Object.entries(KINDS)) for (let n = 0; n < 100; n++) {
    let e, threw = false;
    try { await ws.mergeBack({ validate, validateTimeoutMs: 15 }); } catch (x) { e = x; threw = true; }
    assert(threw, `${kind}: mergeBack succeeded`);
    const what = e?.timedOut ? "timeout" : e === null ? "null" : e.message.slice(0, 40);
    seen[`${kind} -> ${what}`] = (seen[`${kind} -> ${what}`] ?? 0) + 1;
    if (!/throwing|rejecting|non-error/.test(kind)) assert(e.timedOut === true && L.refusalOf(e) === "timeout", `${kind}: expected a timeout, got ${e?.message}`);
    same(files.map((f) => head(f)), before, `${kind}: a file changed`);
    // unlocked: another writer gets the write lock of every file at once
    for (const f of files) { const d = new DatabaseSync(f); try { d.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK"); } finally { d.close(); } }
  }
  await sleep(300);
  note("outcomes", JSON.stringify(seen));
  note("lateValidate view/workspace calls", JSON.stringify(late.reduce((s, x) => ((s[x] = (s[x] ?? 0) + 1), s), {})));
  note("timers before/after", `${t0}/${timers()}`); note("listeners before/after", `${l0}/${listeners()}`);
  assert(timers() <= t0, "timers left"); same(listeners(), l0, "listeners left");
  { const t = setTimeout(() => {}, 60_000); try { control(note, () => assert(timers() <= t0, "timers left (one was planted)")); } finally { clearTimeout(t); } }
  // usable and mergeable afterwards
  await ws.executeInstance("i0", "DELETE FROM t WHERE id = 500"); await ws.saveWork("clean");
  await ws.mergeBack(); await ws.destroy();
  for (const f of files) { same(raw(f, "SELECT id FROM t").map((x) => x.id), [1], "merged"); same(checkFile(f), [], "checkFile"); }
  assert(late.every((x) => x === "INVALID_ARGUMENT/INVALID_ARGUMENT"), "documented: the view of a late validate is closed and its calls that need a locked file fail with INVALID_ARGUMENT; got " + [...new Set(late)]);
}, { timeoutMs: 600_000 });

scenario("G4", "Overlapping sets merge at the same time", async (note) => {
  const SETS = ["123", "32", "24", "41"], ROUNDS = 50;
  const make = async () => {
    const dir = tempDir("g4"), files = [1, 2, 3, 4].map((i) => path.join(dir, `f${i}.db`));
    for (const f of files) await L.createDatabase(f, { schema: "CREATE TABLE t(k TEXT PRIMARY KEY, s TEXT, n INTEGER)" });
    return { dir, files };
  };
  const verify = (files) => files.forEach((f, i) => {
    const want = SETS.filter((s) => s.includes(String(i + 1))).flatMap((s) => Array.from({ length: ROUNDS }, (_, n) => `${s}-${n}`)).sort();
    if (SABOTAGE) want.push("zz");
    same(raw(f, "SELECT k FROM t ORDER BY k").map((x) => x.k).sort(), want, `every edit landed in f${i + 1}`);
    same(checkFile(f), [], "checkFile f" + (i + 1));
  });
  // 4 processes
  const a = await make(), startAt = Date.now() + 4000;
  const out = await Promise.all(SETS.map((s) => run(path.join(here, "g-set.mjs"), [a.dir, s, ROUNDS, startAt], { timeoutMs: 480_000 }).done));
  for (const [i, o] of out.entries()) assert(o.code === 0, `set ${SETS[i]} failed (${o.signal} ${o.timedOut}): ${o.err.slice(-900)}`);
  note("processes", out.map((o, i) => `${SETS[i]}: ${o.out.trim()}`));
  verify(a.files);
  // and 4 workspaces in one process
  const b = await make(); let slowest = 0, retries = 0;
  const all = await Promise.all(SETS.map(async (set) => { const ws = new L.Workspace({ defaultSourceBranch: "main" }); for (const i of set) await ws.attachInstance(`f${i}`, b.files[i - 1]); return ws; }));
  for (let n = 0; n < ROUNDS; n++) await Promise.all(all.map(async (ws, j) => {
    for (const i of SETS[j]) await ws.executeInstance(`f${i}`, "INSERT INTO t VALUES (?, ?, ?)", [`${SETS[j]}-${n}`, SETS[j], n]);
    await ws.saveWork("r"); const t = Date.now(); const m = await retry(() => ws.mergeBack()); retries += m.attempts - 1; slowest = Math.max(slowest, Date.now() - t);
  }));
  for (const ws of all) await ws.destroy();
  verify(b.files);
  control(note, () => verify(b.files));
  note("oneProcess", `${ROUNDS} rounds, ${retries} retries, slowest merge ${slowest} ms`);
  // two processes, same and opposite attach order: with one lock order neither may run into the busy timeout
  const order = await run(path.join(here, "g-repro-2.mjs"), [], { timeoutMs: 300_000 }).done;
  note("lockOrder", order.out.trim());
  assert(order.code === 0 && !/[1-9]\d* failed as busy/.test(order.out), "issue G-2, the lock order across processes follows the attach order: " + order.out.trim());
}, { timeoutMs: 600_000 });

await main("g");
