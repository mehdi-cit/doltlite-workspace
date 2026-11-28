// The scripts in examples/ are documentation that must keep working: build the package, run each script with plain node
// (they import "doltlite-workspace" the way a user would) and check the lines that matter.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeAll } from "../support/t.js";

const root = path.resolve(import.meta.dirname, "..", "..");

/** What each example must print. Every non-helper script in examples/ needs an entry (checked below). */
const EXPECTED: Record<string, string[]> = {
  "01-quick-tour.mjs": [
    "price of product 1 in the sandbox: 1100",
    "saveWork: catalog=succeeded, billing=succeeded",
    "diff catalog: products (modified)",
    "preview clean: true",
    "mergeBack: catalog=succeeded, billing=succeeded",
    "done"
  ],
  "02-conflict.mjs": [
    "preview clean: false",
    'conflicts: [{"table":"products","count":1}]',
    "mergeBack blocked: catalog=failed, billing=skipped",
    "mergeBack: catalog=succeeded, billing=succeeded",
    'source now: [{"id":1,"name":"Anvil","price_cents":1100},{"id":2,"name":"Rope (long)","price_cents":250}]',
    "done"
  ],
  "03-crash-recovery.mjs": [
    "worker exit code: 1",
    "after the crash catalog: unmerged commits = 1, uncommitted tables = none",
    "after the crash billing: unmerged commits = 0, uncommitted tables = invoices",
    "mergeBack: catalog=succeeded, billing=succeeded",
    "done"
  ],
  "04-agent.mjs": [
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

beforeAll(() => {
  // the examples run against the built package, exactly as a consumer would
  const cli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fs.existsSync(cli)) execFileSync(process.execPath, [cli, "run", "build"], { cwd: root, stdio: "pipe" });
  else execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe", shell: process.platform === "win32" });
});

describe("examples/", () => {
  it("every example script has expectations here, and every expectation has a script", () => {
    const scripts = fs.readdirSync(path.join(root, "examples")).filter((f) => f.endsWith(".mjs") && !f.startsWith("_")).sort();
    expect(scripts).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [script, lines] of Object.entries(EXPECTED)) {
    it(`${script} runs and prints what the README says`, () => {
      const r = spawnSync(process.execPath, [path.join("examples", script)], { cwd: root, encoding: "utf8" });
      expect(r.stderr.replace(/\(node:\d+\)[^\n]*\n?/g, "").trim()).toBe(""); // no errors (Node's ExperimentalWarning lines aside)
      expect(r.status).toBe(0);
      const out = r.stdout.split(/\r?\n/);
      for (const line of lines) expect(out).toContain(line);
    });
  }
});
