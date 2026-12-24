// D4: housekeeping that gets killed. args: dir journal seed
import path from "node:path";
import { L, commitOn, rng } from "./lib.mjs";
import { journal } from "./d-lib.mjs";
import { snapshot, BIG } from "./d-hk-lib.mjs";
const [dir, jfile, seed] = process.argv.slice(2);
const log = journal(jfile), main = path.join(dir, "h.db"), r = rng(Number(seed));
log({ s: "start", p: "E", snap: snapshot(main) });
for (let i = 1; i < 30; i++) {
  const step = async (s, args, fn) => { log({ s, p: "B", args }); process.stdout.write(`S ${s}\n`); await fn(); log({ s, p: "E", snap: snapshot(main) }); };
  const n = `n${seed}-${i}`;
  await step("createDatabase", { file: `${n}.db` }, () => L.createDatabase(path.join(dir, `${n}.db`), { schema: BIG }));
  await step("createBranch", { name: n }, () => L.createBranch(main, n, { from: "main" }));
  await step("garbage", { name: n }, () => commitOn(main, n, `UPDATE t SET v = hex(randomblob(60)) WHERE id % ${2 + r.int(3)} = 0`));
  await step("renameBranch", { name: n, to: `${n}-x` }, () => L.renameBranch(main, n, `${n}-x`));
  await step("deleteBranch", { name: `${n}-x` }, () => L.deleteBranch(main, `${n}-x`, { force: true }));
  await step("compactDatabase", {}, () => L.compactDatabase(main));
}
