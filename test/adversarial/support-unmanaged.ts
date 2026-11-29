// A database in a temp folder that the shared cleanup does NOT track. For tests that leave the process or a file unusable
// on purpose (a permanent deadlock, a process-wide SQLite failure): the folder is left behind instead of failing the cleanup.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDoltliteDb } from "../support/fixtures.js";

export function unmanagedDb(): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dlw-adv-")));
  return createDoltliteDb(dir, "p.db", { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);", seed: "INSERT INTO t VALUES (1,'base'),(2,'base');" });
}

/**
 * The child-process probes (support-worker.mjs) import the built library from dist/, which is not in git. Fail with a clear
 * message when dist/ is missing or older than src/, instead of testing stale code. Run `npm run build` first.
 */
export function assertFreshBuild(): void {
  const root = path.resolve(import.meta.dirname, "..", "..");
  const built = path.join(root, "dist", "index.js");
  if (!fs.existsSync(built)) throw new Error("dist/ is missing: run `npm run build` before the adversarial child-process tests.");
  const newestSrc = Math.max(...fs.readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => fs.statSync(path.join(e.parentPath, e.name)).mtimeMs));
  if (fs.statSync(built).mtimeMs < newestSrc) throw new Error("dist/ is older than src/: run `npm run build` before the adversarial child-process tests.");
}
