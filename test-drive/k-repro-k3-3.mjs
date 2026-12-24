// Reproduction of K3-3 (remark): CREATE TABLE dolt_x in a sandbox is refused by the driver with a native error.
// The guide gives no rule for table names that start with dolt_ (it only says dolt_docs, dolt_ignore, dolt_tests are writable).
import { L, tempDir } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const file = await setupDb(tempDir("k3r3"), "n.db", "CREATE TABLE stat (id INTEGER PRIMARY KEY);");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k3r3" });
await ws.attachInstance("k3", file);
const err = await ws.executeInstance("k3", "CREATE TABLE dolt_x (id INTEGER PRIMARY KEY)").then(() => null, (e) => e);
console.log(JSON.stringify({ refused: !!err, code: err?.code ?? null, library: err instanceof L.LibraryError, message: String(err?.message ?? "").slice(0, 120) }));
await ws.destroy({ discard: true });
