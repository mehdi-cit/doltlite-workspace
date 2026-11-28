// Runs the shared test files on Bun, one `bun test` process per file.
// Why: `bun test` runs every file in ONE process, and @dolthub/doltlite 0.51.15 crashes Bun (segmentation fault inside
// doltlite.node) at random after many connection open/close cycles; see docs/BUN_CRASH.md. Vitest isolates files in forked
// processes (vitest.config.ts: pool "forks"), and this script gives Bun the same isolation. No test is retried.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = ["test/unit", "test/probes", "test/integration", "test/scenarios"];
const only = process.argv.slice(2);
const files = dirs.flatMap((d) => {
  const abs = path.join(root, d);
  return fs.existsSync(abs) ? fs.readdirSync(abs).filter((f) => f.endsWith(".test.ts")).sort().map((f) => `${d}/${f}`) : [];
}).filter((f) => only.length === 0 || only.some((o) => f.includes(o)));

let pass = 0, fail = 0;
const failed = [];
for (const f of files) {
  const r = spawnSync("bun", ["test", f], { cwd: root, encoding: "utf8", shell: false });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const p = Number(/(\d+) pass/.exec(out)?.[1] ?? 0);
  const x = Number(/(\d+) fail/.exec(out)?.[1] ?? 0);
  const crashed = /panic\(|Segmentation fault/.test(out);
  pass += p; fail += x;
  if (r.status !== 0 || crashed) {
    failed.push(f);
    process.stdout.write(`FAIL ${f}${crashed ? " (Bun crashed inside the native driver, docs/BUN_CRASH.md)" : ""}\n${out.split("\n").filter((l) => /fail|error/i.test(l)).slice(0, 8).join("\n")}\n`);
  } else {
    process.stdout.write(`ok   ${f} (${p} tests)\n`);
  }
}
process.stdout.write(`\nbun: ${pass} passed, ${fail} failed in tests, ${failed.length} of ${files.length} file(s) failed\n`);
process.exit(failed.length === 0 ? 0 : 1);
