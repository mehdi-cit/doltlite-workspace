import { openDb } from "./driver.js";

/** Ground truth: read-only raw-driver reads. Tests never verify the library with the library. */
export function rows(file: string, branch: string, sql: string, params: unknown[] = []): Record<string, unknown>[] {
  const db = openDb(file, branch, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

export function scalar(file: string, branch: string, sql: string, params: unknown[] = []): unknown {
  const r = rows(file, branch, sql, params)[0];
  return r === undefined ? undefined : Object.values(r)[0];
}

export const tableHash = (file: string, branch: string, table: string) =>
  scalar(file, branch, "SELECT dolt_hashof_table(?)", [table]);
export const branchHead = (file: string, branch: string) =>
  scalar(file, branch, "SELECT dolt_hashof('HEAD')");
export const branches = (file: string) =>
  rows(file, "main", "SELECT name, hash, dirty FROM dolt_branches ORDER BY name");
export const log = (file: string, range: string) =>
  rows(file, "main", "SELECT * FROM dolt_log(?)", [range]);
export const isDirty = (file: string, branch: string) =>
  Number(scalar(file, "main", "SELECT dirty FROM dolt_branches WHERE name = ?", [branch])) === 1;
