// Shared harness of the test drive. Uses the built package (dist/), like a consumer. Do not rebuild dist while scenarios run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { isMainThread } from "node:worker_threads";

export const here = import.meta.dirname;
export const L = await import(process.env.DWTD_DIST ?? "../dist/index.js"); // DWTD_DIST: another build of the library, to compare
export const M = await import("../dist/mapper/index.js");
export const { DatabaseSync } = createRequire(import.meta.url)("@dolthub/doltlite");

const made = [];
/** A fresh folder in the system temp directory, removed when the process ends. */
export function tempDir(name = "x") { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `dwtd-${name}-`))); made.push(d); return d; }
process.on("exit", () => { if (process.env.KEEP) return; for (const d of made) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still open: the OS cleans temp */ } });

/** Seeded random numbers, so that every failure can be repeated. */
export function rng(seed) { let s = seed >>> 0; const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; return { next, int: (n) => Math.floor(next() * n), pick: (a) => a[Math.floor(next() * a.length)], chance: (p) => next() < p }; }

/** Independent access with the bare driver: `target` is a file, or `file@branch`, or `file@<commit hash>`. */
export function raw(target, sql, params = [], { readOnly = false, exec = false } = {}) {
  const d = new DatabaseSync(target, readOnly ? { readOnly: true } : undefined);
  try { d.exec("PRAGMA busy_timeout = 10000"); return exec ? d.exec(sql) : d.prepare(sql).all(...params); } finally { d.close(); }
}
/** Change a branch directly, as a colleague with another tool would, and commit. */
export function commitOn(file, branch, sql, message = "peer") {
  const d = new DatabaseSync(`${file}@${branch}`);
  try { d.exec("PRAGMA busy_timeout = 10000"); d.exec(sql); return d.prepare("SELECT dolt_commit('-Am', ?) AS h").get(message).h; } finally { d.close(); }
}
/** Rules I1 and I2. `ended`: every workspace on the file has been destroyed. Returns a list of violations. */
export function checkFile(file, { ended = true, prefix = "ws-" } = {}) {
  const bad = [];
  const branches = raw(file, "SELECT name FROM dolt_branches").map((r) => r.name);
  for (const b of branches) {
    if (b.startsWith(prefix)) { if (ended) bad.push(`sandbox left: ${b}`); continue; }
    const ok = raw(`${file}@${b}`, "PRAGMA integrity_check"); if (Object.values(ok[0] ?? {})[0] !== "ok") bad.push(`integrity_check on ${b}: ${JSON.stringify(ok.slice(0, 3))}`);
    const fk = raw(`${file}@${b}`, "PRAGMA foreign_key_check"); if (fk.length) bad.push(`foreign_key_check on ${b}: ${fk.length}`);
  }
  if (ended) for (const t of raw(file, "SELECT tag_name FROM dolt_tags WHERE tag_name LIKE 'doltlite-workspace/source/%'")) bad.push(`tag left: ${t.tag_name}`);
  return bad;
}
export function assert(cond, message) { if (!cond) throw new Error("CHECK FAILED: " + message); }
const plain = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x instanceof Uint8Array ? `x'${Buffer.from(x).toString("hex")}'` : x));
export function same(actual, expected, message) { const a = plain(actual), e = plain(expected); if (a !== e) throw new Error(`CHECK FAILED: ${message}\n  expected ${e.slice(0, 600)}\n  actual   ${a.slice(0, 600)}`); }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Retry what the library calls retryable. Counts the attempts. */
export async function retry(fn, { times = 50, wait = 30 } = {}) { for (let i = 1; ; i++) try { return { value: await fn(), attempts: i }; } catch (e) { const r = e?.retryable === true || e?.outcomes?.some((o) => o.error?.retryable); if (!r || i >= times) throw e; await sleep(wait * (0.5 + Math.random())); } }
/** Run another script (a "process agent"). Resolves with exit code, signal, stdout and stderr; `child` allows a kill. */
export function run(script, args = [], { timeoutMs = 120_000, env = {} } = {}) {
  const child = spawn(process.execPath, [script, ...args.map(String)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  let out = "", err = ""; child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { err += d; });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const done = new Promise((r) => child.on("exit", (code, signal) => { clearTimeout(timer); r({ code, signal, out, err, timedOut: child.killed }); }));
  return { child, done };
}

const list = [];
/** Register a scenario. `fn(note)` throws when the check fails; `note(key, value)` records a measurement. */
export const scenario = (id, title, fn, { timeoutMs = 300_000 } = {}) => { list.push({ id, title, fn, timeoutMs }); };
/** Run the registered scenarios (all, or the ids on the command line) and merge the outcome into results/<section>.json. */
export async function main(section) {
  if (!isMainThread) return;
  const stray = []; process.on("unhandledRejection", (e) => stray.push(String(e?.stack ?? e)));
  const only = process.argv.slice(2).filter((a) => /^[A-K]\d/.test(a));
  const file = path.join(here, "results", `${section}.json`);
  const results = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  let failed = 0;
  for (const s of list.filter((x) => only.length === 0 || only.includes(x.id))) {
    const notes = {}, t0 = performance.now(); let status = "PASS", detail, timer; stray.length = 0;
    try { await Promise.race([s.fn((k, v) => { notes[k] = v; }), new Promise((_r, j) => { timer = setTimeout(() => j(new Error(`HANG: not finished in ${s.timeoutMs} ms`)), s.timeoutMs); })]); await sleep(20); if (stray.length) throw new Error("UNHANDLED REJECTION: " + stray[0]); }
    catch (e) { status = "FAIL"; failed++; detail = String(e?.stack ?? e).slice(0, 3000); }
    clearTimeout(timer);
    const seconds = Math.round((performance.now() - t0) / 100) / 10;
    results[s.id] = { title: s.title, status, seconds, notes, ...(detail ? { detail } : {}) };
    console.log(`${status} ${s.id} ${s.title} (${seconds} s) ${Object.keys(notes).length ? JSON.stringify(notes) : ""}${detail ? "\n" + detail : ""}`);
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(results).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))), null, 2) + "\n");
  }
  process.exit(failed ? 1 : 0);
}
