// D3: killed while attaching or ending. Sandboxes are made from the branch `dev`. args: dir journal name
import path from "node:path";
import { L } from "./lib.mjs";
import { journal } from "./d-lib.mjs";
const [dir, jfile, name] = process.argv.slice(2);
const log = journal(jfile);
const files = { a: path.join(dir, "a.db"), b: path.join(dir, "b.db") };
for (let r = 1; r < 40; r++) {
  const step = async (s, fn) => { log({ r, s, p: "B" }); process.stdout.write(`S ${s}\n`); await fn(); log({ r, s, p: "E" }); };
  const make = () => new L.Workspace({ defaultSourceBranch: "dev", sandboxBranchName: `${name}-r${r}` });
  let ws = make();
  for (const id of ["a", "b"]) await step(`attach_${id}`, () => ws.attachInstance(id, files[id]));
  for (const id of ["a", "b"]) await ws.executeInstance(id, "INSERT INTO t(v) VALUES (?)", [`${name}-r${r}`]);
  if (r % 2) await ws.saveWork("s");
  if (r % 3 === 0) { await step("close", () => ws.close()); ws = make(); for (const id of ["a", "b"]) await step(`resume_${id}`, () => ws.attachInstance(id, files[id], { resume: true })); }
  if (r % 2 && r % 4 === 1) { await step("mergeBack", () => ws.mergeBack()); await step("destroy", () => ws.destroy()); }
  else await step("destroy_discard", () => ws.destroy({ discard: true }));
}
