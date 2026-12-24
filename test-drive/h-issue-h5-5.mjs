// Reproduction of H5-5: the standalone DoltLiteInstance passes wrong parameter types to the driver (TypeError, not INVALID_ARGUMENT).
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-5"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const i = new L.DoltLiteInstance(file, L.doltliteAdapter, { committer: C });
const tryIt = async (label, fn) => { try { await fn(); console.log(label, "accepted"); } catch (e) { console.log(label, "->", e.name, e.code ?? "(no code)", "|", String(e.message).slice(0, 60)); } };
await tryIt("branch(Symbol)", () => i.branch(Symbol("s")));
await tryIt("checkout([{}])", () => i.checkout([{}]));
await tryIt("query('SELECT ?', [Map])", () => i.query("SELECT ? AS v", [new Map()]));
await tryIt("query('SELECT ?', [{__proto__}])", () => i.query("SELECT ? AS v", JSON.parse('{"__proto__":{"x":1}}')));
await tryIt("query('SELECT ?', ['ok'])  control", () => i.query("SELECT ? AS v", ["ok"]));
await i.close();
