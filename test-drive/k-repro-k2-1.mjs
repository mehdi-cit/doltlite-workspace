// Reproduction of K2-1: an AUTOINCREMENT counter of one sandbox is affected by another sandbox of the same file.
// Expected: both sandboxes start from main's counter (0), so both inserts get id 1.
import path from "node:path";
import { L, tempDir, raw } from "./lib.mjs";
import { COMMITTER } from "./f-helpers.mjs";

const dir = tempDir("k2repro");
const file = path.join(dir, "tickets.db");
await L.createDatabase(file, { schema: "CREATE TABLE tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);", commitMessage: "schema", committer: COMMITTER });
const g = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-repro-g" });
const h = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-repro-h" });
await g.attachInstance("tickets", file);
await h.attachInstance("tickets", file);
await g.executeInstance("tickets", "INSERT INTO tickets (body) VALUES ('from G')");
await h.executeInstance("tickets", "INSERT INTO tickets (body) VALUES ('from H')");
const hId = raw(`${file}@ws-repro-h`, "SELECT id FROM tickets")[0].id;
const hSeq = raw(`${file}@ws-repro-h`, "SELECT seq FROM sqlite_sequence")[0].seq;
const gId = raw(`${file}@ws-repro-g`, "SELECT id FROM tickets")[0].id;
console.log(JSON.stringify({ expectedH: 1, actualH: hId, hSequence: hSeq, gId, mainSequence: raw(`${file}@main`, "SELECT count(*) AS n FROM tickets")[0].n }));
await g.destroy({ discard: true });
await h.destroy({ discard: true });
