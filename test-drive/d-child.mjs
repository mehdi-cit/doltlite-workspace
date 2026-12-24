// The process that gets killed: rounds of attach, edit, save, peer, sync, merge, destroy, compact on two files.
// args: dir journal firstRound sandboxPrefixName rounds selfKillPoint
import path from "node:path";
import { L, commitOn } from "./lib.mjs";
import { editBatch, journal, nap } from "./d-lib.mjs";
const [dir, jfile, first, name, rounds, selfKill] = process.argv.slice(2);
const log = journal(jfile);
const files = { a: path.join(dir, "a.db"), b: path.join(dir, "b.db") };
for (let r = Number(first); r < Number(first) + Number(rounds); r++) {
  let cur = "";
  const step = async (s, fn) => { cur = s; log({ r, s, p: "B" }); process.stdout.write(`S ${s}\n`); await fn(); log({ r, s, p: "E" }); };
  const sb = `${name}-r${r}`;
  const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: sb, committer: { name: "child", email: "c@example.invalid" } });
  log({ r, s: "round", p: "B", sb });
  L.setFaultHook(ws, (point) => { log({ r, s: "hook", p: "P", point }); if (selfKill === `${cur}:${point}`) process.kill(process.pid, "SIGKILL"); process.stdout.write(`S ${cur}:${point}\n`); nap(8); });
  for (const id of ["a", "b"]) await step(`attach_${id}`, () => ws.attachInstance(id, files[id]));
  for (const id of ["a", "b"]) await step(`edit_${id}`, () => ws.executeBatch(id, editBatch(r)));
  await step("saveWork", () => ws.saveWork(`round ${r}`));
  for (const id of ["a", "b"]) await step(`peer_${id}`, () => commitOn(files[id], "main", `INSERT INTO peer VALUES (${r})`));
  await step("sync", () => ws.syncFromSource());
  await step("mergeBack", () => ws.mergeBack());
  await step("destroy", () => ws.destroy());
  if (r % 2 === 0) for (const id of ["a", "b"]) await step(`compact_${id}`, () => L.compactDatabase(files[id]));
}
log({ s: "done", p: "E" });
