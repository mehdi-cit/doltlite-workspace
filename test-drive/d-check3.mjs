// D3 check, fresh process. args: dir journal name
import path from "node:path";
import { L, raw, checkFile } from "./lib.mjs";
import { readJournal } from "./d-lib.mjs";
const [dir, jfile, name] = process.argv.slice(2);
const bad = [], info = { sandboxes: 0, withWork: 0, orphanTags: 0 };
const J = readJournal(jfile);
const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.code ?? e.message; } };
for (const id of ["a", "b"]) {
  const f = path.join(dir, `${id}.db`);
  const branches = raw(f, "SELECT name FROM dolt_branches").map((x) => x.name);
  const boxes = branches.filter((b) => b.startsWith("ws-"));
  const tags = raw(f, "SELECT tag_name FROM dolt_tags").map((x) => x.tag_name);
  info.sandboxes += boxes.length;
  if (boxes.length > 1) bad.push(`${id}: ${boxes.length} sandboxes`);
  for (const sb of boxes) {
    if (!tags.includes(`doltlite-workspace/source/${sb}`)) bad.push(`${id}: ${sb} has no record of its source`);
    for (const force of [false, true]) {
      const c = await code(L.deleteBranch(f, "dev", { force }));
      if (c !== (process.env.D_BREAK ? "expected-something-else" : "BRANCH_IN_USE")) bad.push(`${id}: deleteBranch(dev, force=${force}) with a live sandbox gave ${c}`);
    }
  }
  const listed = await L.listSandboxes(f, { sourceBranch: "dev" });
  if (listed.map((s) => s.name).join() !== boxes.join()) bad.push(`${id}: listSandboxes ${listed.map((s) => s.name)} vs ${boxes}`);
  const work = listed.filter((s) => s.dirty || s.unmergedCommits > 0).map((s) => s.name);
  info.withWork += work.length;
  const first = await L.deleteSandboxes(f, boxes, { sourceBranch: "dev" });
  for (const d of first) if (d.status !== (work.includes(d.name) ? "skipped" : "deleted")) bad.push(`${id}: deleteSandboxes without force: ${JSON.stringify(d)}`);
  if (work.length) for (const d of await L.deleteSandboxes(f, work, { sourceBranch: "dev", force: true })) if (d.status !== "deleted") bad.push(`${id}: forced delete ${JSON.stringify(d)}`);
  for (const v of checkFile(f)) if (v.startsWith("tag left:")) info.orphanTags++; else bad.push(`${id}: ${v}`);
  // afterwards branch management works again, whatever records stayed behind
  const c1 = await code(L.renameBranch(f, "dev", "dev2")), c2 = await code(L.renameBranch(f, "dev2", "dev"));
  if (c1 !== "ok" || c2 !== "ok") bad.push(`${id}: rename of the source after cleanup: ${c1} ${c2}`);
}
// the same sandbox name can be attached fresh again
const r = J.at(-1)?.r ?? 1;
const ws = new L.Workspace({ defaultSourceBranch: "dev", sandboxBranchName: `${name}-r${r}` });
try { for (const id of ["a", "b"]) await ws.attachInstance(id, path.join(dir, `${id}.db`)); await ws.destroy(); }
catch (e) { bad.push(`fresh attach with the old name: ${e.code} ${e.message}`); }
console.log(JSON.stringify({ bad, info }));
