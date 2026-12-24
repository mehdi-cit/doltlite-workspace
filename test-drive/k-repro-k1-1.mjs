// Reproduction of K1-1: a misspelled key in a resolution plan is ignored, and the default decides.
// README: "a table name that does not exist is INVALID_ARGUMENT (a typo would otherwise let the default decide)".
// Expected: INVALID_ARGUMENT for the unknown key, nothing changed. Observed: the merge commits with the default for every conflict.
import path from "node:path";
import { L, tempDir, commitOn, raw } from "./lib.mjs";
import { COMMITTER, setupDb } from "./f-helpers.mjs";

const dir = tempDir("k1repro");
const file = await setupDb(dir, "pairs.db", "CREATE TABLE pairs (id INTEGER PRIMARY KEY, v TEXT);");
commitOn(file, "main", "INSERT INTO pairs VALUES (1, 'a'), (2, 'b'), (3, 'c');", "seed");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-k1repro" });
await ws.attachInstance("pairs", file);
await ws.executeInstance("pairs", "UPDATE pairs SET v = 'sandbox-2' WHERE id = 2");
await ws.executeInstance("pairs", "UPDATE pairs SET v = 'sandbox-3' WHERE id = 3");
await ws.saveWork("sandbox edits");
commitOn(file, "main", "UPDATE pairs SET v = 'peer-2' WHERE id = 2; UPDATE pairs SET v = 'peer-3' WHERE id = 3;", "peer");
// I mean: row 3 takes the sandbox, everything else the source. The key "tabels" is a typo.
const plan = { pairs: { default: "source", tabels: { pairs: { rows: [{ pk: { id: 3 }, take: "sandbox" }] } } } };
const err = await ws.mergeBack({ resolutions: plan }).then((o) => ({ ok: o.map((x) => x.status) }), (e) => ({ code: e.constructor.name, refusal: L.refusalOf(e) }));
console.log(JSON.stringify({ result: err, mainAfter: raw(`${file}@main`, "SELECT id, v FROM pairs ORDER BY id") }));
await ws.destroy({ discard: true });
