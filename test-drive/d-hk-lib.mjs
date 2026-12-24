import { raw } from "./lib.mjs";
export const ROWS = 30000;
export const BIG = `CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE INDEX t_v ON t(v); WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${ROWS}) INSERT INTO t SELECT i, hex(randomblob(60)) FROM s;`;
/** name -> "head/dirty/rowcount/table hash" for every branch. */
export function snapshot(file) {
  const out = {};
  for (const b of raw(file, "SELECT name, hash, dirty FROM dolt_branches ORDER BY name")) {
    const d = raw(`${file}@${b.name}`, "SELECT count(*) AS n, dolt_hashof_table('t') AS h FROM t")[0];
    out[b.name] = `${b.hash}/${b.dirty}/${d.n}/${d.h}`;
  }
  return out;
}
