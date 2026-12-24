// A fresh process after a kill: inspect with the bare driver, compare with the journal, recover as the guide says, inspect again.
// args: dir journal stateFile choose(discard|redo)   prints one JSON line
import fs from "node:fs";
import path from "node:path";
import { L, raw, commitOn, checkFile } from "./lib.mjs";
import { N, editBatch, readJournal } from "./d-lib.mjs";
const [dir, jfile, sfile, choose] = process.argv.slice(2);
const files = { a: path.join(dir, "a.db"), b: path.join(dir, "b.db") };
const state = JSON.parse(fs.readFileSync(sfile, "utf8")); // { merged: [rounds], peers: { a: [], b: [] } }
const bad = [], info = {};
const J = readJournal(jfile);
const roundLine = J.filter((l) => l.s === "round").at(-1);
const r = roundLine?.r, sb = roundLine?.sb;
const mine = J.filter((l) => l.r === r);
const B = (s) => mine.some((l) => l.s === s && l.p === "B"), E = (s) => mine.some((l) => l.s === s && l.p === "E");
const mi = mine.findIndex((l) => l.s === "mergeBack" && l.p === "B");
const hooked = (pt) => mi >= 0 && mine.slice(mi).some((l) => l.point === pt);
// rounds completed earlier in this life
for (const l of J) if (l.p === "E" && l.r !== r) { if (l.s === "mergeBack") state.merged.push(l.r); if (l.s.startsWith("peer_")) state.peers[l.s.slice(5)].push(l.r); }

const rowsOf = (t, round) => Number(raw(t, "SELECT count(*) AS n FROM ledger WHERE round = ?", [round])[0].n);
function inspectMain(id, merged) {
  const f = files[id];
  const n = Number(raw(f, "SELECT n FROM tally")[0].n) + Number(process.env.D_BREAK ?? 0);
  if (n !== merged.length) bad.push(`${id}: tally ${n}, expected ${merged.length}`);
  const got = raw(f, "SELECT round, count(*) AS c FROM ledger GROUP BY round ORDER BY round").map((x) => `${x.round}:${x.c}`).join(",");
  const last = merged.at(-1) ?? 0;
  const exp = merged.filter((m) => m > last - 3).map((m) => `${m}:${N}`).join(",");
  if (got !== exp) bad.push(`${id}: ledger ${got} expected ${exp}`);
}
const actualMerged = {};
const branchesBefore = {};
for (const id of ["a", "b"]) {
  const f = files[id];
  const branches = raw(f, "SELECT name, dirty FROM dolt_branches");
  branchesBefore[id] = branches.map((b) => b.name);
  if (branches.find((b) => b.name === "main").dirty) {
    if (B(`peer_${id}`) && !E(`peer_${id}`)) { raw(f, "SELECT dolt_commit('-Am', 'peer finishes')"); info.peerDirty = 1; }
    else bad.push(`${id}: main is dirty after the kill`);
  }
  if (r === undefined) { inspectMain(id, state.merged); continue; }
  const has = rowsOf(f, r);
  if (has !== 0 && has !== N) bad.push(`${id}: main holds ${has} of ${N} rows of round ${r}`);
  actualMerged[id] = has === N;
  const must = E("mergeBack") || (id === "a" && (hooked("afterCommit:a") || hooked("beforeCommit:b")));
  const may = B("mergeBack");
  if (must && !actualMerged[id]) bad.push(`${id}: round ${r} logged as merged is missing from main`);
  if (!may && actualMerged[id]) bad.push(`${id}: round ${r} is on main although mergeBack never started`);
  inspectMain(id, actualMerged[id] ? [...state.merged, r] : state.merged);
  const p = raw(f, "SELECT id FROM peer ORDER BY id").map((x) => Number(x.id));
  const hasPeer = p.includes(r);
  if (E(`peer_${id}`) && !hasPeer) bad.push(`${id}: finished peer commit ${r} lost`);
  if (!B(`peer_${id}`) && hasPeer) bad.push(`${id}: peer row ${r} from nowhere`);
  if (hasPeer) state.peers[id].push(r);
  // the sandbox
  const exists = branchesBefore[id].includes(sb);
  if (!exists) {
    if (E(`attach_${id}`) && !B("destroy")) bad.push(`${id}: sandbox of an attached round is gone`);
  } else {
    const t = `${f}@${sb}`;
    const c = rowsOf(t, r);
    if (c !== 0 && c !== N) bad.push(`${id}: sandbox holds ${c} of ${N} rows (batch not atomic)`);
    if (E(`edit_${id}`) && c !== N) bad.push(`${id}: acknowledged edit of round ${r} missing in the sandbox`);
    if (!B(`edit_${id}`) && c !== 0) bad.push(`${id}: sandbox holds rows before the edit started`);
    if (E("saveWork") && !B("sync")) {
      if (Number(raw(t, "SELECT count(*) AS n FROM dolt_status")[0].n) !== 0) bad.push(`${id}: saved work is not committed`);
    }
    const ic = raw(t, "PRAGMA integrity_check"); if (Object.values(ic[0])[0] !== "ok") bad.push(`${id}: integrity_check of sandbox`);
  }
}
if (actualMerged.b && !actualMerged.a) bad.push(`round ${r} on b but not on a (commit order is a, b)`);
info.partialSeen = actualMerged.a !== undefined && actualMerged.a !== actualMerged.b ? 1 : 0;

// ---- recovery as documented -------------------------------------------------------------------------------
if (r !== undefined && !(E("destroy"))) {
  const complete = (B("saveWork") || (E("edit_a") && E("edit_b")));
  const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: sb, committer: { name: "recovery", email: "r@example.invalid" } });
  try {
    for (const id of ["a", "b"]) {
      try { await ws.attachInstance(id, files[id], { resume: true }); }
      catch (e) { if (e.code !== "SANDBOX_MISSING") throw e; await ws.attachInstance(id, files[id]); info.freshAttach = 1; }
    }
    if (B("destroy") || E("mergeBack")) { info.action = "finish-destroy"; const o = await ws.mergeBack(); if (o.some((x) => x.status !== "skipped")) bad.push(`merge after a finished merge was not skipped: ${JSON.stringify(o)}`); actualMerged.a = actualMerged.b = true; }
    else if (complete || B("mergeBack") || choose === "redo") {
      info.action = complete ? "finish" : "redo";
      for (const id of ["a", "b"]) {
        const c = Number((await ws.queryInstance(id, "SELECT count(*) AS n FROM ledger WHERE round = ?", [r]))[0].n);
        if (c === 0) { if (complete) bad.push(`${id}: complete work not visible after resume`); await ws.executeBatch(id, editBatch(r)); }
      }
      await ws.saveWork(`recovered ${r}`);
      await ws.mergeBack();
      const again = await ws.mergeBack();
      if (again.some((x) => x.status !== "skipped")) bad.push(`second mergeBack not skipped: ${JSON.stringify(again)}`);
      actualMerged.a = actualMerged.b = true;
    } else { info.action = "discard"; }
    await ws.destroy(info.action === "discard" ? { discard: true } : undefined);
  } catch (e) {
    bad.push(`recovery failed: ${e.code ?? ""} ${e.message}`);
    await ws.close().catch(() => undefined);
  }
  if (actualMerged.a && actualMerged.b) state.merged.push(r);
} else if (r !== undefined) { info.action = "nothing"; state.merged.push(r); }
else info.action = "nothing";

for (const id of ["a", "b"]) {
  inspectMain(id, state.merged);
  const p = raw(files[id], "SELECT id FROM peer ORDER BY id").map((x) => Number(x.id));
  if (p.join() !== state.peers[id].slice().sort((x, y) => x - y).join()) bad.push(`${id}: peer rows ${p.slice(-5)} expected ${state.peers[id].slice(-5)}`);
  for (const v of checkFile(files[id])) {
    if (v.startsWith("tag left:")) info.orphanTags = (info.orphanTags ?? 0) + 1;
    else bad.push(`${id}: ${v}`);
  }
}
info.next = (r ?? Number(state.next ?? 1) - 1) + 1;
state.next = info.next;
fs.writeFileSync(sfile, JSON.stringify(state));
console.log(JSON.stringify({ bad, info }));
