// Section E. E1/E4: e-worker.mjs (3 processes), E2: e-cmp.mjs, E3: e-conc.mjs. REUSE=1 takes finished result files instead of running again.
// Every scenario first spoils the model (or a snapshot) on purpose once and records that its check then fails (note "control").
import fs from "node:fs";
import path from "node:path";
import { scenario, main, run, assert, same, here } from "./lib.mjs";
import { genSetup, genOps, sequence } from "./e-run.mjs";
import { cmpCase, newStats } from "./e-cmp.mjs";

const results = (f) => path.join(here, "results", f);
const E1 = [["e1-p1.json", 1000, 1700, 1], ["e1-p2.json", 2000, 2700, 1], ["e1-p3.json", 3000, 3700, 0]];
let e1;
async function runE1() {
  if (!process.env.REUSE) {
    const out = await Promise.all(E1.map(([f, a, b, u]) => run(path.join(here, "e-worker.mjs"), [a, b, 30, u, results(f)], { timeoutMs: 3_600_000 }).done));
    for (const o of out) assert(o.code === 0, "worker died: " + (o.err + o.out).slice(-900));
  }
  const all = E1.map(([f]) => JSON.parse(fs.readFileSync(results(f), "utf8"))), stats = {};
  for (const x of all) for (const [k, v] of Object.entries(x.stats)) stats[k] = (stats[k] ?? 0) + v;
  return { done: all.reduce((s, x) => s + x.done, 0), stats, failures: all.flatMap((x) => x.failures) };
}

async function control(kind, sabotage) {
  const setup = genSetup(1001), ops = genOps(setup, 10);
  const f = await sequence(setup, ops, {}, sabotage);
  return f?.kind === kind ? f.message.slice(0, 160) : `CONTROL DID NOT FAIL (${f?.kind})`;
}

const spoil = {
  data: ({ state }, i) => { if (i === 3) { const m = state.files[0]; for (const t of Object.values(m.commits[m.branches.main].data)) t.set("[99]", { ...[...t.values()][0], id: 99, k: "99", x: "99", k1: 99 }); } },
  status: ({ state }, i) => { if (i === 3) { const m = state.files[0]; m.commits.push({ parents: [m.branches.main], data: structuredClone(m.commits[m.branches.main].data) }); m.branches.main = m.commits.length - 1; for (const w of state.ws) w.source = "main"; } }
};
const controlled = async (note, kind) => { const c = await control(kind, spoil[kind]); note("control", c); assert(!c.startsWith("CONTROL"), c); };

scenario("E1", "Three-way merge model against random sequences", async (note) => {
  await controlled(note, "data");
  e1 = await runE1();
  note("sequences", e1.done); note("operations", JSON.stringify(e1.stats));
  const hot = ["e1-hot1.json", "e1-hot2.json"].filter((f) => fs.existsSync(results(f))).map((f) => JSON.parse(fs.readFileSync(results(f), "utf8")));
  note("extraHotSequences (HOT=1, few keys)", hot.reduce((s, x) => s + x.done, 0));
  note("hotConflicts", hot.reduce((s, x) => s + (x.stats.withConflicts ?? 0), 0));
  const bad = [...e1.failures, ...hot.flatMap((x) => x.failures)].filter((f) => f.kind !== "status");
  assert(e1.done >= 2000, "fewer than 2000 sequences");
  assert(bad.length === 0, `${bad.length} failing sequence(s): ` + bad.slice(0, 3).map((f) => `seed ${f.seed} ${f.message.slice(0, 300)}`).join(" | "));
}, { timeoutMs: 3_600_000 });

scenario("E4", "status() equals the model after every step of E1", async (note) => {
  await controlled(note, "status");
  e1 ??= await runE1();
  note("statusChecks", e1.stats.statusChecks);
  const bad = e1.failures.filter((f) => f.kind === "status");
  assert(bad.length === 0, bad.slice(0, 3).map((f) => `seed ${f.seed} ${f.message}`).join(" | "));
}, { timeoutMs: 3_600_000 });

scenario("E2", "compareRevisions and ws.diff against a full comparison", async (note) => {
  let spoiled = "CONTROL did not fail";
  try { await cmpCase(1000, 0, newStats(), [], true); } catch (e) { spoiled = String(e.message).slice(0, 160); }
  note("control", spoiled); assert(!spoiled.startsWith("CONTROL"), spoiled);
  const stats = newStats(), found = new Map();
  for (const [from, to, rate] of [[1000, 1300, 0], [2000, 2500, 0.45]]) for (let seed = from; seed < to; seed++) {
    try { await cmpCase(seed, rate, stats); stats.cases++; }
    catch (e) { const sig = String(e.message).split("\n")[0].replace(/\d+/g, "").slice(0, 70); const f = found.get(sig) ?? { n: 0, seed, message: String(e.message).slice(0, 500) }; f.n++; found.set(sig, f); }
  }
  note("counts", JSON.stringify({ ...stats, wsShadowedRows: stats.wsShadowedRows?.slice(0, 200) }));
  assert(found.size === 0, [...found.values()].map((f) => `${f.n}x seed ${f.seed}: ${f.message}`).join("\n"));
  // the known differences are counted by the comparison instead of failing it; they fail the scenario here
  const known = ["wsShadowedRows", "wsDroppedTableRowsMissColumns", "couldNotBeMatched", "phantomRows", "wsListsDoltSchemas", "wsUncommittedLeftOut", "positionalUndercount"].filter((k) => stats[k]);
  assert(known.length === 0, "differences seen, see results/e-issues.md: " + known.map((k) => k + "=" + (typeof stats[k] === "number" ? stats[k] : "yes")).join(", "));
}, { timeoutMs: 3_600_000 });

scenario("E3", "Calls of several workspaces at the same time equal some serial order", async (note) => {
  const out = results("e3-run.json");
  const c = await run(path.join(here, "e-conc.mjs"), [0, 3, 6, results("e3-control.json")], { timeoutMs: 600_000, env: { SABOTAGE: "1" } }).done;
  const spoiled = JSON.parse(fs.readFileSync(results("e3-control.json"), "utf8"));
  note("control", spoiled.failures[0]?.message.slice(0, 160) ?? "CONTROL did not fail"); assert(c.code === 0 && spoiled.failures.length > 0, "control");
  if (!process.env.REUSE) {
    const o = await run(path.join(here, "e-conc.mjs"), [0, 250, 10, out], { timeoutMs: 3_600_000 }).done;
    assert(o.code === 0, "e-conc died: " + o.err.slice(-900));
  }
  const x = JSON.parse(fs.readFileSync(out, "utf8"));
  note("counts", JSON.stringify(x.stats));
  assert(x.failures.length === 0, `${x.failures.length} failure(s): ` + x.failures.slice(0, 3).map((f) => `seed ${f.seed} ${f.message.slice(0, 400)}`).join(" | "));
}, { timeoutMs: 3_600_000 });

await main("e");
