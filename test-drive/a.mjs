import path from "node:path";
import { L, scenario, main, raw, commitOn, checkFile, assert, same, rng, run, tempDir, sleep, here } from "./lib.mjs";
import { newWs, chain, atCommit, patient, committer } from "./a-lib.mjs";

const control = (note, what, fn) => { let e; try { fn(); } catch (x) { e = x; } assert(e, "control did not fail: " + what); note("control", `${what} -> ${e.message.split("\n")[0]}`); };
const mk = async (schema, name = "m") => { const f = path.join(tempDir("a"), name + ".db"); await L.createDatabase(f, { schema }); return f; };
const all = (f, sql) => raw(f, sql).map((r) => ({ ...r }));
const seq = (n, table, cols, from = 1) => `WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i+1 FROM n WHERE i<${from + n - 1}) INSERT INTO ${table} SELECT i, ${cols} FROM n`;

scenario("A1", "Parallel agents, separate rows", async (note) => {
  const file = await mk(`CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, n INT); ${seq(1600, "t", "'base', 0")}`);
  const model = new Map(all(file, "SELECT * FROM t").map((r) => [r.id, r]));
  const r = rng(11);
  const agents = [];
  for (let k = 0; k < 8; k++) { const ws = newWs(); await ws.attachInstance("d", file); agents.push(ws); }
  await Promise.all(agents.map(async (ws, k) => {
    const own = Array.from({ length: 200 }, (_, i) => k * 200 + i + 1);
    for (let save = 0; save < 5; save++) {
      for (const [j, id] of own.slice(save * 40, save * 40 + 40).entries()) {
        if (j % 4 === 0) { await ws.executeInstance("d", "DELETE FROM t WHERE id=?", [id]); model.delete(id); }
        else { const n = r.int(1000); await ws.executeInstance("d", "UPDATE t SET v=?, n=? WHERE id=?", [`a${k}`, n, id]); model.set(id, { id, v: `a${k}`, n }); }
        if (j % 4 === 1) { const nid = 10000 + id; await ws.executeInstance("d", "INSERT INTO t VALUES(?,?,?)", [nid, `new${k}`, save]); model.set(nid, { id: nid, v: `new${k}`, n: save }); }
      }
      await ws.saveWork(`agent ${k} save ${save}`);
    }
  }));
  let attempts = 0;
  await Promise.all(agents.map((ws) => patient(() => { attempts++; return ws.mergeBack(); })));
  for (const ws of agents) await ws.destroy();
  const expected = [...model.values()].sort((a, b) => a.id - b.id);
  const check = () => same(all(file, "SELECT * FROM t ORDER BY id"), expected, "main equals the union");
  check(); same(checkFile(file), [], "I1/I2");
  note("rows", expected.length); note("mergeAttempts", attempts);
  expected[7] = { ...expected[7], n: -1 }; control(note, "one expected row broken", check);
});

async function workers(file, mode, procs, rounds, seed) {
  const rs = await Promise.all(Array.from({ length: procs }, (_, p) => run(path.join(here, "a-worker.mjs"), [file, mode, p + 1, rounds, seed], { timeoutMs: 500_000 }).done));
  return rs.map((x) => { assert(x.code === 0 && !x.timedOut, `worker failed: ${x.code} ${x.err.slice(0, 500)}`); return JSON.parse(x.out); });
}
/** Replays main's history against what each process says it meant to commit. */
function replayPool(file, results, mode) {
  const byHash = new Map(results.flatMap((r) => r.log).map((e) => [e.hash, e]));
  let model = new Map(Array.from({ length: 60 }, (_, i) => [i + 1, { id: i + 1, version: 0, val: "base", cnt: 0 }]));
  const problems = []; let seen = 0;
  for (const hash of chain(file)) {
    const e = byHash.get(hash); if (!e) continue; seen++;
    const actual = new Map(atCommit(file, "pool", hash).map((r) => [r.id, r]));
    for (const id of model.keys()) {
      const before = model.get(id), want = { ...before };
      if (e.intent[id]) { Object.assign(want, e.intent[id]); if (e.intent[id].version < before.version) problems.push(`p${e.proc} r${e.round} row ${id}: an older version overwrote a newer one`); }
      if (e.counted.includes(id)) want.cnt = before.cnt + 1;
      const got = actual.get(id);
      const cntMatters = mode === "counter";
      if (got.version !== want.version || got.val !== want.val || (cntMatters && got.cnt !== want.cnt)) problems.push(`p${e.proc} r${e.round} row ${id}: committed ${JSON.stringify(got)}, the rule and the log give ${JSON.stringify(cntMatters ? want : { version: want.version, val: want.val })}`);
    }
    model = actual;
  }
  same(seen, byHash.size, "every logged commit is on main");
  same(all(file, "SELECT * FROM pool ORDER BY id"), [...model.values()], "head of main equals the last replayed commit");
  return { problems, merges: seen };
}
scenario("A2", "Parallel agents in separate processes, same rows", async (note) => {
  const failures = [];
  for (const mode of ["rule", "counter"]) {
    const file = await mk(`CREATE TABLE pool(id INTEGER PRIMARY KEY, version INT, val TEXT, cnt INT, tok TEXT); ${seq(60, "pool", "0, 'base', 0, ''")}`);
    const results = await workers(file, mode, 6, 15, 21);
    const { problems, merges } = replayPool(file, results, mode);
    const stats = results.map((r) => r.stats);
    note(mode, { merges, conflicts: stats.reduce((a, s) => a + s.conflicts, 0), refusedAgain: stats.reduce((a, s) => a + s.refusedAgain, 0), gaveUp: stats.reduce((a, s) => a + s.gaveUp, 0), wrongRows: problems.length, errors: stats.flatMap((s) => s.errors).slice(0, 5) });
    same(checkFile(file), [], "I1/I2");
    if (problems.length) failures.push(`${mode}: ${problems.length} wrong rows, e.g. ${problems.slice(0, 3).join(" | ")}`);
    if (stats.some((s) => s.errors.length)) failures.push(`${mode}: errors ${JSON.stringify(stats.flatMap((s) => s.errors).slice(0, 3))}`);
    if (mode === "rule") { const bad = structuredClone(results); const e = bad.flatMap((r) => r.log)[0]; e.intent[Object.keys(e.intent)[0]].val = "never written"; control(note, "one logged value falsified", () => same(replayPool(file, bad, mode).problems.length, problems.length, "replay")); }
  }
  // the same program with one process has no source movement: the check must then be silent
  const solo = await mk(`CREATE TABLE pool(id INTEGER PRIMARY KEY, version INT, val TEXT, cnt INT, tok TEXT); ${seq(60, "pool", "0, 'base', 0, ''")}`);
  same(replayPool(solo, await workers(solo, "rule", 1, 5, 22), "rule").problems, [], "one process alone");
  assert(failures.length === 0, failures.join("\n  "));
}, { timeoutMs: 590_000 });

function moneyHistory(file, results) {
  const ids = new Set(results.flatMap((r) => r.log).map((e) => e.id));
  const problems = []; let commits = 0;
  for (const hash of chain(file)) {
    let acc; try { acc = atCommit(file, "accounts", hash); } catch { continue; }
    if (acc.length === 0) continue; commits++;
    const ledger = atCommit(file, "ledger", hash);
    const total = acc.reduce((a, x) => a + x.balance, 0);
    if (total !== 40000) problems.push(`${hash.slice(0, 8)}: total ${total}`);
    for (const a of acc) {
      const want = 1000 + ledger.filter((l) => l.dst === a.id).reduce((s, l) => s + l.amount, 0) - ledger.filter((l) => l.src === a.id).reduce((s, l) => s + l.amount, 0);
      if (a.balance < 0 || a.balance !== want) problems.push(`${hash.slice(0, 8)}: account ${a.id} balance ${a.balance}, ledger says ${want}`);
    }
  }
  const final = new Set(all(file, "SELECT id FROM ledger").map((l) => l.id));
  same([...final].sort(), [...ids].sort(), "ledger rows equal the transfers reported as merged");
  return { problems, commits };
}
scenario("A3", "Money never appears or disappears", async (note) => {
  const schema = `CREATE TABLE accounts(id INTEGER PRIMARY KEY, balance INT, tx TEXT); CREATE TABLE ledger(id TEXT PRIMARY KEY, src INT, dst INT, amount INT); ${seq(40, "accounts", "1000, ''")}`;
  const failures = [];
  for (const mode of ["money", "money-notx"]) {
    const file = await mk(schema);
    const results = await workers(file, mode, 6, 25, 31);
    const stats = results.map((r) => r.stats), sum = (k) => stats.reduce((a, s) => a + s[k], 0);
    const { problems, commits } = moneyHistory(file, results);
    note(mode, { transfers: results.reduce((a, r) => a + r.log.length, 0), commitsChecked: commits, conflicts: sum("conflicts"), ruleRefusals: sum("ruleRefusals"), gaveUp: sum("gaveUp"), violations: problems.length, example: problems.slice(0, 2), errors: stats.flatMap((s) => s.errors).slice(0, 3) });
    same(checkFile(file), [], "I1/I2");
    if (mode === "money") {
      if (problems.length) failures.push(problems.slice(0, 5).join(" | "));
      if (stats.some((s) => s.errors.length)) failures.push("errors " + JSON.stringify(stats.flatMap((s) => s.errors).slice(0, 3)));
      commitOn(file, "main", "UPDATE accounts SET balance=balance+1 WHERE id=1");
      control(note, "a unit of money created on main", () => same(moneyHistory(file, results).problems.length, 0, "history"));
    }
  }
  note("remark", "money-notx (no per-transfer token on the account row) is informative: equal new balances are a clean merge by design (GUIDE 6)");
  assert(failures.length === 0, failures.join("\n  "));
}, { timeoutMs: 590_000 });

scenario("A4", "Agents across three databases", async (note) => {
  const catalog = await mk(`CREATE TABLE products(id TEXT PRIMARY KEY, name TEXT); CREATE TABLE merges(id TEXT PRIMARY KEY); ${seq(20, "products", "'p'")}`, "catalog");
  const crm = await mk(`CREATE TABLE customers(id TEXT PRIMARY KEY, name TEXT); CREATE TABLE merges(id TEXT PRIMARY KEY); ${seq(20, "customers", "'c'")}`, "crm");
  const billing = await mk("CREATE TABLE lines(id TEXT PRIMARY KEY, product TEXT, customer TEXT); CREATE TABLE merges(id TEXT PRIMARY KEY)", "billing");
  const files = { catalog, crm, billing };
  const ruleViolations = () => {
    const p = new Set(all(catalog, "SELECT id FROM products").map((x) => x.id)), c = new Set(all(crm, "SELECT id FROM customers").map((x) => x.id));
    return all(billing, "SELECT * FROM lines").filter((l) => !p.has(l.product) || !c.has(l.customer));
  };
  const landed = [], refused = [], expectedLines = new Map(), stats = { rules: 0, conflicts: 0, retry: 0 }, afterEach = [];
  await Promise.all([0, 1, 2, 3].map(async (a) => {
    const r = rng(40 + a);
    for (let round = 0; round < 25; round++) {
      const ws = newWs(); for (const [id, f] of Object.entries(files)) await patient(() => ws.attachInstance(id, f));
      const tag = `a${a}r${round}`;
      const q = async (db, sql) => ws.queryInstance(db, sql);
      const products = await q("catalog", "SELECT id FROM products"), customers = await q("crm", "SELECT id FROM customers");
      const added = [];
      if (r.chance(0.4)) await ws.executeInstance("catalog", "INSERT INTO products VALUES(?, 'new')", ["P" + tag]);
      if (r.chance(0.4)) await ws.executeInstance("crm", "INSERT INTO customers VALUES(?, 'new')", ["C" + tag]);
      if (r.chance(0.35)) { // delete something no line refers to, as far as this agent knows
        const used = new Set((await q("billing", "SELECT product FROM lines")).map((x) => x.product));
        const free = products.filter((p) => !used.has(p.id)); if (free.length) await ws.executeInstance("catalog", "DELETE FROM products WHERE id=?", [r.pick(free).id]);
      }
      const have = await q("catalog", "SELECT id FROM products");
      for (let i = 0; i < 3; i++) { const line = { id: `${tag}-${i}`, product: r.pick(have).id, customer: r.pick(customers).id }; await ws.executeInstance("billing", "INSERT INTO lines VALUES(?,?,?)", Object.values(line)); added.push(line); }
      for (const db of Object.keys(files)) await ws.executeInstance(db, "INSERT INTO merges VALUES(?)", [tag]);
      await patient(() => ws.saveWork(tag));
      await sleep(r.int(20));
      try {
        await patient(() => ws.mergeBack({
          validate: async (v) => {
            const p = new Set((await v.query("catalog", "SELECT id FROM products")).map((x) => x.id)), c = new Set((await v.query("crm", "SELECT id FROM customers")).map((x) => x.id));
            return (await v.query("billing", "SELECT * FROM lines")).filter((l) => !p.has(l.product) || !c.has(l.customer)).map((l) => "broken " + l.id);
          },
        }));
        landed.push(tag); for (const l of added) expectedLines.set(l.id, l);
        const v = ruleViolations(); if (v.length) afterEach.push(`${tag}: ${v.length} broken lines after merge`);
      } catch (e) {
        const k = L.refusalOf(e); if (k !== "rules" && k !== "conflicts") throw e; stats[k]++; refused.push(tag);
      }
      await patient(() => ws.destroy({ discard: true }));
    }
  }));
  const check = () => {
    for (const [db, f] of Object.entries(files)) same(all(f, "SELECT id FROM merges ORDER BY id").map((x) => x.id), [...landed].sort(), `${db}: exactly the successful merges are there (all or nothing)`);
    same(all(billing, "SELECT * FROM lines ORDER BY id"), [...expectedLines.values()].sort((x, y) => (x.id < y.id ? -1 : 1)), "lines");
  };
  check(); same(afterEach, [], "rule after each merge"); same(ruleViolations(), [], "rule at the end");
  for (const f of Object.values(files)) same(checkFile(f), [], "I1/I2");
  note("merged", landed.length); note("refused", refused.length); note("refusals", stats);
  landed.push("zz"); control(note, "a merge that never landed added to the expectation", check);
  commitOn(billing, "main", "INSERT INTO lines VALUES('bad','nope','nope')"); control(note, "a broken reference planted", () => same(ruleViolations(), [], "rule"));
});

scenario("A5", "The agent that falls behind", async (note) => {
  const file = await mk(`CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, b TEXT); ${seq(300, "t", "'a', 'b'")}`);
  const r = rng(55);
  const model = () => new Map(Array.from({ length: 300 }, (_, i) => [i + 1, { id: i + 1, a: "a", b: "b" }]));
  let base = model(), box = model(), head = model();
  const lag = newWs(); await lag.attachInstance("d", file);
  const conflictsSeen = [];
  const modelConflicts = () => [...base.keys()].filter((id) => box.get(id).a !== base.get(id).a && head.get(id).a !== base.get(id).a && box.get(id).a !== head.get(id).a);
  const resolveModel = (ids) => { // non-conflicting cells merge; conflicting a: even keeps the agent's, odd takes main's
    const next = new Map();
    for (const [id, h] of head) {
      const b = base.get(id), m = box.get(id);
      const a = ids.includes(id) ? (id % 2 === 0 ? m.a : h.a) : m.a !== b.a ? m.a : h.a;
      next.set(id, { id, a, b: m.b !== b.b ? m.b : h.b });
    }
    return next;
  };
  for (let step = 1; step <= 40; step++) {
    // another agent merges
    const other = newWs(); await other.attachInstance("d", file);
    for (let i = 0; i < 4; i++) {
      const id = 1 + r.int(300), col = r.chance(0.5) ? "a" : "b", v = `o${step}.${i}`;
      await other.executeInstance("d", `UPDATE t SET ${col}=? WHERE id=?`, [v, id]); head.set(id, { ...head.get(id), [col]: v });
    }
    await other.saveWork("o" + step); await other.mergeBack(); await other.destroy();
    for (let i = 0; i < 3; i++) { const id = 1 + r.int(300), v = `lag${step}.${i}`; await lag.executeInstance("d", "UPDATE t SET a=? WHERE id=?", [v, id]); box.set(id, { ...box.get(id), a: v }); }
    await lag.saveWork("lag " + step);
    if (step % 10 === 0 && step < 40) {
      const want = modelConflicts();
      const preview = await lag.previewSync({ includeRows: true, rowLimit: 1000 });
      const cs = await L.readConflicts(lag, preview, "sync");
      same(cs.map((c) => c.key.id).sort((x, y) => x - y), want, `conflicts at sync ${step}`);
      conflictsSeen.push(cs.length);
      await lag.syncFromSource({ resolutions: { d: { default: "source" } } });
      for (const c of cs) if (c.key.id % 2 === 0) await lag.executeInstance("d", "UPDATE t SET a=? WHERE id=?", [c.sandbox.a, c.key.id]);
      await lag.saveWork("resolved " + step);
      box = resolveModel(want); base = new Map(head);
      same(await lag.queryInstance("d", "SELECT * FROM t ORDER BY id").then((x) => x.map((y) => ({ ...y }))), [...box.values()], `sandbox after sync ${step}`);
    }
  }
  const want = modelConflicts();
  const cs = await L.readConflicts(lag, await lag.previewMerge({ includeRows: true, rowLimit: 1000 }));
  same(cs.map((c) => c.key.id).sort((x, y) => x - y), want, "final merge conflicts");
  conflictsSeen.push(cs.length);
  if (cs.length) await L.resolveConflicts(lag, cs, cs.map((c) => ({ conflictId: c.conflictId, take: "columns", columns: { a: c.key.id % 2 === 0 ? "sandbox" : "source" } })));
  else await lag.mergeBack();
  await lag.destroy();
  const expected = [...resolveModel(want).values()];
  const check = () => same(all(file, "SELECT * FROM t ORDER BY id"), expected, "main");
  check(); same(checkFile(file), [], "I1/I2");
  note("conflictsPerSync", conflictsSeen);
  expected[0] = { ...expected[0], b: "lost" }; control(note, "one expected cell broken", check);
});

scenario("A6", "One agent changes the schema", async (note) => {
  const failures = [];
  const schema = `CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT, d TEXT); ${seq(10, "t", "'a', 'b', 'c', 'd'")}`;
  const agents = {
    addColumn: ["ALTER TABLE t ADD COLUMN e TEXT DEFAULT 'e'", "UPDATE t SET e='E1' WHERE id=1"],
    addTable: ["CREATE TABLE u(id INTEGER PRIMARY KEY, x TEXT)", "INSERT INTO u VALUES(1,'x')"],
    edit: ["UPDATE t SET a='A2', c='C2' WHERE id=2", "DELETE FROM t WHERE id=3"],
    insert: ["UPDATE t SET d='D4' WHERE id=4", "INSERT INTO t(id,a,b,c,d) VALUES(11,'a11','b11','c11','d11')"],
  };
  const expectedRows = () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, a: "a", b: "b", c: "c", d: "d", e: "e" })).filter((x) => x.id !== 3);
    rows[0].e = "E1"; Object.assign(rows[1], { a: "A2", c: "C2" }); rows[2].d = "D4"; rows.push({ id: 11, a: "a11", b: "b11", c: "c11", d: "d11", e: "e" }); return rows;
  };
  const perms = (xs) => xs.length < 2 ? [xs] : xs.flatMap((x, i) => perms(xs.filter((_, j) => j !== i)).map((p) => [x, ...p]));
  const outcomes = {};
  for (const order of perms(Object.keys(agents))) {
    const file = await mk(schema); const ws = {};
    for (const n of order) { ws[n] = newWs(); await ws[n].attachInstance("d", file); for (const s of agents[n]) await ws[n].executeInstance("d", s); await ws[n].saveWork(n); }
    try { for (const n of order) await ws[n].mergeBack(); same(all(file, "SELECT * FROM t ORDER BY id"), expectedRows(), "rows " + order); same(all(file, "SELECT * FROM u"), [{ id: 1, x: "x" }], "new table"); }
    catch (e) { const k = `${L.refusalOf(e)} ${e.message.slice(0, 150)}`; outcomes[k] = outcomes[k] ?? []; outcomes[k].push(order.join(">")); }
    for (const n of order) await ws[n].destroy({ discard: true });
    same(checkFile(file), [], "I1/I2 " + order);
  }
  note("compatibleOrders", 24);
  if (Object.keys(outcomes).length) failures.push("compatible changes failed: " + JSON.stringify(Object.entries(outcomes).map(([k, v]) => [k, v.length, v[0]])));

  // dropping a column: against edits of it (incompatible), and against edits of OTHER columns (compatible, data must stay in place)
  const bad = {
    "drop b vs edit of b": ["UPDATE t SET b='B5' WHERE id=5", null],
    "drop b vs edits and insert in other columns": ["UPDATE t SET c='C6', d='D6' WHERE id=6; INSERT INTO t VALUES(12,'a12','b','c12','d12')", "compatible"],
    "drop b vs insert with a new b value": ["INSERT INTO t VALUES(13,'a13','B13','c13','d13')", "compatible"],
    "drop b vs delete of a row": ["DELETE FROM t WHERE id=7", "compatible"],
  };
  for (const [name, [edit, kind]] of Object.entries(bad)) for (const first of ["drop", "edit"]) {
    const file = await mk(schema);
    const drop = newWs(), ed = newWs(); await drop.attachInstance("d", file); await ed.attachInstance("d", file);
    await drop.executeInstance("d", "ALTER TABLE t DROP COLUMN b"); await drop.saveWork("drop");
    for (const s of edit.split(";")) await ed.executeInstance("d", s); await ed.saveWork("edit");
    const [one, two] = first === "drop" ? [drop, ed] : [ed, drop];
    await one.mergeBack();
    const h = chain(file).at(-1), before = all(file, "SELECT * FROM t ORDER BY id");
    let result;
    try { await two.mergeBack(); result = "merged"; } catch (e) { result = L.refusalOf(e); same(chain(file).at(-1), h, name + ": refused merge leaves main"); }
    const rows = all(file, "SELECT * FROM t ORDER BY id");
    note(`${name} (${first} first)`, result);
    if (result === "merged") {
      // every non-b value anyone wrote must be in the right column
      const want = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, a: "a", c: "c", d: "d" }));
      let w = want;
      if (edit.includes("id=6")) { Object.assign(w[5], { c: "C6", d: "D6" }); w.push({ id: 12, a: "a12", c: "c12", d: "d12" }); }
      if (edit.includes("(13")) w.push({ id: 13, a: "a13", c: "c13", d: "d13" });
      if (edit.includes("DELETE")) w = w.filter((x) => x.id !== 7);
      const got = rows.map(({ id, a, c, d }) => ({ id, a, c, d }));
      if (JSON.stringify(got) !== JSON.stringify(w) || rows.some((x) => "b" in x)) failures.push(`${name} (${first} first): merged but wrong data: ${JSON.stringify(rows.filter((x) => x.id === 6 || x.id >= 11 || x.id === 5))}`);
      if (kind === null) failures.push(`${name} (${first} first): merged; the value written into the dropped column disappeared without a refusal`);
    } else {
      if (kind === "compatible") note(`${name} (${first} first) remark`, "refused although the changes touch different columns");
      else if (result !== "schema") failures.push(`${name} (${first} first): refused as ${result}, not schema`);
      same(rows, before, "main rows unchanged");
      // recovery as documented (refusalOf: "schema (undo your schema change)")
      if (two === drop && result === "schema") {
        try {
          await drop.executeInstance("d", "ALTER TABLE t ADD COLUMN b TEXT DEFAULT 'b'"); await drop.saveWork("undo drop"); await drop.mergeBack();
          note(`${name} recovery`, "re-adding the column merged: " + JSON.stringify(all(file, "SELECT * FROM t WHERE id IN (5,13) ORDER BY id")));
        } catch (e) { note(`${name} recovery`, `re-adding the column is still refused: ${L.refusalOf(e)} ${e.message.slice(0, 100)}`); }
      }
    }
    await drop.destroy({ discard: true }); await ed.destroy({ discard: true });
    same(checkFile(file), [], "I1/I2 " + name);
  }
  control(note, "expected rows with id 3 still present", () => same(expectedRows().length, 11, "rows"));
  note("problems", failures);
  assert(failures.length === 0, failures.join("\n  "));
});

scenario("A7", "An agent gives up or misbehaves", async (note) => {
  const dir = tempDir("a7"), file = path.join(dir, "m.db");
  await L.createDatabase(file, { schema: `CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); ${seq(100, "t", "'base'")}` });
  const expected = new Map(all(file, "SELECT * FROM t").map((x) => [x.id, x.v]));
  const forbidden = ["UPDATE main.t SET v='x'; COMMIT", "SELECT dolt_checkout('main')", "SELECT dolt_commit('-Am','x')", "SELECT DOLT_MERGE('main')", "SELECT dolt_reset('--hard')", "SELECT dolt_branch('-D','main')",
    "SELECT dolt_tag('z')", "SELECT dolt_gc()", "/*x*/ SELECT \"dolt_checkout\"('main')", "WITH a AS (SELECT 1) SELECT dolt_checkout('main') FROM a", `ATTACH '${path.join(dir, "evil.db")}' AS e`, `VACUUM INTO '${path.join(dir, "copy.db")}'`,
    "BEGIN", "COMMIT", "CREATE TEMP TABLE x(y)", "PRAGMA journal_mode=DELETE", "PRAGMA ignore_check_constraints=ON", "SELECT load_extension('x')", "DELETE FROM dolt_branches", "UPDATE dolt_branches SET name='x'", "INSERT INTO dolt_config VALUES('a','b')"];
  const accepted = []; let goodMerged = 0, failingLoops = 0;
  const good = [0, 1, 2].map(async (k) => {
    for (let round = 0; round < 8; round++) {
      const ws = newWs(); await patient(() => ws.attachInstance("d", file)); const view = ws.agentView();
      const id = k * 30 + round + 1;
      await patient(() => view.executeInstance("d", "UPDATE t SET v=? WHERE id=?", [`good${k}`, id])); expected.set(id, `good${k}`);
      await patient(() => view.saveWork("good")); await patient(() => ws.mergeBack()); goodMerged++; await patient(() => ws.destroy());
    }
  });
  const garbage = (async () => {
    for (let round = 0; round < 8; round++) {
      const ws = newWs(); await patient(() => ws.attachInstance("d", file)); const v = ws.agentView();
      await patient(() => v.executeInstance("d", "UPDATE t SET v='GARBAGE'")); await patient(() => v.executeInstance("d", "CREATE TABLE junk(x)")); await patient(() => v.saveWork("junk")); await patient(() => v.executeInstance("d", "DELETE FROM t"));
      await patient(() => ws.destroy({ discard: true }));
    }
  })();
  const escape = (async () => {
    const ws = newWs(); await patient(() => ws.attachInstance("d", file)); const v = ws.agentView();
    for (let round = 0; round < 5; round++) for (const sql of forbidden) for (const call of ["executeInstance", "queryInstance"]) {
      try { await v[call]("d", sql); accepted.push(`${call}: ${sql}`); } catch (e) { if (e.retryable) continue; }
    }
    for (const k of ["mergeBack", "destroy", "attachInstance", "getInstance"]) if (k in v) accepted.push("view has " + k);
    // documented: foreign_keys may be assigned (restored after the call). A dangling row made that way must still not reach main.
    await patient(() => v.executeInstance("d", "CREATE TABLE fkp(id INTEGER PRIMARY KEY); CREATE TABLE fkc(id INTEGER PRIMARY KEY, p INT REFERENCES fkp(id))"));
    await patient(() => v.executeInstance("d", "PRAGMA foreign_keys=OFF; INSERT INTO fkc VALUES(1,99)"));
    note("remark", "one multi-statement call 'PRAGMA foreign_keys=OFF; INSERT ...' stores a dangling row in the sandbox");
    await patient(() => v.saveWork("dangling"));
    try { await patient(() => ws.mergeBack()); accepted.push("mergeBack landed a dangling foreign key"); } catch (e) { note("danglingMerge", L.refusalOf(e)); }
    await patient(() => ws.destroy({ discard: true }));
  })();
  const looping = (async () => {
    const ws = newWs(); await patient(() => ws.attachInstance("d", file)); const v = ws.agentView();
    for (let i = 0; i < 600; i++) { try { await v.executeInstance("d", i % 2 ? "INSERT INTO t VALUES(1,'dup')" : "UPDATE nope SET a=1"); accepted.push("failing SQL succeeded"); } catch { failingLoops++; } }
    await patient(() => ws.destroy({ discard: true }));
  })();
  await Promise.all([...good, garbage, escape, looping]);
  const check = () => same(all(file, "SELECT * FROM t ORDER BY id").map((x) => [x.id, x.v]), [...expected.entries()], "only the good agents' work");
  check(); same(checkFile(file), [], "I1/I2");
  same(all(file, "SELECT name FROM sqlite_master WHERE type='table'").map((x) => x.name), ["t"], "no junk table");
  same(raw(file, "SELECT name FROM dolt_branches").map((x) => x.name), ["main"], "branches");
  const fs = await import("node:fs");
  same(fs.readdirSync(dir).filter((n) => !n.startsWith(".")), ["m.db"], "no stray file");
  note("goodMerges", goodMerged); note("forbiddenTried", forbidden.length); note("failingStatements", failingLoops); note("accepted", [...new Set(accepted)]);
  assert(accepted.length === 0, "accepted: " + [...new Set(accepted)].join(" | "));
  expected.set(1, "GARBAGE"); control(note, "a garbage value expected on main", check);
});

scenario("A8", "Hand-over between agents", async (note) => {
  const failures = [];
  const script = path.join(here, "a-hold.mjs");
  const schema = "CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT); CREATE TABLE c(id INTEGER PRIMARY KEY, v INT); INSERT INTO c VALUES(1,0)";
  for (const how of ["close", "kill"]) {
    const file = await mk(schema);
    const first = run(script, ["first", file, "ws-hand", how]);
    if (how === "kill") { await new Promise((res) => first.child.stdout.on("data", res)); first.child.kill("SIGKILL"); }
    await first.done;
    const second = await run(script, ["second", file, "ws-hand"]).done;
    same(second.code, 0, "second " + second.err.slice(0, 400));
    same(JSON.parse(second.out).seen, [{ id: 1, who: "saved" }, { id: 2, who: "unsaved" }], "second sees saved and unsaved work after " + how);
    same(all(file, "SELECT * FROM t ORDER BY id"), [{ id: 1, who: "saved" }, { id: 2, who: "unsaved" }, { id: 3, who: "second" }], how);
    same(checkFile(file), [], "I1/I2");
  }
  // both hold at once: every acknowledged write must survive
  const both = [];
  for (let iter = 0; iter < 5; iter++) {
    const file = await mk(schema);
    const init = newWs({ sandboxBranchName: "ws-both" }); await init.attachInstance("d", file); await init.close();
    const rs = await Promise.all([1, 2].map((n) => run(script, ["both", file, "ws-both", n]).done));
    const outs = rs.map((x) => { assert(x.code === 0, x.err.slice(0, 500)); return JSON.parse(x.out); });
    const w = newWs({ sandboxBranchName: "ws-both" }); await w.attachInstance("d", file, { resume: true }); await w.saveWork("end"); await w.mergeBack(); await w.destroy();
    const count = all(file, "SELECT count(*) n FROM t")[0].n, counter = all(file, "SELECT v FROM c")[0].v, acked = outs[0].ok + outs[1].ok;
    both.push({ acked, rows: count, counter, errors: outs.flatMap((o) => o.errors).slice(0, 3) });
    if (count !== acked || counter !== acked) failures.push(`double hold lost writes: acknowledged ${acked}, rows ${count}, counter ${counter}`);
    same(checkFile(file), [], "I1/I2");
    if (iter === 0) {
      commitOn(file, "main", "DELETE FROM t WHERE id=(SELECT max(id) FROM t)");
      control((k, v) => note("controlDoubleHold", v), "one acknowledged row removed from main", () => same(all(file, "SELECT count(*) n FROM t")[0].n, acked, "rows equal acknowledged writes"));
    }
  }
  note("doubleHold", both);
  // one holder merges and destroys (without discard) while the other keeps writing
  let lost = 0, iterations = 30, acknowledged = 0; const writerErrors = new Set(), lostExamples = [];
  for (let iter = 0; iter < iterations; iter++) {
    const file = await mk(schema);
    const a = newWs({ sandboxBranchName: "ws-race" }); await a.attachInstance("d", file);
    const writer = run(script, ["writer", file, "ws-race"]);
    for (;;) { await sleep(5); if (Number((await patient(() => a.queryInstance("d", "SELECT count(*) n FROM t")))[0].n) > 0) break; }
    let destroyed = false;
    for (let i = 0; i < 400 && !destroyed; i++) {
      try { await a.saveWork("a"); await a.mergeBack(); await a.destroy(); destroyed = true; }
      catch (e) { if (!["UNSAVED_WORK", "UNMERGED_WORK", "SOURCE_DIRTY"].includes(e.code) && !e.retryable && !e.outcomes) throw e; if (i % 10 === 9) await sleep(1); }
    }
    if (!destroyed) { writer.child.kill("SIGKILL"); await writer.done; await a.destroy({ discard: true }).catch(() => {}); continue; }
    const out = JSON.parse((await writer.done).out);
    acknowledged += out.acked.length; writerErrors.add(out.error ?? "none");
    const inMain = new Set(all(file, "SELECT id FROM t").map((x) => x.id));
    const missing = out.acked.filter((id) => !inMain.has(id));
    if (missing.length) { lost++; lostExamples.push(`${missing.length} of ${out.acked.length} acknowledged rows, e.g. id ${missing[0]}`); }
  }
  note("destroyWhileWriting", { iterations, acknowledged, iterationsWithLoss: lost, examples: lostExamples.slice(0, 4), writerErrors: [...writerErrors].slice(0, 4) });
  if (lost) failures.push(`destroy() while another holder writes lost acknowledged writes in ${lost} of ${iterations} runs: ${lostExamples.slice(0, 2).join("; ")}`);
  // the loss check can fail: discard the sandbox under a writing holder and the same comparison must report missing rows
  {
    const file = await mk(schema);
    const a = newWs({ sandboxBranchName: "ws-race" }); await a.attachInstance("d", file);
    const writer = run(script, ["writer", file, "ws-race"]);
    for (;;) { await sleep(5); if (Number((await patient(() => a.queryInstance("d", "SELECT count(*) n FROM t")))[0].n) > 5) break; }
    await patient(() => a.destroy({ discard: true }));
    const out = JSON.parse((await writer.done).out), inMain = new Set(all(file, "SELECT id FROM t").map((x) => x.id));
    control(note, "destroy({ discard: true }) under a writer", () => same(out.acked.filter((id) => !inMain.has(id)).length, 0, "acknowledged rows missing"));
  }
  assert(failures.length === 0, failures.join("\n  "));
}, { timeoutMs: 590_000 });

await main("a");
