import { L, scenario, main, raw, commitOn, checkFile, assert, same, rng } from "./lib.mjs";
import { db, open, conflictsOf, head } from "./b-lib.mjs";

// every check is shown able to fail: a deliberately wrong expectation must throw
const control = (note, what, fn) => { let e; try { fn(); } catch (x) { e = x; } assert(e, "control did not fail: " + what); note("control", `${what} -> ${e.message.split("\n")[0]}`); };
const done = async (ws, file) => { await ws.destroy({ discard: true }); const bad = checkFile(file); same(bad, [], "I1/I2"); };
const dec = (cs, f) => cs.map((c) => ({ conflictId: c.conflictId, ...f(c) }));

/* ---------- B1 data: four key shapes, seven kinds of conflict; expected rows written by hand ---------- */
const TABLES = {
  k_int: { ddl: "CREATE TABLE k_int(id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT)", keys: ["id"], key: (n) => [n] },
  k_text: { ddl: "CREATE TABLE k_text(k TEXT PRIMARY KEY, a TEXT, b TEXT, c TEXT)", keys: ["k"], key: (n) => [`key '${n}" é`] },
  k_comp: { ddl: "CREATE TABLE k_comp(x INTEGER, y TEXT, a TEXT, b TEXT, c TEXT, PRIMARY KEY(x,y))", keys: ["x", "y"], key: (n) => [1, "r" + n] },
  k_wr: { ddl: "CREATE TABLE k_wr(x TEXT, y INTEGER, a TEXT, b TEXT, c TEXT, PRIMARY KEY(x,y)) WITHOUT ROWID", keys: ["x", "y"], key: (n) => ["w", n] },
};
const lit = (v) => (typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const where = (t, n) => TABLES[t].keys.map((c, i) => `${c}=${lit(TABLES[t].key(n)[i])}`).join(" AND ");
const ins = (t, n, v) => `INSERT INTO ${t} VALUES(${[...TABLES[t].key(n), ...v].map(lit).join(",")})`;
const BASE = ["a0", "b0", "c0"];
const SANDBOX = { 1: "a='as'", 2: "a='as',b='bs'", 3: "a='as',b='bs',c='cs'", 4: null, 5: "a='as'", 6: ["as", "bs", "cs"], 7: "a='as',b='bs'" };
const SOURCE = { 1: "a='at'", 2: "a='at',b='bt'", 3: "a='at',b='bt',c='ct'", 4: "a='at'", 5: null, 6: ["at", "bt", "ct"], 7: "a='at',c='ct'" };
const BYSTANDER = 9; // row 8: only the sandbox edits it; row 9: only the source
const EXPECT = {
  sandbox: { 1: ["as", "b0", "c0"], 2: ["as", "bs", "c0"], 3: ["as", "bs", "cs"], 4: null, 5: ["as", "b0", "c0"], 6: ["as", "bs", "cs"], 7: ["as", "bs", "c0"], 8: ["mine", "b0", "c0"], 9: ["theirs", "b0", "c0"], 10: BASE },
  source: { 1: ["at", "b0", "c0"], 2: ["at", "bt", "c0"], 3: ["at", "bt", "ct"], 4: ["at", "b0", "c0"], 5: null, 6: ["at", "bt", "ct"], 7: ["at", "b0", "ct"], 8: ["mine", "b0", "c0"], 9: ["theirs", "b0", "c0"], 10: BASE },
  columns: { 1: ["as", "b0", "c0"], 2: ["as", "bt", "c0"], 3: ["as", "bt", "cs"], 4: null, 5: null, 6: ["as", "bt", "cs"], 7: ["at", "bs", "ct"], 8: ["mine", "b0", "c0"], 9: ["theirs", "b0", "c0"], 10: BASE },
};
const COLUMN_PICK = { 1: { a: "sandbox" }, 2: { a: "sandbox", b: "source" }, 3: { a: "sandbox", b: "source", c: "sandbox" }, 6: { a: "sandbox", b: "source", c: "sandbox" }, 7: { a: "source" } };
async function b1file() {
  const seed = [];
  for (const t of Object.keys(TABLES)) for (const n of [1, 2, 3, 4, 5, 7, 8, BYSTANDER, 10]) seed.push(ins(t, n, BASE));
  const file = await db(Object.values(TABLES).map((t) => t.ddl).join(";"), seed);
  const ws = await open(file);
  const peer = [];
  for (const t of Object.keys(TABLES)) {
    for (let n = 1; n <= 7; n++) {
      if (n === 6) { await ws.executeInstance("d", ins(t, n, SANDBOX[n])); peer.push(ins(t, n, SOURCE[n])); continue; }
      await ws.executeInstance("d", SANDBOX[n] ? `UPDATE ${t} SET ${SANDBOX[n]} WHERE ${where(t, n)}` : `DELETE FROM ${t} WHERE ${where(t, n)}`);
      peer.push(SOURCE[n] ? `UPDATE ${t} SET ${SOURCE[n]} WHERE ${where(t, n)}` : `DELETE FROM ${t} WHERE ${where(t, n)}`);
    }
    await ws.executeInstance("d", `UPDATE ${t} SET a='mine' WHERE ${where(t, 8)}`);
    peer.push(`UPDATE ${t} SET a='theirs' WHERE ${where(t, 9)}`);
  }
  await ws.saveWork("mine");
  commitOn(file, "main", peer.join(";"));
  return { file, ws };
}
const rowNo = (t, key) => { const v = TABLES[t].keys.map((c) => key[c]); for (let n = 1; n <= 10; n++) if (JSON.stringify(TABLES[t].key(n).map(String)) === JSON.stringify(v.map(String))) return n; throw new Error("unknown key " + JSON.stringify(key)); };
function readB1(file) {
  const out = {};
  for (const t of Object.keys(TABLES)) {
    const rows = raw(file, `SELECT * FROM ${t}`);
    out[t] = {}; for (let n = 1; n <= 10; n++) out[t][n] = null;
    for (const r of rows) out[t][rowNo(t, r)] = [r.a, r.b, r.c];
  }
  return out;
}
const expectAll = (e) => Object.fromEntries(Object.keys(TABLES).map((t) => [t, e]));

scenario("B1", "Every kind of row conflict, every take", async (note) => {
  for (const take of ["sandbox", "source", "columns"]) {
    const { file, ws } = await b1file();
    const cs = await conflictsOf(ws);
    same(cs.length, 4 * 7, "number of conflicts");
    const kinds = { 1: "both-modified", 2: "both-modified", 3: "both-modified", 4: "sandbox-deleted-source-modified", 5: "sandbox-modified-source-deleted", 6: "both-added", 7: "both-modified" };
    for (const c of cs) same(c.kind, kinds[rowNo(c.table, c.key)], "kind " + c.conflictId);
    await L.resolveConflicts(ws, cs, dec(cs, (c) => {
      const n = rowNo(c.table, c.key);
      if (take !== "columns") return { take };
      if (n === 4) return { take: "sandbox" };
      if (n === 5) return { take: "source" };
      return { take: "columns", columns: COLUMN_PICK[n] };
    }));
    same(readB1(file), expectAll(EXPECT[take]), "take " + take);
    if (take === "columns") control(note, "expected row 7 with b='b0'", () => same(readB1(file), expectAll({ ...EXPECT.columns, 7: ["at", "b0", "ct"] }), "control"));
    await done(ws, file);
  }
  note("cases", "4 key shapes x 7 kinds x 3 takes (delete rows have no 'columns')");
  // the same kind of conflict (edit/edit on "price") in rows that also hold other value types, resolved with each take
  const problems = [];
  const types = { "untouched BLOB column": ["extra BLOB", "x'0102'"], "untouched integer above 2^53": ["extra INTEGER", "9007199254740993"], "untouched text column (control)": ["extra TEXT", "'t'"] };
  for (const [name, [col, val]] of Object.entries(types)) for (const take of ["sandbox", "columns", "source"]) {
    const file = await db(`CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, ${col})`, [`INSERT INTO p VALUES(1,10,${val})`]); const ws = await open(file);
    await ws.executeInstance("d", "UPDATE p SET price=11"); await ws.saveWork("m"); commitOn(file, "main", "UPDATE p SET price=12");
    const cs = await conflictsOf(ws), want = take === "source" ? 12 : 11;
    try { await L.resolveConflicts(ws, cs, dec(cs, () => take === "columns" ? { take, columns: { price: "sandbox" } } : { take })); same(raw(file, "SELECT price FROM p")[0].price, want, "price"); }
    catch (e) {
      const mine = (await ws.queryInstance("d", "SELECT price FROM p"))[0].price, clean = (await ws.previewMerge()).clean;
      problems.push(`${name}, take ${take}: ${e.constructor.name} "${e.message.slice(0, 70)}"; my edit still in the sandbox: ${mine === 11}; previewMerge clean afterwards: ${clean}`);
    }
    await done(ws, file);
  }
  // untyped primary key holding an integer above 2^53
  const file = await db("CREATE TABLE p(k NOT NULL PRIMARY KEY, v INT) WITHOUT ROWID", ["INSERT INTO p VALUES(9007199254740993,0)"]); const ws = await open(file);
  await ws.executeInstance("d", "UPDATE p SET v=1"); await ws.saveWork("m"); commitOn(file, "main", "UPDATE p SET v=2");
  const cs = await conflictsOf(ws); await L.resolveConflicts(ws, cs, dec(cs, () => ({ take: "sandbox" })));
  const rows = raw(file, "SELECT typeof(k) t, quote(k) k, v FROM p").map((r) => ({ ...r }));
  if (rows.length !== 1) problems.push("untyped big-integer key: a duplicate row appeared and the conflict row kept the source value: " + JSON.stringify(rows));
  await done(ws, file);
  note("typedValueProblems", problems);
  assert(problems.length === 0, problems.join("\n  "));
});

/* ---------- B2 ---------- */
async function b2file() {
  const seed = [`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<230) INSERT INTO p SELECT i,'a','b','c','d' FROM n`];
  const file = await db("CREATE TABLE p(id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT, d TEXT)", seed);
  const ws = await open(file);
  await ws.executeInstance("d", "UPDATE p SET a='S'||id WHERE id<=220");
  await ws.executeInstance("d", "UPDATE p SET c='SC' WHERE id BETWEEN 201 AND 220");
  await ws.saveWork("mine");
  commitOn(file, "main", "UPDATE p SET b='T'||id WHERE id<=220; UPDATE p SET c='TC' WHERE id BETWEEN 201 AND 220; UPDATE p SET d='TD' WHERE id>220");
  return { file, ws };
}
const b2expect = (take) => Array.from({ length: 230 }, (_, i) => {
  const id = i + 1;
  if (id > 220) return { id, a: "a", b: "b", c: "c", d: "TD" };
  if (id <= 200) return { id, a: "S" + id, b: "T" + id, c: "c", d: "d" };
  if (take === "columns-sandbox") return { id, a: "S" + id, b: "T" + id, c: "SC", d: "d" };
  if (take === "columns-source") return { id, a: "S" + id, b: "T" + id, c: "TC", d: "d" };
  if (take === "sandbox") return { id, a: "S" + id, b: "b", c: "SC", d: "d" };   // whole row, documented (wholeRowLoses)
  return { id, a: "a", b: "T" + id, c: "TC", d: "d" };
});
scenario("B2", "Only conflicting columns are touched", async (note) => {
  for (const take of ["columns-sandbox", "columns-source", "sandbox", "source"]) {
    const { file, ws } = await b2file();
    const cs = await conflictsOf(ws);
    same(cs.length, 20, "exactly the 20 real conflicts");
    await L.resolveConflicts(ws, cs, dec(cs, () => take.startsWith("columns") ? { take: "columns", columns: { c: take.split("-")[1] } } : { take }));
    const got = raw(file, "SELECT * FROM p ORDER BY id").map((r) => ({ ...r }));
    same(got, b2expect(take), take);
    if (take === "sandbox") { same([...new Set(cs.flatMap((c) => c.wholeRowLoses.sandbox))].sort(), ["b", "c"], "wholeRowLoses announces the revert"); control(note, "columns expectation applied to a sandbox take", () => same(got, b2expect("columns-sandbox"), "control")); }
    await done(ws, file);
  }
  note("remark", "take 'sandbox'/'source' is whole-row (documented, announced in wholeRowLoses); 'columns' keeps both sides' independent edits");
});

/* ---------- B3 ---------- */
const S3 = "CREATE TABLE p(id INTEGER PRIMARY KEY, price INT, name TEXT, note TEXT)";
async function b3case({ take, newer, mine = "UPDATE p SET price=11 WHERE id=1" }) {
  const file = await db(S3, ["INSERT INTO p VALUES(1,10,'a','n'),(2,20,'b','n')"]);
  const ws = await open(file);
  await ws.executeInstance("d", mine); if (!mine.includes("id=2")) await ws.executeInstance("d", "UPDATE p SET price=21 WHERE id=2");
  await ws.saveWork("mine");
  commitOn(file, "main", "UPDATE p SET price=12 WHERE id=1");
  const cs = await conflictsOf(ws);            // the decision is taken on this
  commitOn(file, "main", newer);               // the world moves
  const moved = raw(file, "SELECT * FROM p ORDER BY id").map((r) => ({ ...r }));
  let refused;
  try { await L.resolveConflicts(ws, cs, dec(cs, () => take === "columns" ? { take, columns: { price: "sandbox" } } : { take })); }
  catch (e) { refused = `${e.constructor.name} ${L.refusalOf(e)} ${e.message.slice(0, 80)}`; }
  const after = raw(file, "SELECT * FROM p ORDER BY id").map((r) => ({ ...r }));
  return { file, ws, refused, moved, after };
}
scenario("B3", "The world moves during the decision", async (note) => {
  const problems = [];
  const cases = {
    "columns decision, newer price on the same row": { take: "columns", newer: "UPDATE p SET price=99 WHERE id=1" },
    "sandbox decision, newer price on the same row": { take: "sandbox", newer: "UPDATE p SET price=99 WHERE id=1" },
    "columns decision, newer edit of ANOTHER column (name)": { take: "columns", newer: "UPDATE p SET name='renamed' WHERE id=1" },
    "new conflict on a row nobody decided (row 2)": { take: "sandbox", newer: "UPDATE p SET price=88 WHERE id=2" },
    "peer deleted the row": { take: "sandbox", newer: "DELETE FROM p WHERE id=1" },
    "peer reused the key for another record": { take: "columns", newer: "DELETE FROM p WHERE id=1; INSERT INTO p VALUES(1,500,'OTHER RECORD','x')" },
    "source decision, newer price (control: nothing to lose)": { take: "source", newer: "UPDATE p SET price=99 WHERE id=1" },
  };
  for (const [name, c] of Object.entries(cases)) {
    const r = await b3case(c);
    const sandboxRow2 = r.after[r.after.findIndex((x) => x.id === 2)]?.price;
    if (!r.refused) {
      // no refusal and no new conflict: then nothing newer may be overwritten and our row-2 edit must not vanish
      for (const newerRow of r.moved) {
        const got = r.after.find((x) => x.id === newerRow.id);
        const peerChanged = c.newer.includes(`id=${newerRow.id}`) || c.newer.includes(`(${newerRow.id},`);
        if (peerChanged && JSON.stringify(got) !== JSON.stringify(newerRow) && !(c.newer.includes("name=") && got?.name === newerRow.name))
          if (newerRow.id === 1) problems.push(`${name}: main had ${JSON.stringify(newerRow)}, now ${JSON.stringify(got)}`);
      }
      if (c.newer.includes("DELETE FROM p WHERE id=1") && !c.newer.includes("INSERT") && r.after.some((x) => x.id === 1)) problems.push(`${name}: the deleted row is back: ${JSON.stringify(r.after[0])}`);
      if (sandboxRow2 !== 21) problems.push(`${name}: our edit of row 2 (price 21) is gone without a decision or an error; main has ${sandboxRow2}`);
    } else note(name, "refused: " + r.refused);
    await done(r.ws, r.file);
  }
  // the check can fail: with no movement the decision lands and nothing is reported
  const quiet = await b3case({ take: "columns", newer: "INSERT INTO p VALUES(3,1,'c','n')" });
  same(quiet.after.map((x) => x.price), [11, 21, 1], "quiet case");
  await done(quiet.ws, quiet.file);
  control(note, "expected the old price 10 after a quiet resolution", () => same(quiet.after.map((x) => x.price), [10, 21, 1], "control"));
  // a move BETWEEN the internal sync and the merge must be refused
  const f = await db(S3, ["INSERT INTO p VALUES(1,10,'a','n')"]); const ws = await open(f);
  await ws.executeInstance("d", "UPDATE p SET price=11"); await ws.saveWork("m"); commitOn(f, "main", "UPDATE p SET price=12");
  const cs = await conflictsOf(ws);
  // resolveConflicts no longer calls saveWork: the window is now between its own commit and its final ws.mergeBack
  let injected = 0; const orig = ws.mergeBack.bind(ws); ws.mergeBack = async (o) => { commitOn(f, "main", "UPDATE p SET price=77"); injected++; return orig(o); };
  try { await L.resolveConflicts(ws, cs, dec(cs, () => ({ take: "sandbox" }))); problems.push("move between sync and merge was not refused"); }
  catch (e) { note("move between internal sync and merge", "refused: " + L.refusalOf(e)); }
  ws.mergeBack = orig; assert(injected === 1, "the change was not injected"); same(raw(f, "SELECT price FROM p").map((r) => r.price), [77], "the newer price stays"); await done(ws, f);
  note("silentOverwrites", problems);
  assert(problems.length === 0, `${problems.length} silent overwrite(s):\n  ` + problems.join("\n  "));
});

/* ---------- B4 ---------- */
scenario("B4", "A resolution that breaks a rule", async (note) => {
  const problems = [];
  note("reduced", "a plain NOT NULL violation cannot be produced by any resolution (neither side can hold NULL in a NOT NULL column); tried as CHECK(a IS NOT NULL OR b IS NOT NULL)");
  const cases = {
    check: ["CREATE TABLE p(id INTEGER PRIMARY KEY, a INT, b INT, CHECK(a<=b))", "INSERT INTO p VALUES(1,0,10)", "UPDATE p SET a=5,b=8", "UPDATE p SET a=1,b=2", () => ({ take: "columns", columns: { a: "sandbox", b: "source" } }), [{ id: 1, a: 5, b: 8 }]],
    unique: ["CREATE TABLE p(id INTEGER PRIMARY KEY, a INT, b INT UNIQUE)", "INSERT INTO p VALUES(1,0,10),(2,0,20)", "UPDATE p SET b=11 WHERE id=1; UPDATE p SET b=12 WHERE id=2", "UPDATE p SET b=12 WHERE id=1; UPDATE p SET b=11 WHERE id=2", (c) => ({ take: c.key.id === 1 ? "sandbox" : "source" }), [{ id: 1, a: 0, b: 11 }, { id: 2, a: 0, b: 12 }]],
    notnull_check: ["CREATE TABLE p(id INTEGER PRIMARY KEY, a INT, b INT, CHECK(a IS NOT NULL OR b IS NOT NULL))", "INSERT INTO p VALUES(1,1,1)", "UPDATE p SET a=NULL,b=2", "UPDATE p SET a=3,b=NULL", () => ({ take: "columns", columns: { a: "sandbox", b: "source" } }), [{ id: 1, a: null, b: 2 }]],
    fk: ["CREATE TABLE par(x INT, y INT, PRIMARY KEY(x,y)); CREATE TABLE p(id INTEGER PRIMARY KEY, x INT, y INT, FOREIGN KEY(x,y) REFERENCES par(x,y))", "INSERT INTO par VALUES(1,1),(2,2),(3,3); INSERT INTO p VALUES(1,1,1)", "UPDATE p SET x=2,y=2", "UPDATE p SET x=3,y=3", () => ({ take: "columns", columns: { x: "sandbox", y: "source" } }), [{ id: 1, x: 2, y: 2 }]],
  };
  for (const [name, [schema, seed, mine, theirs, decide, good]] of Object.entries(cases)) {
    const file = await db(schema, [seed]); const ws = await open(file);
    for (const s of mine.split(";")) await ws.executeInstance("d", s);
    await ws.saveWork("mine"); commitOn(file, "main", theirs);
    const cs = await conflictsOf(ws); const h = head(file);
    const mySandbox = await ws.queryInstance("d", "SELECT * FROM p ORDER BY id");
    let err;
    try { await L.resolveConflicts(ws, cs, dec(cs, decide)); } catch (e) { err = e; }
    assert(err, `${name}: the breaking resolution was accepted`);
    same(head(file), h, `${name}: main unchanged`);
    note(name, `refused: ${err.code ?? L.refusalOf(err)} ${err.message.slice(0, 80)}`);
    const sandboxNow = await ws.queryInstance("d", "SELECT * FROM p ORDER BY id");
    if (JSON.stringify(sandboxNow) !== JSON.stringify(mySandbox)) problems.push(`${name}: after the refused resolution the sandbox no longer holds my work: was ${JSON.stringify(mySandbox)}, now ${JSON.stringify(sandboxNow)}`);
    // what an application does next: read the conflicts again
    const preview = await ws.previewMerge({ includeRows: true });
    const again = await L.readConflicts(ws, preview);
    if (preview.clean && again.length === 0) problems.push(`${name}: previewMerge is clean after the refusal, so a plain mergeBack() lands WITHOUT my edit`);
    // a correct second resolution (with the ORIGINAL records) must land
    try {
      await L.resolveConflicts(ws, cs, dec(cs, () => ({ take: "source" }))).catch((e) => { throw e; });
      note(name + " second", "source resolution landed: " + JSON.stringify(raw(file, "SELECT * FROM p")));
    } catch (e) { note(name + " second", "failed: " + e.message.slice(0, 100)); problems.push(`${name}: second resolution failed: ${e.message.slice(0, 80)}`); }
    await done(ws, file);
  }
  control(note, "expected main head to have changed", () => same("x", "y", "control"));
  // plan / force resolutions that break a rule: must be refused with main unchanged
  for (const [name, opts] of [["plan default sandbox", { resolutions: { d: { default: "sandbox" } } }], ["force", { force: true }], ["whole-table plan", { resolutions: { d: { tables: { p: "sandbox" } } } }], ["row plan", { resolutions: { d: { tables: { p: { rows: [{ pk: { id: 2 }, take: "sandbox" }] } } } } }]]) {
    const file = await db("CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE)", ["INSERT INTO p VALUES(1,'x')"]); const ws = await open(file);
    await ws.executeInstance("d", "INSERT INTO p VALUES(2,'mine')"); await ws.saveWork("m"); commitOn(file, "main", "INSERT INTO p VALUES(2,'theirs'); INSERT INTO p VALUES(3,'mine')");
    const h = head(file);
    try {
      await ws.mergeBack(opts);
      problems.push(`${name}: ACCEPTED; main = ${JSON.stringify(raw(file, "SELECT * FROM p"))}, integrity_check: ${Object.values(raw(file, "PRAGMA integrity_check")[0])[0]}`);
    } catch (e) { same(head(file), h, name + " refused: main unchanged"); note(name, "refused: " + L.refusalOf(e) + " " + e.message.slice(0, 80)); }
    await ws.destroy({ discard: true });
  }
  assert(problems.length === 0, problems.join("\n  "));
});

/* ---------- B5 ---------- */
scenario("B5", "5,000 conflicts in 3 tables, mixed decisions", async (note) => {
  const sizes = { t1: 1700, t2: 1700, t3: 1600 };
  const ddl = Object.keys(sizes).map((t) => `CREATE TABLE ${t}(id INTEGER PRIMARY KEY, a TEXT, b TEXT)`).join(";");
  const file = await db(ddl, Object.entries(sizes).map(([t, n]) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${n}) INSERT INTO ${t} SELECT i,'a','b' FROM n`));
  const ws = await open(file);
  for (const t in sizes) await ws.executeInstance("d", `UPDATE ${t} SET a='S'||id, b='SB'||id`);
  await ws.saveWork("mine");
  commitOn(file, "main", Object.keys(sizes).map((t) => `UPDATE ${t} SET a='T'||id, b='TB'||id`).join(";"));
  let t0 = performance.now();
  const cs = await conflictsOf(ws);
  same(cs.length, 5000, "count");
  note("readSeconds", (performance.now() - t0) / 1000);
  const r = rng(505); const want = {};
  const ds = dec(cs, (c) => {
    const kind = r.pick(["sandbox", "source", "cols-st", "cols-ts"]); const id = Number(c.key.id);
    want[c.table + id] = kind === "sandbox" ? ["S" + id, "SB" + id] : kind === "source" ? ["T" + id, "TB" + id] : kind === "cols-st" ? ["S" + id, "TB" + id] : ["T" + id, "SB" + id];
    return kind.startsWith("cols") ? { take: "columns", columns: kind === "cols-st" ? { a: "sandbox", b: "source" } : { a: "source", b: "sandbox" } } : { take: kind };
  });
  t0 = performance.now();
  await L.resolveConflicts(ws, cs, ds);
  note("resolveSeconds", (performance.now() - t0) / 1000);
  const check = () => { let n = 0; for (const t in sizes) for (const row of raw(file, `SELECT * FROM ${t}`)) { same([row.a, row.b], want[t + row.id], `${t} ${row.id}`); n++; } same(n, 5000, "rows"); };
  check();
  const k = "t2" + 33, old = want[k]; want[k] = ["x", "y"]; control(note, "one expected row broken", check); want[k] = old;
  await done(ws, file);
}, { timeoutMs: 600_000 });

/* ---------- B6 ---------- */
scenario("B6", "Wrong decisions are refused and change nothing", async (note) => {
  const file = await db("CREATE TABLE p(id INTEGER PRIMARY KEY, a TEXT, b TEXT)", ["INSERT INTO p VALUES(1,'a','b'),(2,'a','b'),(3,'a','b')"]);
  const ws = await open(file);
  await ws.executeInstance("d", "UPDATE p SET a='s' WHERE id<=2"); await ws.executeInstance("d", "DELETE FROM p WHERE id=3"); await ws.saveWork("m");
  commitOn(file, "main", "UPDATE p SET a='t'");
  const cs = await conflictsOf(ws);
  const ok = dec(cs, () => ({ take: "source" }));
  const snap = async () => [head(file), head(file, ws.sandboxBranchName), (await ws.status())[0].uncommitted, raw(file, "SELECT * FROM p ORDER BY id"), await ws.queryInstance("d", "SELECT * FROM p ORDER BY id")];
  const before = await snap();
  const [c1, c2, c3] = cs;
  const bad = {
    missing: ok.slice(1), empty: [], duplicate: [...ok, ok[0]], unknown: [...ok.slice(1), { conflictId: "d/p/{\"id\":99}", take: "source" }],
    foreign: [...ok.slice(1), { conflictId: c1.conflictId.replace(/^d\//, "other/"), take: "source" }],
    "extra id": [...ok, { conflictId: "nope", take: "source" }], "bad take": [{ conflictId: c1.conflictId, take: "mine" }, ok[1], ok[2]],
    "take missing": [{ conflictId: c1.conflictId }, ok[1], ok[2]], "columns on delete": [ok[0], ok[1], { conflictId: c3.conflictId, take: "columns", columns: {} }],
    "columns null": [{ conflictId: c1.conflictId, take: "columns", columns: null }, ok[1], ok[2]], "columns string": [{ conflictId: c1.conflictId, take: "columns", columns: "sandbox" }, ok[1], ok[2]],
    "columns array": [{ conflictId: c1.conflictId, take: "columns", columns: [] }, ok[1], ok[2]], "unknown column": [{ conflictId: c1.conflictId, take: "columns", columns: { a: "sandbox", z: "source" } }, ok[1], ok[2]],
    "non-differing column": [{ conflictId: c1.conflictId, take: "columns", columns: { a: "sandbox", b: "source" } }, ok[1], ok[2]],
    "bad side": [{ conflictId: c1.conflictId, take: "columns", columns: { a: "ours" } }, ok[1], ok[2]], "no choice for conflicting column": [{ conflictId: c1.conflictId, take: "columns", columns: {} }, ok[1], ok[2]],
    "columns with take source": [{ conflictId: c1.conflictId, take: "source", columns: {} }, ok[1], ok[2]], "extra property": [{ ...ok[0], value: 1 }, ok[1], ok[2]],
    "proto key": [JSON.parse(`{"conflictId":${JSON.stringify(c1.conflictId)},"take":"source","__proto__":{"x":1}}`), ok[1], ok[2]],
    "null element": [null, ok[1], ok[2]], "string element": ["x", ok[1], ok[2]], "not array": {}, undefined: undefined, "null": null, "id not string": [{ conflictId: 1, take: "source" }, ok[1], ok[2]],
  };
  const problems = [];
  for (const [name, d] of Object.entries(bad)) {
    try { await L.resolveConflicts(ws, cs, d); problems.push(name + ": accepted"); break; }
    catch (e) { if (e.code !== "INVALID_ARGUMENT" || !(e.message.length > 10)) problems.push(`${name}: ${e.constructor.name} ${e.code} ${e.message.slice(0, 100)}`); }
    same(await snap(), before, name + ": state unchanged");
  }
  note("wrongInputs", Object.keys(bad).length);
  // bad resolution plans
  const plans = { "bad default": { d: { default: "mine" } }, "bad table choice": { d: { tables: { p: "x" } } }, "unknown table": { d: { tables: { zz: "source" } } }, "unknown instance": { zz: { default: "source" } }, "bad take": { d: { tables: { p: { rows: [{ pk: { id: 1 }, take: "columns" }] } } } }, "row not in conflict": { d: { default: "source", tables: { p: { rows: [{ pk: { id: 42 }, take: "sandbox" }] } } } } };
  for (const [name, r] of Object.entries(plans)) {
    try { await ws.mergeBack({ resolutions: r }); problems.push("plan " + name + ": accepted"); } catch (e) { if (e.code !== "INVALID_ARGUMENT") problems.push(`plan ${name}: ${e.constructor.name} ${e.code} ${L.refusalOf(e)} ${e.message.slice(0, 100)}`); }
    same(await snap(), before, "plan " + name + ": state unchanged");
  }
  control(note, "expected a changed state", () => same(before, [], "control"));
  await done(ws, file);
  // a column whose name exists on Object.prototype must still require a choice
  const f2 = await db("CREATE TABLE q(id INTEGER PRIMARY KEY, \"constructor\" TEXT, \"toString\" TEXT)", ["INSERT INTO q VALUES(1,'o','o')"]);
  const w2 = await open(f2);
  await w2.executeInstance("d", "UPDATE q SET \"constructor\"='s', \"toString\"='s'"); await w2.saveWork("m"); commitOn(f2, "main", "UPDATE q SET \"constructor\"='t', \"toString\"='t'");
  const c2s = await conflictsOf(w2);
  try { await L.resolveConflicts(w2, c2s, [{ conflictId: c2s[0].conflictId, take: "columns", columns: {} }]); problems.push("columns {} accepted for columns named constructor/toString changed on both sides; main = " + JSON.stringify(raw(f2, "SELECT * FROM q"))); }
  catch (e) { same(e.code, "INVALID_ARGUMENT", "prototype-named column"); }
  await w2.destroy({ discard: true });
  assert(problems.length === 0, problems.join("\n  "));
});

/* ---------- B7 ---------- */
scenario("B7", "Whole-table and row plans and force give the B1 results", async (note) => {
  const rowsOf = (take, n) => Object.keys(TABLES).map((t) => [t, take, n]);
  const pkOf = (t, n) => Object.fromEntries(TABLES[t].keys.map((c, i) => [c, TABLES[t].key(n)[i]]));
  const uniform = (side) => expectAll(EXPECT[side]);
  const mixedTables = { k_int: "sandbox", k_text: "source", k_comp: "sandbox", k_wr: "source" };
  const rowSide = (n) => (n % 2 ? "sandbox" : "source");
  const plans = {
    "default sandbox": [{ resolutions: { d: { default: "sandbox" } } }, uniform("sandbox")],
    "default source": [{ resolutions: { d: { default: "source" } } }, uniform("source")],
    "force": [{ force: true }, uniform("sandbox")],
    "tables": [{ resolutions: { d: { tables: mixedTables } } }, Object.fromEntries(Object.entries(mixedTables).map(([t, s]) => [t, EXPECT[s]]))],
    "rows over default": [{ resolutions: { d: { default: "source", tables: Object.fromEntries(Object.keys(TABLES).map((t) => [t, { rows: [1, 3, 5, 7].map((n) => ({ pk: pkOf(t, n), take: "sandbox" })) }])) } } },
      expectAll(Object.fromEntries(Object.entries(EXPECT.source).map(([n, v]) => [n, n <= 7 && rowSide(Number(n)) === "sandbox" ? EXPECT.sandbox[n] : v])))],
    "rows + force": [{ force: true, resolutions: { d: { tables: Object.fromEntries(Object.keys(TABLES).map((t) => [t, { rows: [2, 4, 6].map((n) => ({ pk: pkOf(t, n), take: "source" })) }])) } } },
      expectAll(Object.fromEntries(Object.entries(EXPECT.sandbox).map(([n, v]) => [n, n <= 7 && n % 2 === 0 ? EXPECT.source[n] : v])))],
  };
  const problems = [];
  for (const [name, [opts, want]] of Object.entries(plans)) {
    const { file, ws } = await b1file();
    try { await ws.mergeBack(opts); same(readB1(file), want, name); } catch (e) { problems.push(`${name}: ${e.message.slice(0, 700)}`); }
    if (name === "default sandbox") control(note, "source expectation against a sandbox plan", () => same(readB1(file), uniform("source"), "control"));
    await done(ws, file);
  }
  note("plans", Object.keys(plans).length);
  assert(problems.length === 0, problems.join("\n  "));
});

await main("b");
