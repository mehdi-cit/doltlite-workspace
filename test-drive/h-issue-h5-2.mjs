// Reproduction of H5-2: diff({ tables }) given a string (not an array) silently returns no tables.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-2"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i2" });
await ws.attachInstance("shop", file);
await ws.executeInstance("shop", "INSERT INTO products VALUES (1, 'new')"); await ws.saveWork("change");
const tables = (r) => JSON.stringify(r[0].tables.map((t) => t.name));
console.log("control, tables as array:", tables(await ws.diff({ tables: ["products"] })));
console.log("tables as string:", tables(await ws.diff({ tables: "products" })));
console.log("tables as null:", tables(await ws.diff({ tables: null })));
console.log("no option:", tables(await ws.diff()));
await ws.destroy({ discard: true });
