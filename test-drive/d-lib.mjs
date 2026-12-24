// Shared by the section D scripts: journal, schema, sizes.
import fs from "node:fs";
export const N = 4000;
export const SCHEMA = "CREATE TABLE ledger(id INTEGER PRIMARY KEY, round INTEGER NOT NULL, pad TEXT NOT NULL); CREATE TABLE tally(id INTEGER PRIMARY KEY, n INTEGER NOT NULL); CREATE TABLE peer(id INTEGER PRIMARY KEY); INSERT INTO tally VALUES (1, 0);";
export const editBatch = (r) => [
  { sql: "WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?) INSERT INTO ledger SELECT ? * 100000 + i, ?, hex(randomblob(40)) FROM s", params: [N, r, r] },
  { sql: "DELETE FROM ledger WHERE round <= ?", params: [r - 3] },
  { sql: "UPDATE tally SET n = n + 1 WHERE id = 1" }
];
export function journal(file) {
  const fd = fs.openSync(file, "a");
  return (o) => fs.writeSync(fd, JSON.stringify({ ...o, t: performance.now() }) + "\n");
}
export const readJournal = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
export const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
