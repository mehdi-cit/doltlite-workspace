// The scripts in examples/ (JavaScript) and examples/ts/ (TypeScript) are documentation that must keep working: build the package,
// type-check the TypeScript ones, run each script with plain node (they import "doltlite-workspace" the way a user would) and
// check the lines that matter. The TypeScript scripts run through Node's built-in type stripping (native on Node 24; Node 22.12
// needs --experimental-strip-types), so no extra tool is needed.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll } from "../support/t.js";
import { vi } from "vitest";

// Spawns real processes; see sophisticated.test.ts for the timeout rationale.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const root = path.resolve(import.meta.dirname, "..", "..");

/** What each example must print, by name without extension. Both variants must print the same lines. */
const EXPECTED: Record<string, string[]> = {
  "01-quick-tour": [
    "price of product 1 in the sandbox: 1100",
    "saveWork: catalog=succeeded, billing=succeeded",
    "diff catalog: products (modified)",
    "preview clean: true",
    "mergeBack: catalog=succeeded, billing=succeeded",
    "done"
  ],
  "02-conflict": [
    "preview clean: false",
    'conflicts: [{"table":"products","count":1}]',
    "mergeBack blocked: catalog=failed, billing=skipped",
    "mergeBack: catalog=succeeded, billing=succeeded",
    'source now: [{"id":1,"name":"Anvil","price_cents":1100},{"id":2,"name":"Rope (long)","price_cents":250}]',
    "done"
  ],
  "03-crash-recovery": [
    "worker exit code: 1",
    "after the crash catalog: unmerged commits = 1, uncommitted tables = none",
    "after the crash billing: unmerged commits = 0, uncommitted tables = invoices",
    "mergeBack: catalog=succeeded, billing=succeeded",
    "done"
  ],
  "05-create-database": [
    "first start: notes=created, tags=created",
    "second start: notes=already there, tags=already there",
    "files in the folder: notes.db, tags.db",
    "bad schema: table t already exists (broken.db exists: false)",
    "saveWork: notes=succeeded, tags=skipped",
    "mergeBack: notes=succeeded, tags=skipped",
    "done"
  ],
  "04-agent": [
    "agent tried to switch branch: NOT_ALLOWED_IN_WORKSPACE",
    "agent tried to commit directly: NOT_ALLOWED_IN_WORKSPACE",
    "agent tried to open a transaction: TRANSACTION_CONTROL_NOT_ALLOWED",
    "agent tried to attach another file: NOT_ALLOWED_IN_WORKSPACE",
    "agent tried to write a copy of the database: NOT_ALLOWED_IN_WORKSPACE",
    "agent tried to turn read-only off: NOT_ALLOWED_IN_WORKSPACE",
    "agent commits: agent: lamp discount by Pricing Agent",
    "mergeBack: catalog=succeeded, billing=skipped",
    "done"
  ]
};

const nodeMajor = Number(process.versions.node.split(".")[0]);
const stripFlags = nodeMajor >= 24 ? [] : ["--experimental-strip-types"];
const VARIANTS = [
  { dir: "examples", ext: ".mjs", flags: [] as string[] },
  { dir: "examples/ts", ext: ".ts", flags: stripFlags }
];
/** Drop Node's own warning lines (type stripping, require of ESM) from stderr. */
const toLines = (text: string) => text.split(/\r?\n/);
const withoutNodeWarnings = (stderr: string) => toLines(stderr).filter((l) => l.trim() !== "" && !l.includes("(node:") && !l.includes("--trace-warnings")).join("\n");

beforeAll(() => {
  // the examples run against the built package, exactly as a consumer would
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fs.existsSync(cli)) execFileSync(process.execPath, [cli, "run", "build"], { cwd: root, stdio: "pipe" });
  else execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe", shell: process.platform === "win32" });
});

describe("examples/", () => {
  it("every example script has expectations here, in both variants, and every expectation has a script", () => {
    for (const { dir, ext } of VARIANTS) {
      const scripts = fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith(ext) && !f.startsWith("_")).map((f) => f.slice(0, -ext.length)).sort();
      expect(scripts).toEqual(Object.keys(EXPECTED).sort());
    }
  });

  it("the TypeScript examples type-check against the built package (strict mode, as the library itself)", () => {
    const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
    const r = spawnSync(process.execPath, [tsc, "-p", path.join("examples", "tsconfig.json")], { cwd: root, encoding: "utf8" });
    expect(`${r.stdout}${r.stderr}`.trim()).toBe("");
    expect(r.status).toBe(0);
  });

  for (const { dir, ext, flags } of VARIANTS) {
    for (const [name, lines] of Object.entries(EXPECTED)) {
      it(`${dir}/${name}${ext} runs and prints what the README says`, () => {
        const r = spawnSync(process.execPath, [...flags, path.join(dir, `${name}${ext}`)], { cwd: root, encoding: "utf8" });
        expect(withoutNodeWarnings(r.stderr)).toBe(""); // no errors, Node's own warnings aside
        expect(r.status).toBe(0);
        const out = toLines(r.stdout);
        for (const line of lines) expect(out).toContain(line);
      });
    }
  }
});
