// D5: failure at every point of a three-file merge.
import path from "node:path";
import { L, raw, checkFile, tempDir, run, scenario, assert, here } from "./lib.mjs";

const IDS = ["a", "b", "c"];
const POINTS = ["afterPrepare", "beforeCommit", "afterCommit"].flatMap((p) => IDS.map((i) => `${p}:${i}`));
async function trio() {
  const dir = tempDir("d5"), files = {};
  for (const id of IDS) files[id] = await L.createDatabase(path.join(dir, `${id}.db`), { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO t VALUES (1,0); CREATE TABLE log(id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT)" });
  return { dir, files };
}
const head = (f) => raw(f, "SELECT hash FROM dolt_branches WHERE name = 'main'")[0].hash;
const state = (f) => ({ n: Number(raw(f, "SELECT n FROM t")[0].n), rows: Number(raw(f, "SELECT count(*) AS c FROM log")[0].c), merges: Number(raw(f, "SELECT count(*) AS c FROM dolt_log WHERE message LIKE 'Merge %'")[0].c) });
async function open(files, sb, resume = false) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: sb });
  for (const id of IDS) await ws.attachInstance(id, files[id], { resume });
  return ws;
}
async function edit(ws) { for (const id of IDS) await ws.executeInstance(id, "UPDATE t SET n = n + 1; INSERT INTO log(who) VALUES ('mine')"); await ws.saveWork("w"); }
const describe = (e, files, heads) => ({ type: e?.constructor?.name, code: e?.code, partial: e?.partial, moved: IDS.filter((i) => head(files[i]) !== heads[i]).join(""), refusal: e ? L.refusalOf(e) : undefined });
function finished(files, problems, label) {
  for (const id of IDS) {
    const s = state(files[id]);
    if (s.n !== 1 || s.rows !== 1 || s.merges !== 1) problems.push(`${label} ${id}: ${JSON.stringify(s)} (expected one merge, once)`);
    problems.push(...checkFile(files[id]).map((v) => `${label} ${id}: ${v}`));
  }
}

scenario("D5", "partial merge: a failure at each point of a three-file merge", async (note) => {
  const problems = [], table = {};
  const broken = Number(process.env.D_BREAK ?? 0);
  const cases = [...POINTS.map((p) => [p]), ["beforeCommit:a", "beforeCommit:b"], ["beforeCommit:a", "beforeCommit:c"], ["beforeCommit:b", "beforeCommit:c"], ["beforeCommit:a", "beforeCommit:b", "beforeCommit:c"]];
  for (const [i, points] of cases.entries()) {
    const label = points.join("+"), { files } = await trio(), ws = await open(files, `ws-f${i}`);
    await edit(ws);
    const heads = Object.fromEntries(IDS.map((x) => [x, head(files[x])]));
    L.setFaultHook(ws, (p) => { if (points.includes(p)) throw new Error("injected"); });
    const e = await ws.mergeBack().then(() => undefined, (x) => x);
    L.setFaultHook(ws, undefined);
    const d = describe(e, files, heads); table[label] = `${d.type} partial=${d.partial} moved=${d.moved || "-"} refusalOf=${d.refusal}`;
    let exp = "";
    if (points[0].startsWith("beforeCommit")) exp = IDS.filter((x) => !points.includes(`beforeCommit:${x}`)).join("");
    else if (points[0].startsWith("afterCommit")) exp = IDS.slice(0, IDS.indexOf(points[0].at(-1)) + 1).join("");
    if (!e) problems.push(`${label}: no error`);
    if (d.moved !== exp + (broken ? "z" : "")) problems.push(`${label}: moved ${d.moved}, expected ${exp}`);
    if (points[0].startsWith("beforeCommit") && d.partial !== (d.moved.length > 0 && d.moved.length < 3)) problems.push(`${label}: partial=${d.partial} with moved=${d.moved}`);
    if (d.moved) { const x = await ws.destroy().then(() => "destroyed", (er) => er.code); if (d.moved.length < 3 && x !== "UNMERGED_WORK") problems.push(`${label}: destroy after a half merge gave ${x}`); }
    await ws.mergeBack(); await ws.mergeBack(); await ws.destroy();
    finished(files, problems, label);
  }
  // real kills at each point, finished by another process
  const killed = {};
  for (const [i, point] of POINTS.entries()) {
    const { dir, files } = await trio(), sb = `ws-k${i}`;
    const res = await run(path.join(here, "d-child5.mjs"), [dir, sb, point]).done;
    if (res.code === 0) problems.push(`kill ${point}: the child was not killed`);
    killed[point] = IDS.filter((x) => state(files[x]).n === 1).join("") || "-";
    const exp = point.startsWith("afterPrepare") ? "-" : IDS.slice(0, IDS.indexOf(point.at(-1)) + (point.startsWith("afterCommit") ? 1 : 0)).join("") || "-";
    if (killed[point] !== exp) problems.push(`kill ${point}: moved ${killed[point]}, expected ${exp}`);
    const ws = await open(files, sb, true);
    await ws.mergeBack(); await ws.mergeBack(); await ws.destroy();
    finished(files, problems, `kill ${point}`);
  }
  // the report when the retry itself fails again, or meets a conflict, after a partial merge
  const second = {};
  for (const [label, between] of [["retry fails again", null], ["peer conflicts before retry", "UPDATE t SET n = 50"]]) {
    const { files } = await trio(), ws = await open(files, "ws-again");
    await edit(ws);
    L.setFaultHook(ws, (p) => { if (p !== "beforeCommit:a" && p.startsWith("beforeCommit")) throw new Error("injected"); });
    await ws.mergeBack().catch(() => undefined);
    const heads = Object.fromEntries(IDS.map((x) => [x, head(files[x])]));
    if (between) { L.setFaultHook(ws, undefined); raw(`${files.b}@main`, `${between}; SELECT dolt_commit('-Am','peer')`, [], { exec: true }); heads.b = head(files.b); }
    const e = await ws.mergeBack().then(() => undefined, (x) => x);
    const d = describe(e, files, heads); second[label] = `${d.type} partial=${d.partial} movedNow=${d.moved || "-"} refusalOf=${d.refusal}; on main: ${IDS.map((x) => state(files[x]).n).join(",")}; destroy() -> ${await ws.destroy().then(() => "destroyed", (er) => er.code)}`;
    await ws.close();
  }
  // the same for a three-file sync: no file of main may move and a re-run finishes
  const sync = {};
  for (const point of POINTS) {
    const { files } = await trio(), ws = await open(files, "ws-sync");
    await edit(ws);
    for (const id of IDS) raw(`${files[id]}@main`, "INSERT INTO log(who) VALUES ('peer'); SELECT dolt_commit('-Am','peer')", [], { exec: true });
    const mains = IDS.map((x) => head(files[x]));
    L.setFaultHook(ws, (p) => { if (p === point) throw new Error("injected"); });
    const e = await ws.syncFromSource().then(() => undefined, (x) => x);
    L.setFaultHook(ws, undefined);
    sync[point] = `partial=${e?.partial} behind=${(await ws.status()).map((s) => s.behindSource).join(",")}`;
    if (mains.join() !== IDS.map((x) => head(files[x])).join()) problems.push(`sync ${point}: main moved`);
    await ws.syncFromSource();
    if ((await ws.status()).some((s) => s.behindSource !== 0)) problems.push(`sync ${point}: re-run did not finish`);
    await ws.destroy({ discard: true });
  }
  note("cases", table); note("realKillsMoved", killed); note("secondAttempt", second); note("sync", sync); note("problems", problems.slice(0, 15));
  assert(problems.length === 0, problems.slice(0, 5).join("\n"));
});
