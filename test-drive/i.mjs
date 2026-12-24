// Section I (consumer view), tester T4. Expected results are written before each run.
import fs from "node:fs";
import path from "node:path";
import { execSync, execFileSync, spawnSync } from "node:child_process";

import { here, tempDir, scenario, main, same, raw, L, sleep } from "./lib.mjs";
import { tsBlocks, assemble, preludeFor, REPO as ROOT } from "./i-docs.mjs";
const NM = (fixture) => { const nm = path.join(fixture, "node_modules"); fs.mkdirSync(path.join(nm, "@dolthub"), { recursive: true }); fs.symlinkSync(ROOT, path.join(nm, "doltlite-workspace"), "junction"); fs.symlinkSync(path.join(ROOT, "node_modules/@dolthub/doltlite"), path.join(nm, "@dolthub/doltlite"), "junction"); };
const runMod = (fixture, name, source) => { const f = path.join(fixture, name + ".mts"); fs.writeFileSync(f, source); const r = spawnSync(process.execPath, [f], { cwd: fixture, encoding: "utf8", timeout: 240_000 }); return { status: r.status, signal: r.signal, out: r.stdout + r.stderr }; };

const REPO = path.resolve(here, "..");
const sh = (cmd, cwd, timeout = 280_000) => execSync(cmd, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 64 * 1024 * 1024 });
const sha = (f) => execSync(`sha1sum "${f}"`, { encoding: "utf8" }).split(" ")[0];
const fileSet = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: false }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.split(path.sep).join("/")).sort();

// I1: pack the existing dist (no rebuild), install it in an empty consumer project, use it from ESM, CJS and strict TypeScript.
scenario("I1", "Fresh install: ESM, CommonJS and strict TypeScript", async (note) => {
  const tgz0 = path.join(REPO, "doltlite-workspace-0.1.0.tgz");
  const distIndexBefore = fs.statSync(path.join(REPO, "dist/index.js")).mtimeMs;
  const tgzSha0 = sha(tgz0);
  const work = tempDir("i1");
  const packDir = path.join(work, "pack"); fs.mkdirSync(packDir);
  // EXPECT: npm pack writes exactly doltlite-workspace-0.1.0.tgz into packDir; the repo's own .tgz and dist/ are untouched.
  sh(`npm pack --ignore-scripts --pack-destination "${packDir}"`, REPO, 120_000);
  const tgz = path.join(packDir, "doltlite-workspace-0.1.0.tgz");
  if (!fs.existsSync(tgz)) throw new Error("CHECK FAILED: pack did not produce the tarball in the pack folder: " + fs.readdirSync(packDir));
  if (sha(tgz0) !== tgzSha0) throw new Error("CHECK FAILED: the repository's own tgz changed");
  if (fs.statSync(path.join(REPO, "dist/index.js")).mtimeMs !== distIndexBefore) throw new Error("CHECK FAILED: dist was rebuilt");
  const listing = execSync("tar -tzf doltlite-workspace-0.1.0.tgz", { cwd: packDir, encoding: "utf8" }).split("\n").filter(Boolean);
  const top = [...new Set(listing.map((f) => f.split("/")[1]))].sort();
  note("tarball", { entries: listing.length, topLevel: top });
  if (listing.some((f) => /(^|\/)(src|test|docs|examples|node_modules)\//.test(f)) || !listing.includes("package/dist/index.js")) throw new Error("CHECK FAILED: tarball content unexpected");

  // EXPECT: a consumer project with exactly the two pinned dependencies installs with exit 0.
  const app = path.join(work, "app"); fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0", private: true, type: "module" }, null, 2));
  const install = sh(`npm install --save-exact "${tgz}" @dolthub/doltlite@0.51.15 typescript@7.0.2 @types/node@24.19.4`, app, 500_000);
  const warn = install.split("\n").filter((l) => /warn|peer|ERR|deprecat/i.test(l));
  note("npm-install-output-lines", { warnings: warn.slice(0, 10) });
  const pkg = JSON.parse(fs.readFileSync(path.join(app, "node_modules/doltlite-workspace/package.json"), "utf8"));
  const drv = JSON.parse(fs.readFileSync(path.join(app, "node_modules/@dolthub/doltlite/package.json"), "utf8"));
  if (pkg.version !== "0.1.0" || drv.version !== "0.51.15") throw new Error(`CHECK FAILED: installed ${pkg.version} / driver ${drv.version}`);
  // EXPECT: the installed dist is byte-identical to the repository's dist (the tarball carries exactly dist/).
  const inst = path.join(app, "node_modules/doltlite-workspace/dist");
  const repoFiles = fileSet(path.join(REPO, "dist")), instFiles = fileSet(inst);
  if (JSON.stringify(repoFiles) !== JSON.stringify(instFiles)) throw new Error("CHECK FAILED: file list of dist differs");
  for (const f of repoFiles) if (sha(path.join(REPO, "dist", f)) !== sha(path.join(inst, f))) throw new Error("CHECK FAILED: differs: " + f);
  note("dist-identical-files", repoFiles.length);

  // ESM consumer: one flow through the public API, read main with the bare driver.
  const dataDir = path.join(work, "data"); fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(app, "esm.mjs"), `
import path from "node:path";
import { createRequire } from "node:module";
import { Workspace, createDatabase, WORKSPACE_AGENT_GUIDE } from "doltlite-workspace";
const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");
const dir = process.argv[2];
const committer = { name: "Consumer", email: "consumer@example.invalid" };
const file = await createDatabase(path.join(dir, "shop.db"), { schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer });
const ws = new Workspace({ defaultSourceBranch: "main", committer });
await ws.attachInstance("shop", file);
await ws.executeInstance("shop", "INSERT INTO items(id, name) VALUES (?, ?)", [1, "hammer"]);
await ws.saveWork("add hammer");
const outcomes = await ws.mergeBack();
await ws.destroy();
const d = new DatabaseSync(file + "@main");
const rows = d.prepare("SELECT id, name FROM items ORDER BY id").all().map((r) => ({ ...r }));
const branches = d.prepare("SELECT name FROM dolt_branches ORDER BY name").all().map((r) => r.name);
d.close();
console.log(JSON.stringify({ file: path.basename(file), outcomes: outcomes.map((o) => o.status), rows, branches, guide: typeof WORKSPACE_AGENT_GUIDE }));
`);
  // EXPECT: {"file":"shop.db","outcomes":["succeeded"],"rows":[{"id":1,"name":"hammer"}],"branches":["main"],"guide":"string"}
  const esm = execFileSync(process.execPath, [path.join(app, "esm.mjs"), dataDir], { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
  note("esm-output", esm);
  const got = JSON.parse(esm);
  if (JSON.stringify(got) !== JSON.stringify({ file: "shop.db", outcomes: ["succeeded"], rows: [{ id: 1, name: "hammer" }], branches: ["main"], guide: "string" })) throw new Error("CHECK FAILED: ESM result " + esm);

  // CommonJS consumer: require() of the ESM package, and the mapper subpath.
  fs.writeFileSync(path.join(app, "cjs.cjs"), `
const lib = require("doltlite-workspace");
const mapper = require("doltlite-workspace/mapper");
const names = ["Workspace", "createDatabase", "LibraryError", "WorkspaceOperationError", "refusalOf", "readConflicts", "resolveConflicts", "setFaultHook", "DoltLiteInstance", "doltliteAdapter", "listSandboxes", "findSandbox", "deleteSandboxes"];
const missing = names.filter((n) => lib[n] === undefined);
const mappers = ["defineMapping", "field", "boolean01", "compose", "diff", "order", "toSql", "quoteIdentifier"].filter((n) => mapper[n] === undefined);
(async () => {
  const again = await import("doltlite-workspace");
  console.log(JSON.stringify({ missing, mappersMissing: mappers, sameAsImport: again.Workspace === lib.Workspace }));
})();
`);
  // EXPECT: {"missing":[],"mappersMissing":[],"sameAsImport":true}; no ExperimentalWarning on stderr for Node 24.
  const cjs = execFileSync(process.execPath, [path.join(app, "cjs.cjs")], { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).trim();
  note("cjs-output", cjs);
  if (cjs !== '{"missing":[],"mappersMissing":[],"sameAsImport":true}') throw new Error("CHECK FAILED: CJS result " + cjs);
  // Control: the same comparison with a wrong expected value must fail.
  try { same(got, { ...got, rows: [{ id: 1, name: "nail" }] }, "control"); } catch (e) { note("control", "ESM comparison with name 'nail' instead of 'hammer': " + String(e.message).split("\n")[0]); }

  // Strict TypeScript: the imports of MINI-GUIDE section 2 must type-check with the guide's compiler options.
  fs.writeFileSync(path.join(app, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, esModuleInterop: true, skipLibCheck: true, noEmit: true, types: ["node"] }, include: ["src/**/*.ts"] }, null, 2));
  fs.mkdirSync(path.join(app, "src"));
  fs.writeFileSync(path.join(app, "src/main.ts"), `
import fs from "node:fs/promises";
import {
  Workspace, createDatabase, listSandboxes, findSandbox, deleteSandboxes, DoltLiteInstance, doltliteAdapter,
  LibraryError, WorkspaceOperationError, readConflicts, resolveConflicts, refusalOf, setFaultHook,
  type MergeValidationView, type MergeValidator, type ResolutionPlan, type InstanceOutcome, type BatchStatement,
  type RowConflict, type ConflictDecision
} from "doltlite-workspace";
import { defineMapping, field, boolean01, compose, diff, order, toSql, quoteIdentifier, type Mapping, type Row, type RowTarget } from "doltlite-workspace/mapper";

const COMMITTER = { name: "My App", email: "app@example.invalid" };
const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-1a2b3c4d" });
const name: string = ws.sandboxBranchName;
const rows = (await ws.queryInstance("shop", "SELECT id FROM items")) as Row[];
const decision: ConflictDecision = { conflictId: "shop/items/{\\"id\\":1}", take: "sandbox" };
const batch: BatchStatement = { sql: "SELECT 1", params: [] };
const validate: MergeValidator = async (_view: MergeValidationView): Promise<string[]> => [];
const plan: ResolutionPlan = { tables: {} };
const outcomes: InstanceOutcome[] = await ws.mergeBack({ validate }).catch(() => []);
const target: RowTarget = { db: "shop", table: "items", key: { id: 1 }, row: { id: 1 } } as unknown as RowTarget;
const mapping: Mapping = defineMapping({ entities: {} });
export const used = [fs, createDatabase, listSandboxes, findSandbox, deleteSandboxes, DoltLiteInstance, doltliteAdapter, LibraryError, WorkspaceOperationError, readConflicts, resolveConflicts, refusalOf, setFaultHook, field, boolean01, compose, diff, order, toSql, quoteIdentifier, name, rows, decision, batch, plan, outcomes, target, mapping];
`);
  // EXPECT: tsc exits 0 for src/main.ts.
  const tsc = execSync(`node "${path.join(app, "node_modules/typescript/bin/tsc")}" -p tsconfig.json`, { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 200_000 }).trim();
  note("tsc-main", tsc || "no output (exit 0)");
  // Control: a value of the wrong type and an unknown option must be rejected by the types.
  fs.writeFileSync(path.join(app, "src/bad.ts"), `
import { Workspace } from "doltlite-workspace";
const n: number = new Workspace().sandboxBranchName;
const w = new Workspace({ noSuchOption: true });
export { n, w };
`);
  let badOut = "";
  try { execSync(`node "${path.join(app, "node_modules/typescript/bin/tsc")}" -p tsconfig.json`, { cwd: app, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 200_000 }); }
  catch (e) { badOut = String(e.stdout ?? "") + String(e.stderr ?? ""); }
  note("control-bad-ts-errors", badOut.split("\n").filter((l) => /error TS/.test(l)).map((l) => l.slice(0, 160)));
  fs.rmSync(path.join(app, "src/bad.ts"));
  if (!/error TS/.test(badOut)) throw new Error("CHECK FAILED: the control file type-checked (types too loose)");
}, { timeoutMs: 900_000 });


// I2: every code sample of README.md and MINI-GUIDE.md, run as ES modules. Bridges (marked BRIDGE) set up state the
// guide assumes but does not show (seed data, a colleague's conflicting change, the record of a session).
const MINI = "MINI-GUIDE", README = "README";
const B = (doc, n) => { const t = tsBlocks(doc)[n - 1]; if (t === undefined) throw new Error(`no ts block ${doc} ${n}`); return t; };
const S = (doc, n) => ({ id: `${doc}-${String(n).padStart(2, "0")}`, block: B(doc, n) });
const BR = (label, bridge) => ({ label, bridge });
const seedMini = BR("seed products, customers, orders on main", `__peer(dataDir + "/products.db", "main", __SEED_PRODUCTS); __peer(dataDir + "/customers.db", "main", __SEED_CUSTOMERS); __peer(dataDir + "/orders.db", "main", __SEED_ORDERS);`);
const mainFacts = `
__check(__read(dataDir + "/products.db", "main", "SELECT price_cents FROM products WHERE id = 1")[0].price_cents === 1100, "main: product 1 price is 1100 (saved and merged in section 4)");
__check(__read(dataDir + "/orders.db", "main", "SELECT customer_id, status FROM orders WHERE id = 6")[0]?.customer_id === "cust-0002", "main: order 6 merged");
__check(JSON.stringify(__read(dataDir + "/orders.db", "main", "SELECT order_id, line_no, product_id, qty, unit_price_cents FROM order_lines WHERE order_id = 6")) === '[{"order_id":6,"line_no":1,"product_id":7,"qty":1,"unit_price_cents":1599}]', "main: the line of order 6");`;
const conflictSetup = `
await ws.attachInstance("customers", dataDir + "/customers.db");
await ws.executeInstance("products", "UPDATE products SET price_cents = ? WHERE id = ?", [1500, 3]);
await ws.executeInstance("customers", "DELETE FROM customers WHERE id = ?", ["cust-0006"]);
await ws.saveWork("my edits before the colleague's");
__peer(dataDir + "/products.db", "main", "UPDATE products SET name = 'Hand Saw', price_cents = 1600 WHERE id = 3");
__peer(dataDir + "/customers.db", "main", "UPDATE customers SET name = 'Renamed' WHERE id = 'cust-0006'");`;
const CONFLICT_IDS = `__check(JSON.stringify(conflicts.map((c) => [c.conflictId, c.kind]).sort()) === JSON.stringify([['customers/customers/{"id":"cust-0006"}', "sandbox-deleted-source-modified"], ['products/products/{"id":3}', "both-modified"]]), "readConflicts: two conflicts with the expected kinds");`;

function chainMini(variant) {
  const steps = [S(MINI, 1), S(MINI, 2), seedMini];
  for (const n of [3, 4, 5, 6, 7, 8, 9]) steps.push(S(MINI, n));
  steps.push(BR("save the edits of sections 4 and 5 (sample 10 has no saveWork of its own)", `await ws.saveWork("bridge: save sections 4-5");`), S(MINI, 10));
  steps.push(BR("fault hook result", `__check(e instanceof WorkspaceOperationError && e.partial === true, "guide sample 10: the injected failure gives WorkspaceOperationError with partial true (got " + (e?.constructor?.name) + ", partial=" + e?.partial + ")");`));
  steps.push(S(MINI, 11), BR("validate", `const validate = buildValidator(["products", "orders"]);`), S(MINI, 12), BR("colleague conflicts", conflictSetup), S(MINI, 13), BR("conflict check", CONFLICT_IDS));
  if (variant === "A") { steps.push(BR("whole-row decisions", `const decisions = [{ conflictId: 'products/products/{"id":3}', take: "sandbox" }, { conflictId: 'customers/customers/{"id":"cust-0006"}', take: "sandbox" }];`), S(MINI, 16), BR("path A result", `__check(JSON.stringify(__read(dataDir + "/products.db", "main", "SELECT name, price_cents FROM products WHERE id = 3")) === '[{"name":"Drill","price_cents":1500}]', "path A: whole-row 'sandbox' reverts the colleague's name (documented pitfall)"); __check(__read(dataDir + "/customers.db", "main", "SELECT id FROM customers WHERE id = 'cust-0006'").length === 0, "path A: my delete kept");`)); }
  else { steps.push(S(MINI, 17), BR("path B result", `__check(JSON.stringify(__read(dataDir + "/products.db", "main", "SELECT name, price_cents FROM products WHERE id = 3")) === '[{"name":"Hand Saw","price_cents":1500}]', "path B: my price, their name (per column)"); __check(__read(dataDir + "/customers.db", "main", "SELECT id FROM customers WHERE id = 'cust-0006'").length === 0, "path B: my delete kept");`)); }
  steps.push(BR("main facts", mainFacts));
  return steps;
}
function chainRestart() {
  const setup = `const record = { sandboxBranchName: "ws-5e6f7a8b", databases: ["products", "orders"], pendingPartial: false };
const fileOf = (id) => dataDir + "/" + id + ".db";
{ const w1 = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: record.sandboxBranchName }); await w1.attachInstance("products", fileOf("products")); await w1.attachInstance("orders", fileOf("orders")); await w1.executeInstance("products", "UPDATE products SET price_cents = ? WHERE id = ?", [1300, 2]); await w1.saveWork("before restart"); await w1.executeInstance("orders", "UPDATE orders SET status = 'closed' WHERE id = 2"); await w1.close(); }
{ const w2 = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-9c0d1e2f" }); await w2.attachInstance("products", fileOf("products")); await w2.executeInstance("products", "UPDATE products SET price_cents = ? WHERE id = ?", [9999, 4]); await w2.close(); }`;
  return [S(MINI, 1), S(MINI, 2), seedMini, BR("session record and a leftover with work", setup), S(MINI, 24),
    BR("resumed", `__check(ws.sandboxBranchName === "ws-5e6f7a8b", "resumed under the recorded name"); __check(JSON.stringify(await ws.queryInstance("products", "SELECT price_cents FROM products WHERE id = 2")) === '[{"price_cents":1300}]', "saved edit is in the sandbox after resume"); __check(JSON.stringify(await ws.queryInstance("orders", "SELECT status FROM orders WHERE id = 2")) === '[{"status":"closed"}]', "unsaved edit is in the sandbox after resume");`),
    BR("file for section 15", `const file = dataDir + "/products.db";`), S(MINI, 25),
    BR("leftover check", `__check(report.length === 1 && report[0].name === "ws-9c0d1e2f" && report[0].status === "skipped", "leftover with work is skipped, not deleted"); __check(__read(file, "main", "SELECT name FROM dolt_branches WHERE name = 'ws-9c0d1e2f'").length === 1, "the skipped leftover sandbox still exists");`)];
}
function chainDocs() {
  return [S(MINI, 1), S(MINI, 2), BR("data folder with two files", `const __dir = __FIX + "/data"; await (await import("node:fs")).promises.mkdir(__dir, { recursive: true }); await createDatabase(__dir + "/products.db", { schema: __SCHEMAS.products, committer: COMMITTER });  __peer(__dir + "/products.db", "main", __SEED_PRODUCTS);`),
    S(MINI, 26), S(MINI, 27), S(MINI, 28),
    BR("standalone checks", `const __tables = await withMain(file, async (db) => db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")); __check(JSON.stringify(__tables).includes('"products"'), "withMain reads main: " + JSON.stringify(__tables));
const __h = await peerCommits(file, [{ sql: "CREATE TABLE peer_t(x INTEGER)" }], "peer commit"); __check(typeof __h === "string" && __h.length > 0 && __read(file, "main", "SELECT commit_hash FROM dolt_log LIMIT 1")[0].commit_hash === __h, "peerCommits returns the new head of main");`)];
}
function readmeSteps(n) {
  const seeds = `{ const __L = await import("doltlite-workspace"); const __c = { name: "Seed", email: "seed@example.invalid" }; await __L.createDatabase(__FIX + "/data/catalog.db", { schema: __SCHEMAS.products, committer: __c }); await __L.createDatabase(__FIX + "/data/billing.db", { schema: __SCHEMAS.invoices, committer: __c }); __peer(__FIX + "/data/catalog.db", "main", __SEED_PRODUCTS); }`;
  if (n === 1) return [BR("catalog and billing files", seeds), S(README, 1)];
  if (n === 3) return [BR("catalog and a colleague", `const { Workspace } = await import("doltlite-workspace");
{ const __L = await import("doltlite-workspace"); await __L.createDatabase(__FIX + "/data/catalog.db", { schema: __SCHEMAS.products, committer: { name: "Seed", email: "seed@example.invalid" } }); __peer(__FIX + "/data/catalog.db", "main", __SEED_PRODUCTS); }
const ws = new Workspace({ defaultSourceBranch: "main", committer: { name: "Order Importer", email: "importer@example.invalid" } });
await ws.attachInstance("catalog", __FIX + "/data/catalog.db");
await ws.executeInstance("catalog", "UPDATE products SET price_cents = ? WHERE id = ?", [9999, 7]);
await ws.executeInstance("catalog", "UPDATE products SET price_cents = ? WHERE id = ?", [1234, 8]);
await ws.saveWork("my prices");
__peer(__FIX + "/data/catalog.db", "main", "UPDATE products SET price_cents = 888 WHERE id = 7; UPDATE products SET price_cents = 777 WHERE id = 8;");`), S(README, 3),
      BR("README 3 result", `__check(JSON.stringify(__read(__FIX + "/data/catalog.db", "main", "SELECT id, price_cents FROM products WHERE id IN (7, 8) ORDER BY id")) === '[{"id":7,"price_cents":9999},{"id":8,"price_cents":777}]', "row 7 takes sandbox, row 8 (not named) takes source");`)];
  if (n === 2) return [S(README, 2)];
  throw new Error("n");
}
function runChain(name, fixture, steps, prelude) {
  const src = assemble(prelude, steps);
  return runMod(fixture, name, src);
}
export const I2_CHAINS = { chainMini, chainRestart, chainDocs, readmeSteps, runChain, NM };

const DATA_PRELUDE = (fixture) => preludeFor(fixture) + `\nconst dataDir = __FIX + "/mini-data";\nconst SCHEMAS = __SCHEMAS;\n`;
const tail = (s) => s.split("\n").slice(-25).join("\n");
scenario("I2", "Every runnable code sample of README.md and MINI-GUIDE.md", async (note) => {
  const { chainMini, chainRestart, chainDocs, readmeSteps, runChain, NM: link } = I2_CHAINS;
  const results = {};
  const runIn = (label, fixtureName, steps, mkdirData = false) => {
    const fixture = tempDir(fixtureName);
    if (mkdirData) fs.mkdirSync(path.join(fixture, "data"));
    link(fixture);
    const r = runChain(label, fixture, steps, DATA_PRELUDE(fixture));
    results[label] = { exit: r.status, signal: r.signal, samples: (r.out.match(/SAMPLE \S+ reached/g) ?? []).length, bridgeChecks: (r.out.match(/BRIDGE CHECK ok/g) ?? []).length, fixture };
    note(label, results[label]);
    if (r.status !== 0) throw new Error(`${label} exit ${r.status} ${r.signal}\n${tail(r.out)}`);
    return { fixture, out: r.out };
  };
  // 1. Sections 3 to 13 of the mini guide: path B (resolveConflicts), then path A (whole-row plan) in a second run.
  runIn("mini-A", "i2-mini-a", chainMini("A"));
  runIn("mini-B", "i2-mini-b", chainMini("B"));
  // 2. Sections 14 and 15 (restart, leftovers).
  runIn("mini-restart", "i2-mini-c", chainRestart());
  // 3. Sections 16 and 17 (standalone reads, peer commit) with files in ./data.
  runIn("mini-docs", "i2-mini-d", chainDocs(), true);
  // 4. README quick start: expected catalog product 7 price 1599 -> 1699, one draft invoice of 4200 for cust-0001 on main.
  const q = runIn("readme-1", "i2-readme-1", readmeSteps(1), true);
  const cat = raw(path.join(q.fixture, "data/catalog.db"), "SELECT id, price_cents FROM products WHERE id = 7");
  const inv = raw(path.join(q.fixture, "data/billing.db"), "SELECT customer_id, total_cents, status FROM invoices");
  same(cat, [{ id: 7, price_cents: 1699 }], "README 1: product 7 on main after the quick start");
  same(inv, [{ customer_id: "cust-0001", total_cents: 4200, status: "draft" }], "README 1: invoice on main after the quick start");
  // 5. README createDatabase sample: first run creates ./data/notes.db; second run is refused with FILE_EXISTS.
  const r2 = runIn("readme-2", "i2-readme-2", readmeSteps(2), true);
  same(raw(path.join(r2.fixture, "data/notes.db"), "SELECT name FROM sqlite_master WHERE type = 'table'").map((x) => x.name), ["notes"], "README 2: table notes");
  const again = runMod(r2.fixture, "readme-2-again", tsBlocks(README)[1]);
  if (again.status === 0 || !/FILE_EXISTS/.test(again.out)) throw new Error("README 2 second run was not refused with FILE_EXISTS: exit " + again.status + "\n" + tail(again.out));
  note("readme-2-second-run", { exit: again.status, refusedWithFileExists: true });
  // 6. README conflict resolution sample (path of a resolution plan): row 7 takes mine, row 8 (not named) takes theirs.
  const f = runIn("readme-3", "i2-readme-3", readmeSteps(3), true);
  // Controls: the same comparisons with one wrong expected value each must fail.
  try { same(cat, [{ id: 7, price_cents: 1600 }], "control"); } catch (x) { note("control", "README 1 with price 1600 instead of 1699: " + String(x.message).split("\n")[0]); }
  try { same(inv, [{ customer_id: "cust-0001", total_cents: 4200, status: "open" }], "control"); } catch (x) { note("control-2", "README 1 invoice status open instead of draft: " + String(x.message).split("\n")[0]); }
  note("done", "all chains ran; see the per-chain notes");
}, { timeoutMs: 1_200_000 });
// I2, part 2: the mapper samples 18 to 23 (the domain classes the guide assumes are declared as bridges, in plain JavaScript).
const CLASSES = `
class Category { constructor(id, name) { Object.assign(this, { id, name }); } }
class Product { constructor(id, sku, name, categoryId, priceCents, stock, active) { Object.assign(this, { id, sku, name, categoryId, priceCents, stock, active }); } }
class Customer { constructor(id, name) { Object.assign(this, { id, name }); } }
class Order { constructor(id, customerId, customer, status, placedOn) { Object.assign(this, { id, customerId, customer, status, placedOn, lines: [] }); } }
class OrderLine { constructor(lineNo, productId, product, qty, unitPriceCents) { Object.assign(this, { lineNo, productId, product, qty, unitPriceCents }); } }`;
function chainMapper(variant) {
  const s18 = S(MINI, 18);
  if (variant === "fixed") s18.block = s18.block.replace('{ products: (await ws.queryInstance', '{ categories: (await ws.queryInstance("products", "SELECT id, name FROM categories")) as Row[], products: (await ws.queryInstance');
  if (variant === "fixed" && !s18.block.includes('"SELECT id, name FROM categories"')) throw new Error("variant not applied");
  return [S(MINI, 1), S(MINI, 2), seedMini, S(MINI, 3), BR("domain classes (the guide leaves them to the application)", CLASSES), BR("known keys (none hidden)", "const known = [];"), BR("runBatches of sample 07 (sample 07 itself is not run here: its rows would clash with sample 18)", (() => { const t = B(MINI, 7); const i = t.indexOf("interface DbStatement"); const j = t.indexOf("\n}", t.indexOf("async function runBatches")) + 2; return t.slice(i, j); })()),
    S(MINI, 19), s18,
    BR("mapper cycle check", `__check(JSON.stringify(__read(dataDir + "/products.db", "main", "SELECT price_cents FROM products WHERE id = 3")) === '[{"price_cents":4000}]', "main unchanged before any merge (the cycle saves only)"); __check(JSON.stringify(await ws.queryInstance("products", "SELECT price_cents FROM products WHERE id = 3")) === '[{"price_cents":999}]', "sandbox: product 3 priced 999"); __check((await ws.queryInstance("products", "SELECT sku FROM products WHERE sku = 'SKU-0011'")).length === 1, "sandbox: the new product is there");`),
    S(MINI, 21), S(MINI, 23)];
}


const link = I2_CHAINS.NM;
scenario("I2b", "Mapper samples 18 to 23 of MINI-GUIDE", async (note) => {
  const out = {};
  for (const variant of ["as-written", "fixed"]) {
    const fixture = tempDir("i2-mapper-" + variant);
    link(fixture);
    const steps = chainMapper(variant === "fixed" ? "fixed" : "as-written");
    const r = runChain("mapper-" + variant, fixture, steps, DATA_PRELUDE(fixture));
    out[variant] = { exit: r.status, samples: (r.out.match(/SAMPLE \S+ reached/g) ?? []).map((x) => x.split(" ")[1]), checks: (r.out.match(/BRIDGE CHECK ok/g) ?? []).length, error: r.status === 0 ? null : tail(r.out).slice(-700) };
  }
  note("results", out);
  if (out["fixed"].exit !== 0) throw new Error("fixed variant: " + out["fixed"].error);
  if (out["as-written"].exit === 0) return;
  throw new Error("sample 18 as written fails: " + out["as-written"].error);
}, { timeoutMs: 600_000 });

// I3: an HTTP server (one workspace per request), 30 parallel clients, 2,000 requests, about 10% aborted by the client.
import { spawn } from "node:child_process";
import { checkFile, rng, retry as _retry } from "./lib.mjs";
scenario("I3", "An HTTP server with one workspace per request, 30 clients, 2,000 requests, some aborted", async (note) => {
  // EXPECT: 201 for every request that is not aborted; no 500; every row on main is one that was requested, once, with its own name;
  // every 201 row is on main; no sandbox or tag left (checkFile) once the server is idle; every /health probe answers 200 in under 5 s.
  const dir = tempDir("i3");
  const file = L.createDatabase ? await L.createDatabase(path.join(dir, "items.db"), { schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: { name: "Setup", email: "setup@example.invalid" } }) : null;
  const child = spawn(process.execPath, [path.join(here, "i-http-server.mjs"), file], { stdio: ["ignore", "pipe", "pipe"] });
  let serverErr = "";
  child.stderr.on("data", (d) => { serverErr += d; });
  const port = await new Promise((resolve, reject) => {
    let buf = "";
    child.stdout.on("data", (d) => { buf += d; const m = /PORT (\d+)/.exec(buf); if (m) resolve(Number(m[1])); });
    child.on("exit", (c) => reject(new Error("server exited " + c + " " + serverErr.slice(0, 500))));
    setTimeout(() => reject(new Error("server did not start")), 20_000);
  });
  const base = `http://127.0.0.1:${port}`;
  const r = rng(3);
  const N = 2000, CLIENTS = 30;
  const status = new Map();
  const health = { n: 0, bad: 0, max: 0 };
  let stopHealth = false;
  const probe = (async () => {
    while (!stopHealth) {
      const t0 = performance.now();
      try { const res = await fetch(base + "/health"); await res.arrayBuffer(); if (res.status !== 200) health.bad++; }
      catch { health.bad++; }
      health.n++; health.max = Math.max(health.max, performance.now() - t0);
      await sleep(50);
    }
  })();
  const client = async (w) => {
    for (let key = w + 1; key <= N; key += CLIENTS) {
      const ctl = new AbortController();
      const aborted = r.chance(0.1);
      const timer = aborted ? setTimeout(() => ctl.abort(), r.int(30)) : null;
      try {
        const res = await fetch(`${base}/item/${key}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `item-${key}` }), signal: ctl.signal });
        status.set(key, res.status); await res.arrayBuffer();
      } catch (e) {
        status.set(key, e?.name === "AbortError" ? "aborted" : "client-error:" + (e?.cause?.code ?? e?.name));
      } finally { if (timer) clearTimeout(timer); }
    }
  };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CLIENTS }, (_, w) => client(w)));
  const loadSeconds = Math.round((performance.now() - t0) / 100) / 10;
  // wait for the server to finish requests whose client went away
  let stats;
  for (let i = 0; i < 600; i++) { stats = await (await fetch(base + "/stats")).json(); if (stats.inflight === 0) break; await sleep(100); }
  stopHealth = true; await probe;
  child.kill("SIGTERM");
  const counts = {};
  for (const v of status.values()) counts[v] = (counts[v] ?? 0) + 1;
  note("load", { requests: status.size, loadSeconds, counts, serverInflightAfter: stats.inflight, served: stats.served, health });
  if (status.size !== N) throw new Error(`only ${status.size} of ${N} requests have a result`);
  const bad500 = [...status].filter(([, v]) => typeof v === "number" && v !== 201);
  if (bad500.length) throw new Error("unexpected statuses: " + JSON.stringify(bad500.slice(0, 10)));
  // what is on main: each row once, only requested keys, each 201 present
  const rows = raw(file, "SELECT id, name FROM items ORDER BY id");
  const seen = new Set(); for (const row of rows) { if (seen.has(row.id)) throw new Error("duplicate row " + row.id); seen.add(row.id); }
  const stray = rows.filter((x) => !(x.id >= 1 && x.id <= N) || x.name !== `item-${x.id}`);
  if (stray.length) throw new Error("rows nobody wrote correctly: " + JSON.stringify(stray.slice(0, 5)));
  const lost = [...status].filter(([k, v]) => v === 201 && !seen.has(k)).map(([k]) => k);
  if (lost.length) throw new Error(`201 but missing on main: ${lost.length}, e.g. ${lost.slice(0, 5)}`);
  const landedAborted = [...status].filter(([k, v]) => v === "aborted" && seen.has(k)).length;
  note("main", { rows: rows.length, abortedButLanded: landedAborted, abortedNotLanded: [...status].filter(([k, v]) => v === "aborted" && !seen.has(k)).length });
  try { same(rows.length, N + 1, "control"); } catch (x) { note("control", "expected one more row than the server wrote: " + String(x.message).split("\n")[0]); }
  const left = checkFile(file, { ended: true, prefix: "ws-" });
  if (left.length) throw new Error("rule I1/I2 violated: " + left.join("; "));
  if (health.bad > 0 || health.max >= 5000) throw new Error(`health: ${health.bad} bad, max ${Math.round(health.max)} ms`);
}, { timeoutMs: 900_000 });

// I4: worker threads. Four writer threads merge 25 rounds of 200 rows each into one file; a fifth thread imports 10,000 rows
// in one batch; the main thread serves small reads of another file meanwhile.
import { Worker } from "node:worker_threads";
import { monitorEventLoopDelay } from "node:perf_hooks";
scenario("I4", "Worker threads: four writers and one heavy import on one file, the main thread keeps serving", async (note) => {
  // EXPECT: every worker finishes with no error; main holds exactly 4*25*200 + 10,000 = 30,000 rows, each id once, per-worker counts exact;
  // no sandbox left; the main thread's event loop delay stays under 1,000 ms and every small read answers.
  const dir = tempDir("i4");
  const file = await L.createDatabase(path.join(dir, "log.db"), { schema: "CREATE TABLE log(id INTEGER PRIMARY KEY, worker INTEGER NOT NULL, seq INTEGER NOT NULL);", committer: { name: "Setup", email: "setup@example.invalid" } });
  const other = await L.createDatabase(path.join(dir, "other.db"), { schema: "CREATE TABLE t(x INTEGER);", committer: { name: "Setup", email: "setup@example.invalid" } });
  const hist = monitorEventLoopDelay({ resolution: 10 }); hist.enable();
  const reads = { n: 0, bad: 0, max: 0 };
  let stopReads = false;
  const reader = (async () => { while (!stopReads) { const t = performance.now(); try { raw(other, "SELECT count(*) AS n FROM t"); } catch { reads.bad++; } reads.n++; reads.max = Math.max(reads.max, performance.now() - t); await sleep(20); } })();
  const specs = [0, 1, 2, 3].map((id) => ({ id, rounds: 25, perRound: 200 })).concat([{ id: 4, rounds: 1, perRound: 10_000 }]);
  const results = await Promise.all(specs.map((s) => new Promise((resolve, reject) => {
    const w = new Worker(path.join(here, "i-worker.mjs"), { workerData: { file, ...s } });
    w.on("message", (m) => resolve(m));
    w.on("error", reject);
    w.on("exit", (c) => { if (c !== 0) reject(new Error("worker exit " + c)); });
  })));
  stopReads = true; await reader; hist.disable();
  const errs = results.filter((x) => x.error);
  note("workers", results.map((x) => ({ id: x.id, merges: x.merges, retries: x.retries, error: x.error?.code })));
  note("main-thread", { eventLoopMaxMs: Math.round(hist.max / 1e6), eventLoopP99Ms: Math.round(hist.percentile(99) / 1e6), reads });
  if (errs.length) throw new Error("worker errors: " + JSON.stringify(errs));
  const counts = raw(file, "SELECT worker, count(*) AS n FROM log GROUP BY worker ORDER BY worker");
  same(counts, [0, 1, 2, 3, 4].map((w) => ({ worker: w, n: w === 4 ? 10_000 : 5_000 })), "rows per worker on main");
  const total = raw(file, "SELECT count(*) AS n, count(DISTINCT id) AS d FROM log")[0];
  same(total, { n: 30_000, d: 30_000 }, "total rows and distinct ids on main");
  try { same(total, { n: 30_001, d: 30_000 }, "control"); } catch (x) { note("control", "expected 30,001 rows: " + String(x.message).split("\n")[0]); }
  const left = checkFile(file, { ended: true, prefix: "ws-" });
  if (left.length) throw new Error("rules violated: " + left.join("; "));
  if (hist.max / 1e6 >= 1000) throw new Error(`main thread blocked ${Math.round(hist.max / 1e6)} ms`);
  if (reads.bad || reads.max >= 1000) throw new Error(`small reads: bad ${reads.bad}, max ${Math.round(reads.max)} ms`);
}, { timeoutMs: 900_000 });

// I5: files and sandboxes made by the old build (commit 0dc69be), continued by the current build, and the other way round.

const step = (lib, name, dir) => { const r = spawnSync(process.execPath, [path.join(here, "i5-step.mjs"), lib, name, dir], { encoding: "utf8", timeout: 240_000 }); if (r.status !== 0) throw new Error(`step ${lib} ${name} exit ${r.status}: ${(r.stderr || "").slice(-800)}`); const line = r.stdout.trim().split("\n").pop(); return JSON.parse(line); };
scenario("I5", "A file from an older version (commit 0dc69be), continued by the current build and the other way round", async (note) => {
  // EXPECT (GUIDE 7.10): the old build creates and leaves sandboxes; the current build can resume them with their saved and unsaved work;
  // an old sandbox blocks deleting branches until the current build attaches it once (resume), then deleting works;
  // the partial merge of sandbox B finishes once; the old build can finish a sandbox made by the current build, and removes its own tag
  // (so no tag left: rule I2); main ends with every change exactly once.
  const dir = tempDir("i5");
  const s1 = step("old", "old-seed", dir);
  note("old-seed partial error", s1.partialError);
  if (s1.partialError?.partial !== true) throw new Error("CHECK FAILED: old build's injected failure gave no partial merge: " + JSON.stringify(s1.partialError));
  const s2 = step("new", "branch-check-before", dir);
  note("delete a branch while an old sandbox exists", s2.deleteWithOldSandbox);
  same(s2.deleteWithOldSandbox?.code ?? null, "BRANCH_IN_USE", "GUIDE 7.10: old sandbox blocks deleting the branch");
  const s3 = step("new", "new-resume-1", dir);
  note("resume ws-old00001 with the current build", { resumedPrice: s3.resumedPrice, resumedOrders: s3.resumedOrders, tagsAfterResume: s3.tagsAfterResume, deleteAfterResume: s3.deleteAfterResume, merge: s3.merge, error: s3.error });
  if (!s3.ok) throw new Error("resume by the current build failed: " + JSON.stringify(s3.error));
  same(s3.resumedPrice, [{ price_cents: 111 }], "saved edit of the old sandbox after resume");
  try { same(s3.resumedPrice, [{ price_cents: 112 }], "control"); } catch (x) { note("control", "expected 112: " + String(x.message).split("\n")[0]); }
  same(s3.resumedOrders, [{ id: 1 }, { id: 2 }], "saved and unsaved orders of the old sandbox after resume");
  same(s3.deleteAfterResume?.code ?? null, "BRANCH_IN_USE", "sandbox B (not yet resumed) still blocks the delete");
  if (!String(s3.deleteAfterResume?.message).includes("ws-old00002") || String(s3.deleteAfterResume?.message).includes("ws-old00001")) throw new Error("CHECK FAILED: the refusal does not name only ws-old00002: " + s3.deleteAfterResume?.message);
  const s4 = step("new", "new-finish-2", dir);
  note("finish sandbox B (partial) with the current build", { before: s4.before, mergeFinish: s4.mergeFinish, error: s4.error });
  if (!s4.ok) throw new Error("finishing B failed: " + JSON.stringify(s4.error));
  const s4b = step("new", "delete-tmp1", dir);
  note("delete tmp1 after both old sandboxes are resumed", s4b.delete);
  same(s4b.delete, "deleted", "after every old sandbox is attached once, the branch can be deleted");
  step("new", "new-create-3", dir);
  const s6 = step("old", "old-resume-3", dir);
  note("the old build finishes a sandbox made by the current build", { mergeOld: s6.mergeOld, error: s6.error });
  if (!s6.ok) throw new Error("old build could not finish the current build's sandbox: " + JSON.stringify(s6.error));
  const s7 = step("new", "tags", dir);
  note("source tags left at the end", s7.tags);
  const s8 = step("old", "read-main", dir);
  note("main read by the old build", s8);
  same(s8.products, [{ id: 1, name: "hammer", price_cents: 111 }, { id: 2, name: "saw", price_cents: 1200 }, { id: 3, name: "drill", price_cents: 4000 }, { id: 9, name: "level", price_cents: 1599 }, { id: 10, name: "spirit level", price_cents: 1199 }], "products on main: every change once");
  same(s8.orders, [{ id: 1, status: "open" }, { id: 2, status: "open" }, { id: 9, status: "open" }], "orders on main: every change once");
  const left = checkFile(path.join(dir, "products.db"), { ended: true, prefix: "ws-" }).concat(checkFile(path.join(dir, "orders.db"), { ended: true, prefix: "ws-" }));
  note("rules I1 and I2 on both files", left.length ? left : "clean");
  if (s7.tags.length) throw new Error("tag left by the old build's destroy: " + JSON.stringify(s7.tags));
}, { timeoutMs: 600_000 });

// I6: another driver version next to the library, in temporary folders only.
scenario("I6", "Another driver version installed next to the library", async (note) => {
  // EXPECT: npm refuses (ERESOLVE) a driver other than the exact peer 0.51.15 without legacy options; with --legacy-peer-deps the
  // install goes through and the first use then refuses with UNSUPPORTED_DRIVER and a message naming 0.51.15, or the guard works and
  // the flow gives the same result as with 0.51.15. Nothing silently wrong.
  const work = tempDir("i6");
  const packDir = path.join(work, "pack"); fs.mkdirSync(packDir);
  sh(`npm pack --ignore-scripts --pack-destination "${packDir}"`, REPO, 120_000);
  const tgz = path.join(packDir, "doltlite-workspace-0.1.0.tgz");
  const consumer = `
import path from "node:path";
import { createRequire } from "node:module";
import { Workspace, createDatabase } from "doltlite-workspace";
const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");
const dir = process.argv[2];
const committer = { name: "Consumer", email: "consumer@example.invalid" };
const out = {};
try {
  const file = await createDatabase(path.join(dir, "shop.db"), { schema: "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer });
  const ws = new Workspace({ defaultSourceBranch: "main", committer });
  await ws.attachInstance("shop", file);
  await ws.executeInstance("shop", "INSERT INTO items(id, name) VALUES (1, 'hammer')");
  await ws.saveWork("add");
  out.outcomes = (await ws.mergeBack()).map((o) => o.status);
  await ws.destroy();
  const d = new DatabaseSync(file + "@main"); out.rows = d.prepare("SELECT id, name FROM items").all().map((r) => ({ ...r })); d.close();
} catch (e) { out.error = { name: e?.constructor?.name, code: e?.code ?? null, message: String(e?.message ?? e).slice(0, 300) }; }
console.log(JSON.stringify(out));`;
  const mk = (name, driver, legacy) => {
    const app = path.join(work, name); fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: name, version: "1.0.0", private: true, type: "module" }));
    fs.writeFileSync(path.join(app, "check.mjs"), consumer);
    return app;
  };
  // A: npm with the default rules
  const a = mk("a-default", "0.51.17", false);
  let aOut, aExit = 0;
  try { sh(`npm install "${tgz}" @dolthub/doltlite@0.51.17`, a, 280_000); } catch (e) { aExit = e.status; aOut = String(e.stderr || e.stdout || "").split("\n").filter((l) => /ERESOLVE|peer|Could not|conflict|error/i.test(l)).slice(0, 6).join("\n"); }
  note("A: npm install with doltlite 0.51.17 (default)", { exit: aExit, lines: aOut });
  if (aExit === 0) throw new Error("CHECK FAILED: npm accepted doltlite 0.51.17 for a library that peers exactly 0.51.15");
  try { same(aExit, 0, "control"); } catch (x) { note("control", "expected npm exit 0 instead of " + aExit + ": " + String(x.message).split("\n")[0]); }
  // B and C: with legacy peer resolution, versions 0.51.17 and 0.51.14
  const results = {};
  for (const [name, v] of [["b-0.51.17", "0.51.17"], ["c-0.51.14", "0.51.14"], ["d-0.50.18", "0.50.18"]]) {
    const app = mk(name, v, true);
    try { sh(`npm install --legacy-peer-deps "${tgz}" @dolthub/doltlite@${v}`, app, 280_000); } catch (e) { note(name + " install failed", String(e.stderr || "").slice(-300)); continue; }
    const data = path.join(work, name + "-data"); fs.mkdirSync(data);
    const r = spawnSync(process.execPath, [path.join(app, "check.mjs"), data], { cwd: app, encoding: "utf8", timeout: 120_000 });
    results[name] = { exit: r.status, out: (r.stdout || "").trim().slice(0, 600), warnings: (r.stderr || "").split("\n").filter(Boolean).slice(0, 3) };
  }
  note("B and C: legacy install, first use", results);
  for (const [name, r] of Object.entries(results)) {
    const o = (() => { try { return JSON.parse(r.out); } catch { return null; } })();
    if (!o) throw new Error(name + ": no result: " + r.out + " " + r.warnings.join(" | "));
    if (o.error && o.error.code !== "UNSUPPORTED_DRIVER") throw new Error(name + ": refused with an unexpected error " + JSON.stringify(o.error));
    if (o.error && !/0\.51\.15/.test(o.error.message)) throw new Error(name + ": refusal does not name the version to install: " + o.error.message);
    if (!o.error) same(o.rows, [{ id: 1, name: "hammer" }], name + ": rows on main when the guard works");
  }
}, { timeoutMs: 1_200_000 });
main("i");
