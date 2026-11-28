import fs from "node:fs";
import path from "node:path";
import { openDb } from "./driver.js";

/** Create a new DoltLite database file with the raw driver (never the library). */
export function createDoltliteDb(
  dir: string,
  name: string,
  opts: { schema?: string; seed?: string } = {}
): string {
  const file = path.join(dir, name);
  const db = openDb(file);
  try {
    if (opts.schema) db.exec(opts.schema);
    if (opts.seed) db.exec(opts.seed);
    db.prepare("SELECT dolt_commit('-Am', ?)").get("seed");
  } finally {
    db.close();
  }
  return fs.realpathSync.native(file);
}

/** A peer writing directly to a branch (simulates someone else changing the source). */
export function addSourceEdit(file: string, branch: string, sql: string, commitMessage?: string): void {
  const db = openDb(file, branch);
  try {
    db.exec(sql);
    if (commitMessage !== undefined) db.prepare("SELECT dolt_commit('-Am', ?)").get(commitMessage);
  } finally {
    db.close();
  }
}
