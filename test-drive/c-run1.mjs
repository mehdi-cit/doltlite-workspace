// ad hoc driver: node c-run1.mjs script args...  (prints child output)
import { run } from "./lib.mjs";
const [s, ...a] = process.argv.slice(2);
const r = await run(s, a, { timeoutMs: 580_000 }).done;
console.log(r.code, r.signal, r.out.slice(-4000), r.err.slice(-3000));
