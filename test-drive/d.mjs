// Section D: crash and recovery.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { L, rng, tempDir, run, scenario, main, assert, here } from "./lib.mjs";
import { SCHEMA, readJournal } from "./d-lib.mjs";

const keep = path.join(here, "results", "d-evidence");
const CRASH = new Set([3221225477, 139, 3221226505]);
const crashes = [];

async function freshPair() {
  const dir = tempDir("d");
  for (const n of ["a", "b"]) await L.createDatabase(path.join(dir, `${n}.db`), { schema: SCHEMA });
  const sfile = path.join(dir, "state.json");
  fs.writeFileSync(sfile, JSON.stringify({ merged: [], peers: { a: [], b: [] }, next: 1 }));
  return { dir, sfile };
}

/** Start the child and kill it: `plan.target` step (plus delay ms) or after plan.at ms from its first step. */
function killRun(args, plan, script = "d-child.mjs") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, script), ...args.map(String)], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "", buf = "", seen = 0, armed = false, killed = false;
    const kill = () => { if (child.exitCode === null) { killed = true; child.kill("SIGKILL"); } };
    const fire = (ms) => {
      if (ms > 25) setTimeout(() => fire(0.01), ms - 20).unref?.();
      else { const end = performance.now() + ms; while (performance.now() < end); kill(); }
    };
    const hang = setTimeout(() => { err += "HANG"; kill(); }, 60_000);
    child.stderr.on("data", (d) => { err += d; });
    child.stdout.on("data", (d) => {
      buf += d; let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const s = buf.slice(2, i).trim(); buf = buf.slice(i + 1);
        if (armed) continue;
        if (plan.at !== undefined) { armed = true; fire(plan.at); }
        else if (s === plan.target && ++seen === plan.nth) { armed = true; fire(plan.delay); }
      }
    });
    child.on("exit", (code, signal) => { clearTimeout(hang); resolve({ code, signal, err, killed }); });
  });
}

function where(jfile) {
  const last = readJournal(jfile).at(-1);
  if (!last) return "before the first step";
  if (last.p === "P") return `inside ${readJournal(jfile).filter((l) => l.p === "B").at(-1).s} at ${last.point}`;
  if (last.p === "B") return last.s === "round" ? "between: round start" : `inside ${last.s}`;
  return `between: after ${last.s}`;
}

async function calibrate() {
  const { dir } = await freshPair();
  const jfile = path.join(dir, "cal.jsonl");
  const res = await run(path.join(here, "d-child.mjs"), [dir, jfile, 1, "ws-cal", 4, ""]).done;
  assert(res.code === 0, `calibration child failed: ${res.code} ${res.err}`);
  const open = {}, dur = {};
  for (const l of readJournal(jfile)) { if (l.p === "B") open[l.s] = l.t; else if (l.p === "E" && open[l.s] !== undefined) (dur[l.s] ??= []).push(l.t - open[l.s]); }
  return Object.fromEntries(Object.entries(dur).map(([k, v]) => [k, v.sort((x, y) => x - y)[v.length >> 1]]));
}

/** `count` kills chosen by `pick(random)`, each followed by a recovery process. */
async function campaign(seed, count, pick, tag) {
  const r = rng(seed);
  const out = { kills: 0, notKilled: 0, dist: {}, actions: {}, violations: [], recoveryViolations: [], orphanTags: 0, freshAttach: 0, partialSeen: 0, childErrors: [] };
  let pair;
  for (let i = 0; i < count; i++) {
    if (i % 25 === 0) { pair = await freshPair(); }
    const jfile = path.join(pair.dir, `j${i}.jsonl`);
    const first = JSON.parse(fs.readFileSync(pair.sfile, "utf8")).next;
    const plan = pick(r);
    const res = await killRun([pair.dir, jfile, first, `ws-${tag}${i}`, 4, plan.self ?? ""], plan);
    if (plan.self && res.code !== 0) res.killed = true;
    if (CRASH.has(res.code)) { crashes.push({ seed, i, plan, code: res.code, err: res.err.slice(-600) }); }
    if (res.killed) out.kills++; else { out.notKilled++; if (res.code !== 0) out.childErrors.push(`i=${i} code=${res.code} ${res.err.slice(-500)}`); }
    const spot = where(jfile);
    if (res.killed) out.dist[spot] = (out.dist[spot] ?? 0) + 1;
    const snap = path.join(pair.dir, "snap"); fs.rmSync(snap, { recursive: true, force: true }); fs.mkdirSync(snap);
    for (const f of fs.readdirSync(pair.dir)) if (/^(\.?[ab]\.db|state\.json)/.test(f) && !f.endsWith("-lock")) fs.copyFileSync(path.join(pair.dir, f), path.join(snap, f));
    const rec = await run(path.join(here, "d-recover.mjs"), [pair.dir, jfile, pair.sfile, r.chance(0.5) ? "redo" : "discard"]).done;
    let v;
    try { v = JSON.parse(rec.out.trim().split("\n").at(-1)); }
    catch { if (CRASH.has(rec.code)) crashes.push({ seed, i, in: "recover", code: rec.code, err: rec.err.slice(-600) }); v = { bad: [`recovery process exit ${rec.code}: ${rec.err.slice(-700)}`], info: {} }; }
    if (v.bad.length) {
      out.violations.push(`seed=${seed} i=${i} at ${spot}: ${v.bad.join(" | ")}`);
      const d = path.join(keep, `${tag}-${i}`); fs.mkdirSync(d, { recursive: true });
      fs.cpSync(snap, d, { recursive: true }); fs.copyFileSync(jfile, path.join(d, "journal.jsonl"));
      pair = await freshPair();
    }
    out.actions[v.info.action] = (out.actions[v.info.action] ?? 0) + 1;
    out.orphanTags = Math.max(out.orphanTags, v.info.orphanTags ?? 0);
    out.freshAttach += v.info.freshAttach ?? 0;
    out.partialSeen += v.info.partialSeen ?? 0;
  }
  return out;
}

const STEPS = ["attach_a", "attach_b", "edit_a", "edit_b", "saveWork", "peer_a", "sync", "mergeBack", "mergeBack", "mergeBack", "destroy", "destroy", "compact_a", "compact_b"];
const HOOKS = ["afterPrepare:a", "afterPrepare:b", "beforeCommit:a", "afterCommit:a", "beforeCommit:b", "afterCommit:b"];
let d1;
scenario("D1", "killed at a random moment (150 kills, two files)", async (note) => {
  const dur = await calibrate();
  note("stepMsMedian", Object.fromEntries(Object.entries(dur).map(([k, v]) => [k, Math.round(v)])));
  const total = Object.entries(dur).reduce((a, [, v]) => a + v, 0);
  const count = Number(process.env.D_COUNT ?? 150);
  d1 = await campaign(Number(process.env.D_SEED ?? 101), count, (r) => {
    const x = r.next();
    if (x < 0.25) return { at: r.next() * total * 2 };
    if (x < 0.33) return { self: `${r.pick(["mergeBack", "mergeBack", "sync"])}:${r.pick(HOOKS)}` };
    if (x < 0.55) return { target: `mergeBack:${r.pick(HOOKS)}`, nth: 1 + r.int(2), delay: r.next() * 30 };
    const target = r.pick(STEPS);
    return { target, nth: target.startsWith("compact") ? 1 : 1 + r.int(2), delay: r.next() * (dur[target] ?? 20) * 0.95 };
  }, "k");
  for (const k of ["kills", "notKilled", "dist", "partialSeen", "childErrors"]) note(k, d1[k]);
  note("violations", d1.violations.slice(0, 10));
  assert(d1.violations.length === 0 && d1.childErrors.length === 0, `${d1.violations.length} violating kills, ${d1.childErrors.length} child errors`);
  assert(crashes.length === 0, "native crash: " + JSON.stringify(crashes.slice(0, 2)));
}, { timeoutMs: 900_000 });

scenario("D2", "recovery as documented after each kill of D1", async (note) => {
  assert(d1, "run together with D1");
  note("actions", d1.actions); note("freshAttachAfterSANDBOX_MISSING", d1.freshAttach); note("orphanTagsMax", d1.orphanTags);
  note("violations", d1.violations.length);
  assert(d1.violations.length === 0, d1.violations.slice(0, 3).join("\n"));
});
export { campaign, calibrate, killRun, freshPair, CRASH, crashes };
if (process.argv[1].endsWith("d.mjs")) {
  (await import("./d-rest.mjs")).register({ killRun, CRASH, crashes });
  await import("./d-part5.mjs");
  await import("./d-part6.mjs");
  await main("d");
}
