// Raw driver access for tests (fixtures, inspect, probes). The library itself uses src/adapter.
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "@dolthub/doltlite";

const require = createRequire(import.meta.url);
const mod = require("@dolthub/doltlite") as typeof import("@dolthub/doltlite");

export const DatabaseSync = mod.DatabaseSync;
export const binPath = mod.binPath;
export type Db = DatabaseSyncType;

/** Open `<file>@<branch>` (or just the file when branch is omitted). */
export function openDb(file: string, branch?: string, options?: { readOnly?: boolean }): Db {
  const target = branch === undefined ? file : `${file}@${branch}`;
  const db = options === undefined ? new DatabaseSync(target) : new DatabaseSync(target, options);
  db.exec("PRAGMA busy_timeout = 100");
  return db;
}
