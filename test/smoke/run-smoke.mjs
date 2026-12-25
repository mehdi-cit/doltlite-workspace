// Smoke test of the BUILT package (spec D22, test 17): pack it, install the tarball into a CommonJS and an ESM consumer project,
// and run a tiny script in each that attaches a fixture database and calls status(). Runs on every runtime found on this machine:
// the current Node, and Bun if installed. A consumer is a plain project outside this repository (no shell is used for scripts).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const driverDir = path.dirname(require.resolve("@dolthub/doltlite/package.json", { paths: [root] }));
const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dlw-smoke-")));
const results = [];

// npm is a .cmd file on Windows. Prefer running npm's own JS entry with this node; fall back to the shell for fixed arguments only.
function npm(args, cwd) {
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const r = fs.existsSync(cli)
    ? spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" })
    : spawnSync("npm", args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`npm ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function run(runtime, exe, args, cwd) {
  const r = spawnSync(exe, args, { cwd, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function which(exe) {
  const r = spawnSync(exe, ["--version"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

try {
  npm(["run", "build"], root);
  // `npm pack --json` lists the files itself (no tar: GNU tar reads "C:" in a Windows path as a remote host)
  const packed = JSON.parse(npm(["pack", "--json", "--pack-destination", work], root));
  const tarball = path.join(work, packed[0].filename);
  const entries = packed[0].files.map((f) => f.path);
  for (const needed of ["dist/index.js", "dist/index.d.ts", "README.md", "GUIDE.md", "MINI-GUIDE.md", "package.json"]) {
    if (!entries.includes(needed)) throw new Error(`the tarball lacks ${needed}`);
  }
  if (entries.some((f) => /^(src|test|docs|design)\//.test(f))) throw new Error("the tarball contains source, tests, docs or design files");

  // A fixture DoltLite database, made with the driver (the consumer's own dependency).
  const fixtureDb = path.join(work, "fixture.db");
  const { DatabaseSync } = require(path.join(driverDir, "index.js"));
  const db = new DatabaseSync(fixtureDb);
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1,'a')");
  db.prepare("SELECT dolt_commit('-Am', 'seed')").get();
  db.close();

  // doltlite-workspace/isolated: a job in the installed package's child process, ended once in the middle (Node only)
  const isolated = `
if (process.versions.bun === undefined) {
  const { JobProcess } = await import("doltlite-workspace/isolated");
  const jobs = new JobProcess(require("node:url").pathToFileURL(require("node:path").resolve("jobs.mjs")));
  const answer = await jobs.run("work", process.argv[2], { retries: 1 });
  await jobs.close();
  if (answer.attempt !== 2 || answer.branch !== "main") throw new Error("isolated check failed " + JSON.stringify(answer));
}`;
  const jobModule = `
import { Workspace } from "doltlite-workspace";
export async function work(file, { attempt }) {
  if (attempt === 1) process.kill(process.pid, "SIGKILL");
  const ws = new Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("a", file);
  const [status] = await ws.status();
  await ws.destroy();
  return { attempt, branch: status.sourceBranch };
}`;

  const scripts = {
    commonjs: {
      file: "check.cjs",
      body: `
const path = require("node:path");
const { Workspace, WORKSPACE_AGENT_GUIDE, toJsonValue } = require("doltlite-workspace");
const { enableHints } = require("doltlite-workspace/hints");
const probe = (m) => {
    const mapping = m.defineMapping({ entities: { t: { source: "t", key: ["id"], fields: { id: "id", v: "v" }, target: { db: "d", table: "t" } } } });
    const { roots, snapshot } = m.compose(mapping, { t: [{ id: 1, v: "a" }] });
    roots.t[0].v = "b";
    const sql = m.toSql(m.order(m.diff(mapping, snapshot, roots), [mapping]));
    if (sql.length !== 1 || !sql[0].sql.startsWith("UPDATE")) throw new Error("mapper check failed " + JSON.stringify(sql));
  };
probe(require("doltlite-workspace/mapper"));
(async () => {
  const viaImport = await import("doltlite-workspace");
  if (viaImport.Workspace !== Workspace) throw new Error("require() and import() returned different copies");
  const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main" });
  await ws.attachInstance("a", process.argv[2]);
  const status = await ws.status();
  if (status.length !== 1 || status[0].id !== "a" || status[0].uncommitted.length !== 0) throw new Error("unexpected status " + JSON.stringify(status));
  if (typeof WORKSPACE_AGENT_GUIDE !== "string" || toJsonValue(5n) !== "5") throw new Error("exports are wrong");
  const hints = enableHints(ws);
  if (JSON.stringify(await hints.conflictHints()) !== "[]") throw new Error("hints should be empty");
  hints.stop();
  await ws.destroy();${isolated}
  console.log("OK commonjs " + JSON.stringify(status[0].sourceBranch));
})().catch((e) => { console.error(e); process.exit(1); });`
    },
    esm: {
      file: "check.mjs",
      body: `
import { Workspace, WORKSPACE_AGENT_GUIDE, toJsonValue } from "doltlite-workspace";
import { enableHints } from "doltlite-workspace/hints";
import * as mapper from "doltlite-workspace/mapper";
const probe = (m) => {
  const mapping = m.defineMapping({ entities: { t: { source: "t", key: ["id"], fields: { id: "id", v: "v" }, target: { db: "d", table: "t" } } } });
  const { roots, snapshot } = m.compose(mapping, { t: [{ id: 1, v: "a" }] });
  roots.t[0].v = "b";
  const sql = m.toSql(m.order(m.diff(mapping, snapshot, roots), [mapping]));
  if (sql.length !== 1 || !sql[0].sql.startsWith("UPDATE")) throw new Error("mapper check failed " + JSON.stringify(sql));
};
probe(mapper);
const ws = new Workspace({ busyTimeoutMs: 1000, defaultSourceBranch: "main" });
await ws.attachInstance("a", process.argv[2]);
const status = await ws.status();
if (status.length !== 1 || status[0].id !== "a" || status[0].uncommitted.length !== 0) throw new Error("unexpected status " + JSON.stringify(status));
if (typeof WORKSPACE_AGENT_GUIDE !== "string" || toJsonValue(5n) !== "5") throw new Error("exports are wrong");
const hints = enableHints(ws);
if (JSON.stringify(await hints.conflictHints()) !== "[]") throw new Error("hints should be empty");
hints.stop();
await ws.destroy();
const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);${isolated}
console.log("OK esm " + JSON.stringify(status[0].sourceBranch));`
    }
  };

  const runtimes = [{ name: `node ${process.version}`, exe: process.execPath, args: [] }];
  const bunVersion = which("bun");
  if (bunVersion !== undefined) runtimes.push({ name: `bun ${bunVersion}`, exe: "bun", args: [] });

  for (const [kind, script] of Object.entries(scripts)) {
    const dir = path.join(work, `consumer-${kind}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: `consumer-${kind}`, version: "1.0.0", private: true, ...(kind === "esm" ? { type: "module" } : {}) }));
    // the packed library plus the driver (a folder install is linked, so its bundled prebuilt addon is used as is)
    npm(["install", "--no-audit", "--no-fund", "--loglevel=error", tarball, driverDir], dir);
    fs.writeFileSync(path.join(dir, script.file), script.body);
    fs.writeFileSync(path.join(dir, "jobs.mjs"), jobModule);
    for (const rt of runtimes) {
      // a fresh copy of the fixture per run: the check leaves no branch behind, but never share state between runs
      const copy = path.join(dir, `fixture-${rt.name.split(" ")[0]}.db`);
      fs.copyFileSync(fixtureDb, copy);
      const r = run(rt.name, rt.exe, [...rt.args, script.file, copy], dir);
      results.push({ kind, runtime: rt.name, ok: r.ok, out: r.out.split(/\r?\n/).slice(-3).join(" | ") });
    }
  }

  // the consumer must also be able to resolve the type declarations
  const dts = path.join(work, "consumer-esm", "node_modules", "doltlite-workspace", "dist", "index.d.ts");
  if (!fs.existsSync(dts)) throw new Error("index.d.ts is missing from the installed package");
} catch (e) {
  results.push({ kind: "setup", runtime: "-", ok: false, out: String(e.message ?? e) });
} finally {
  try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort on Windows */ }
}

for (const r of results) process.stdout.write(`${r.ok ? "ok  " : "FAIL"} ${r.kind.padEnd(9)} ${r.runtime.padEnd(18)} ${r.out}\n`);
process.stdout.write(`\nsmoke: ${results.filter((r) => r.ok).length} of ${results.length} checks passed (declared Node floor: ${pkg.engines.node}; run it with that version to check the floor)\n`);
process.exit(results.length > 0 && results.every((r) => r.ok) ? 0 : 1);
