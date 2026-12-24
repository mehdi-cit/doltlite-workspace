// The differing rows of one table between two commits, for compareRevisions and ws.diff.
import type { Row } from "./connection.js";
import type { OpenAtCommit } from "./file-access.js";
import { toJsonValue } from "./json.js";
import { quoteIdent } from "./sql.js";

export interface ChangedTable {
  name: string;
  previousName?: string;
  change: "added" | "removed" | "modified" | "renamed";
}

/**
 * The differing rows with the columns of both sides. dolt_diff_<table> shows only the columns the table has on the commit its connection
 * is open at, so it is read once per side and the two results are joined. Both list the same rows in the same order; that is checked,
 * because a wrong pair would be a wrong answer.
 */
export async function differingRows(openAt: OpenAtCommit, t: ChangedTable, from: string, to: string, limit: number, offset: number): Promise<unknown[]> {
  const read = async (commit: string, name: string) =>
    (await openAt(commit).all(`SELECT * FROM ${quoteIdent("dolt_diff_" + name)}(?, ?) LIMIT ? OFFSET ?`, [from, to, limit, offset])).map((r) => toJsonValue(r) as Row);
  if (t.change === "added") return read(to, t.name);
  const old = await read(from, t.previousName ?? t.name);
  if (t.change === "removed") return old;
  const now = await read(to, t.name);
  const samePair = (a: Row, b: Row) => Object.keys(a).every((k) => !(k in b) || JSON.stringify(a[k]) === JSON.stringify(b[k]));
  return old.map((a, i) => {
    const b = now[i];
    if (b === undefined || old.length !== now.length || !samePair(a, b)) throw new Error(`The rows of table "${t.name}" could not be matched between the two sides.`);
    return { ...a, ...b };
  });
}
