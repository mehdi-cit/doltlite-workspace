// Reading the state of a merge inside an open transaction (spec 6.3 step 5, D14). Shared by the merge engine (Phase 5)
// and the standalone DoltLiteInstance.merge.
import type { Conn } from "../internal/connection.js";
import { toJsonValue } from "../internal/json.js";
import { quoteIdent } from "../internal/sql.js";
import type { ConflictReport } from "../types.js";

export interface ReportBase {
  instanceId: string;
  sourceBranch: string;
  sandboxBranch: string;
  sourceDirty: boolean;
}

/**
 * Collect data conflicts, schema conflicts and constraint violations from the open transaction on `conn`.
 * With `rowLimit`, up to that many conflict rows per table are included, JSON-encoded (D31).
 */
export async function readConflictReport(conn: Conn, base: ReportBase, rowLimit?: number): Promise<ConflictReport> {
  const dataConflicts: ConflictReport["dataConflicts"] = [];
  for (const r of await conn.all('SELECT "table" AS tbl, num_conflicts FROM dolt_conflicts WHERE num_conflicts > 0 ORDER BY "table"')) {
    const table = String(r.tbl);
    const entry: ConflictReport["dataConflicts"][number] = { table, count: Number(r.num_conflicts) };
    if (rowLimit !== undefined && rowLimit > 0) {
      const rows = await conn.all(`SELECT * FROM ${quoteIdent("dolt_conflicts_" + table)} LIMIT ?`, [rowLimit]);
      entry.rows = rows.map((row) => toJsonValue(row));
    }
    dataConflicts.push(entry);
  }
  const schemaConflicts = (await conn.all("SELECT table_name, description FROM dolt_schema_conflicts ORDER BY table_name")).map((r) => ({
    table: String(r.table_name),
    description: String(r.description ?? "")
  }));
  const constraintViolations: ConflictReport["constraintViolations"] = [];
  for (const r of await conn.all('SELECT "table" AS tbl, num_violations FROM dolt_constraint_violations ORDER BY "table"')) {
    const table = String(r.tbl);
    const entry: ConflictReport["constraintViolations"][number] = { table, count: Number(r.num_violations) };
    if (rowLimit !== undefined && rowLimit > 0) {
      // the rows that break the constraint, as the merged data has them (ISSUE R-1: apps used to hand-write dolt_at_<table> queries)
      const rows = await conn.all(`SELECT * FROM ${quoteIdent("dolt_constraint_violations_" + table)} LIMIT ?`, [rowLimit]);
      entry.rows = rows.map((row) => toJsonValue(row));
    }
    constraintViolations.push(entry);
  }
  return { ...base, dataConflicts, schemaConflicts, constraintViolations };
}

export function isClean(report: ConflictReport): boolean {
  return report.dataConflicts.length === 0 && report.schemaConflicts.length === 0 && report.constraintViolations.length === 0;
}
