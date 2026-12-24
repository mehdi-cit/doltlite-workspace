// Reproduction of F4-1: a half-size copy of a database is listed as healthy, and its lost commits are silent.
import fs from "node:fs";
import path from "node:path";
import { L, tempDir, commitOn, raw } from "./lib.mjs";

const dir = tempDir("f4repro");
const file = path.join(dir, "db.db");
const committer = { name: "Repro", email: "repro@example.invalid" };
await L.createDatabase(file, { schema: "CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL);", commitMessage: "schema", committer });
commitOn(file, "main", "INSERT INTO products VALUES (1, 'p1'), (2, 'p2')", "seed");
const bytes = fs.readFileSync(file);
const cut = path.join(dir, "cut.db");
fs.writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)));

const listing = await L.listDatabases(dir);
const listed = listing.databases.map((d) => d.name);
const problems = listing.problems.map((p) => p.name);
const integrity = raw(`${cut}@main`, "PRAGMA integrity_check")[0].integrity_check;
const rows = raw(`${file}@main`, "SELECT count(*) AS n FROM products")[0].n;
const cutRows = (() => { try { return raw(`${cut}@main`, "SELECT count(*) AS n FROM products")[0].n; } catch (e) { return `error: ${e.message}`; } })();
console.log(JSON.stringify({ listed: listed.includes("cut.db"), problem: problems.includes("cut.db"), integrity, originalRows: rows, cutRows }));
// Expected (the doc: a damaged database is in problems): listed false, problem true.
