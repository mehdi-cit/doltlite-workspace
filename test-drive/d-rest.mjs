// D3 to D5.
import fs from "node:fs";
import path from "node:path";
import { L, raw, commitOn, checkFile, rng, tempDir, run, scenario, assert, here } from "./lib.mjs";
import { readJournal } from "./d-lib.mjs";

export function register({ killRun, CRASH, crashes }) {
  const spot = (jfile) => { const l = readJournal(jfile).at(-1); return !l ? "before the first step" : l.p === "B" ? `inside ${l.s}` : `after ${l.s}`; };
  const evidence = (tag, dir) => fs.cpSync(dir, path.join(here, "results", "d-evidence", tag), { recursive: true, filter: (s) => !s.endsWith("-lock") });
  const check = async (script, args, out, label) => {
    const res = await run(path.join(here, script), args).done;
    try { return JSON.parse(res.out.trim().split("\n").at(-1)); }
    catch { if (CRASH.has(res.code)) crashes.push({ label, code: res.code, err: res.err.slice(-600) }); return { bad: [`checker exit ${res.code}: ${res.err.slice(-600)}`], info: {} }; }
  };
  const childFailed = (res, out, i) => { if (CRASH.has(res.code)) crashes.push({ i, code: res.code, err: res.err.slice(-600) }); if (!res.killed && res.code !== 0) out.childErrors.push(`i=${i} code=${res.code} ${res.err.slice(-500)}`); };

  scenario("D3", "killed while attaching or ending", async (note) => {
    const r = rng(303), out = { kills: 0, dist: {}, violations: [], childErrors: [] }, sum = { sandboxesLeft: 0, sandboxesWithWork: 0, orphanTags: 0 };
    let dir;
    for (let i = 0; i < Number(process.env.D3_COUNT ?? 120); i++) {
      if (i % 40 === 0) {
        dir = tempDir("d3");
        for (const n of ["a", "b"]) { const f = await L.createDatabase(path.join(dir, `${n}.db`), { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1,'x')" }); await L.createBranch(f, "dev", { from: "main" }); }
      }
      const jfile = path.join(dir, `j${i}.jsonl`);
      const target = r.pick(["attach_a", "attach_b", "attach_b", "destroy", "destroy_discard", "destroy_discard", "resume_a"]);
      const res = await killRun([dir, jfile, `ws-t${i}`], { target, nth: 1 + r.int(2), delay: r.next() * { destroy: 55, destroy_discard: 45 }[target] || r.next() * 30 }, "d-child3.mjs");
      childFailed(res, out, i);
      if (res.killed) out.kills++;
      const at = spot(jfile); out.dist[at] = (out.dist[at] ?? 0) + 1;
      const v = await check("d-check3.mjs", [dir, jfile, `ws-t${i}`], out, `d3-${i}`);
      sum.sandboxesLeft += v.info.sandboxes ?? 0; sum.sandboxesWithWork += v.info.withWork ?? 0; sum.orphanTags = Math.max(sum.orphanTags, v.info.orphanTags ?? 0);
      if (v.bad.length) { out.violations.push(`i=${i} ${at}: ${v.bad.join(" | ")}`); evidence(`d3-${i}`, dir); dir = undefined; i += 39 - (i % 40); }
    }
    note("kills", out.kills); note("dist", out.dist); note("cleanup", sum); note("violations", out.violations.slice(0, 10)); note("childErrors", out.childErrors.slice(0, 5));
    assert(!out.violations.length && !out.childErrors.length && !crashes.length, `${out.violations.length} violations, ${out.childErrors.length} child errors, ${crashes.length} crashes`);
  }, { timeoutMs: 900_000 });

  scenario("D4", "killed during housekeeping", async (note) => {
    const { BIG } = await import("./d-hk-lib.mjs");
    const r = rng(404), out = { kills: 0, dist: {}, violations: [], childErrors: [] }, sides = {}, stray = {}, gcTmp = {};
    const base = tempDir("d4base");
    await L.createDatabase(path.join(base, "h.db"), { schema: BIG });
    let dir;
    for (let i = 0; i < Number(process.env.D4_COUNT ?? 120); i++) {
      if (i % 10 === 0 || !dir) { dir = tempDir("d4"); fs.copyFileSync(path.join(base, "h.db"), path.join(dir, "h.db")); }
      const jfile = path.join(dir, `j${i}.jsonl`);
      const [target, max] = r.pick([["createDatabase", 350], ["createDatabase", 350], ["createBranch", 75], ["renameBranch", 65], ["deleteBranch", 40], ["compactDatabase", 180], ["compactDatabase", 180], ["compactDatabase", 180]]);
      const res = await killRun([dir, jfile, i], { target, nth: 1 + r.int(2), delay: r.next() * Number(process.env[`D4_${target}`] ?? max) }, "d-hk.mjs");
      childFailed(res, out, i);
      if (res.killed) out.kills++;
      const at = spot(jfile); out.dist[at] = (out.dist[at] ?? 0) + 1;
      const v = await check("d-check4.mjs", [dir, jfile], out, `d4-${i}`);
      const key = `${at}:${v.info.created ?? v.info.side}`; sides[key] = (sides[key] ?? 0) + 1;
      for (const s of v.info.strayFiles ?? []) stray[`${at}:${s}`] = (stray[`${at}:${s}`] ?? 0) + 1;
      for (const x of v.bad.filter((x) => x.startsWith("GC-TMP"))) { const k = x.replace(/ [A-Z_]+$/, ""); gcTmp[k] = (gcTmp[k] ?? 0) + 1; }
      const other = v.bad.filter((x) => !x.startsWith("GC-TMP"));
      if (other.length) { out.violations.push(`i=${i} ${at}: ${other.join(" | ")}`); evidence(`d4-${i}`, dir); dir = undefined; }
      else for (const f of fs.readdirSync(dir)) if (f !== "h.db" && f !== ".h.db-lock") fs.rmSync(path.join(dir, f), { force: true });
    }
    note("kills", out.kills); note("dist", out.dist); note("outcomeByStep", sides); note("strayFiles", stray); note("violations", out.violations.slice(0, 10)); note("childErrors", out.childErrors.slice(0, 5)); note("gcTmpLeftover", gcTmp);
    assert(!out.violations.length && !out.childErrors.length && !crashes.length && !Object.keys(gcTmp).length, `${out.violations.length} other violations, ${out.childErrors.length} child errors, ${crashes.length} crashes, compaction leftover shown by listDatabases ${JSON.stringify(gcTmp)}`);
  }, { timeoutMs: 900_000 });
}
