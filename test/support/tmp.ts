import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "./t.js";

const created: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

/** Register something to close before the temp directories are removed (workspaces, peers, raw connections). */
export function onCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

/** Unique temp directory, removed after the current test (register once per test file by importing this module). */
export function makeTempDir(prefix = "dlw-"): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

/** Close every connection before this runs (Windows cannot delete open files). */
export async function removeDir(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    try { await fn?.(); } catch { /* cleanup must not hide the test result */ }
  }
  while (created.length > 0) {
    const dir = created.pop();
    if (dir !== undefined) await removeDir(dir);
  }
});
