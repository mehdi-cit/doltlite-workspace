// Verification of B-3 with the bare driver: what does DoltLite report after dolt_conflicts_resolve('--theirs') brings in a UNIQUE duplicate?
import path from "node:path"; import { DatabaseSync, tempDir, commitOn } from "./lib.mjs";
const f = path.join(tempDir(), "a.db"); let d = new DatabaseSync(f); const q = (s, ...p) => { try { return JSON.stringify(d.prepare(s).all(...p)); } catch (e) { return "ERR " + e.message; } };
d.exec("CREATE TABLE p(id INTEGER PRIMARY KEY, sku TEXT UNIQUE); INSERT INTO p VALUES(1,'x')"); q("SELECT dolt_commit('-Am','i')"); q("SELECT dolt_branch('s')"); d.close();
commitOn(f, "s", "INSERT INTO p VALUES(2,'mine')"); commitOn(f, "main", "INSERT INTO p VALUES(2,'theirs'),(3,'mine')");
d = new DatabaseSync(f); d.exec("BEGIN IMMEDIATE"); console.log("merge", q("SELECT dolt_merge('--no-ff','--no-commit','s')")); console.log("conflicts", q("SELECT * FROM dolt_conflicts"), "violations", q("SELECT * FROM dolt_constraint_violations"));
console.log("resolve", q("SELECT dolt_conflicts_resolve('--theirs','p')")); console.log("violations after", q("SELECT * FROM dolt_constraint_violations")); console.log("verify", q("SELECT dolt_verify_constraints()"), q("SELECT * FROM dolt_constraint_violations")); console.log("integrity", q("PRAGMA integrity_check")); console.log("rows", q("SELECT * FROM p")); d.exec("ROLLBACK"); d.close();
