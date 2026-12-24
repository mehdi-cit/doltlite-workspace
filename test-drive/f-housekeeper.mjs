// Process agent of F3: creates, compares, renames and deletes branches while workers merge into main.
// Usage: node f-housekeeper.mjs <file> <iterations>
import { L, retry } from "./lib.mjs";

const [file, n] = process.argv.slice(2);
const names = async () => (await L.listBranches(file)).map((b) => b.name);
const fail = (msg) => { throw new Error("CHECK FAILED: " + msg); };
/** A documented refusal with this code; busy retries are repeated. */
async function refused(fn, code, msg) {
  const r = await retry(async () => {
    try { await fn(); } catch (e) { if (e?.code === code) return "ok"; throw e; }
    fail(`${msg}: no error, expected ${code}`);
  });
  return r.value;
}
let done = 0, retries = 0;
try {
  for (let i = 1; i <= Number(n); i++) {
    const c = await retry(() => L.createBranch(file, `hk/b${i}`, { from: "main" })); retries += c.attempts - 1;
    if (!(await names()).includes(`hk/b${i}`)) fail(`hk/b${i} not listed after create`);
    const cmp = await retry(() => L.compareRevisions(file, "main", `hk/b${i}`)); retries += cmp.attempts - 1;
    if (!cmp.value || typeof cmp.value.identical !== "boolean") fail(`compare hk/b${i} returned no result`);
    const rn = await retry(() => L.renameBranch(file, `hk/b${i}`, `hk/r${i}`)); retries += rn.attempts - 1;
    const after = await names();
    if (after.includes(`hk/b${i}`) || !after.includes(`hk/r${i}`)) fail(`rename hk/b${i} -> hk/r${i} not reflected`);
    const del = await retry(() => L.deleteBranch(file, `hk/r${i}`)); retries += del.attempts - 1;
    if ((await names()).includes(`hk/r${i}`)) fail(`hk/r${i} still listed after delete`);
    if (i % 5 === 0) {
      await refused(() => L.deleteBranch(file, "main"), "BRANCH_PROTECTED", "delete main");
      await refused(() => L.renameBranch(file, "main", "hk/x"), "BRANCH_PROTECTED", "rename main");
    }
    done++;
  }
  console.log(JSON.stringify({ ok: true, done, retries }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, done, code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 300) }));
  process.exitCode = 1;
}
