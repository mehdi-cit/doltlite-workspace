// Reproduction of K4-2: a sandbox that changes a table's primary key is refused, and refusalOf() says "other".
// Guide section 8: "schema" = "undo your schema change"; "other" = "not a WorkspaceOperationError".
import path from "node:path";
import { L, tempDir, commitOn, raw } from "./lib.mjs";
import { COMMITTER } from "./f-helpers.mjs";

const dir = tempDir("k4repro");
const file = path.join(dir, "stock.db");
await L.createDatabase(file, { schema: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER);", commitMessage: "schema", committer: COMMITTER });
commitOn(file, "main", "INSERT INTO items VALUES (1, 'apple', 3), (2, 'pear', 5);", "seed");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k4repro" });
await ws.attachInstance("stock", file);
await ws.executeBatch("stock", [
  { sql: "CREATE TABLE items_new (id INTEGER NOT NULL, name TEXT NOT NULL, qty INTEGER, PRIMARY KEY (id, name))" },
  { sql: "INSERT INTO items_new (id, name, qty) SELECT id, name, qty FROM items" },
  { sql: "DROP TABLE items" },
  { sql: "ALTER TABLE items_new RENAME TO items" }
]);
await ws.saveWork("rebuild with a new primary key");
const err = await ws.mergeBack().then(() => null, (e) => e);
const mainPk = raw(`${file}@main`, "SELECT name, pk FROM pragma_table_info('items') ORDER BY cid");
console.log(JSON.stringify({ errorClass: err?.constructor?.name, refusalOf: err ? L.refusalOf(err) : "none", mainPk: mainPk.map((c) => [c.name, c.pk]) }));
await ws.destroy({ discard: true });
