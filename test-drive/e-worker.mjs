// node e-worker.mjs <from> <to> <ops> <unique 0|1> <outFile>: run the seeds from..to-1, shrink the first failure of each kind.
import fs from "node:fs";
import { genSetup, genOps, sequence, shrink } from "./e-run.mjs";

const [from, to, nops, unique, out] = process.argv.slice(2);
const stats = {}, failures = [], shrunk = new Set();
let done = 0;
const save = () => fs.writeFileSync(out, JSON.stringify({ done, stats, failures }, null, 1));
for (let seed = Number(from); seed < Number(to); seed++) {
  const setup = genSetup(seed, { unique: unique === "1" }), ops = genOps(setup, Number(nops));
  const f = await sequence(setup, ops, stats);
  done++;
  if (f) {
    const rec = { seed, tables: setup.tables, files: setup.files, ...f };
    const sig = f.kind + ":" + f.message.replace(/[0-9]+/g, "").slice(0, 60);
    if (!shrunk.has(sig) && shrunk.size < 6) { shrunk.add(sig); const s = await shrink(setup, ops.slice(0, f.at + 1), f.kind); rec.shrunk = { setup: s.setup, ops: s.ops, failure: s.failure }; }
    failures.push(rec); save();
    console.log(`seed ${seed} ${f.message.slice(0, 300)}`);
  }
  if (done % 50 === 0) save();
}
save();
process.exit(0);
