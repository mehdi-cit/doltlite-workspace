// Reproduction of H5-3: a misspelled `validate` key is ignored, so the rule never runs and the rule-breaking row reaches main.
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-3"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);", committer: C });
raw(file, "INSERT INTO products VALUES (1, 'seed', 100)", [], { exec: true }); raw(file, "SELECT dolt_commit('-Am', 'seed')");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i3" });
await ws.attachInstance("shop", file);
await ws.executeInstance("shop", "INSERT INTO products VALUES (2, 'rule-breaker', 1)");
await ws.saveWork("rule-breaking row");
const rule = () => ["rule: price must be at least 10"];
try {
  const out = await ws.mergeBack({ validat: rule });   // misspelled key
  console.log("misspelled key: merge", out.map((o) => o.status).join(","), "| rows on main:", raw(file, "SELECT COUNT(*) AS n FROM products")[0].n);
} catch (e) { console.log("misspelled key: refused", e.name, e.code ?? ""); }
await ws.destroy({ discard: true }).catch(() => {});
