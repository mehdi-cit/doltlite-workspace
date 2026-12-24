// node g-client.mjs <folder> <client> <orders>: a client of G1 in its own process. Prints one JSON line.
import path from "node:path";
import { rng } from "./lib.mjs";
import { placeOrder, SCHEMAS } from "./g-lib.mjs";
const [dir, client, n] = process.argv.slice(2);
const files = Object.fromEntries(Object.keys(SCHEMAS).map((k) => [k, path.join(dir, `${k}.db`)]));
const r = rng(1000 + Number(client)), log = [], stats = {};
for (let i = 0; i < Number(n); i++) log.push(await placeOrder(files, Number(client) * 1000 + i, Number(client), r, stats));
console.log(JSON.stringify({ log, stats }));
process.exit(0);
