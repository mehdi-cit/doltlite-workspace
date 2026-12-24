// Reproduction of H5-1: wrong argument types give JavaScript TypeErrors instead of INVALID_ARGUMENT.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-1"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i1" });
await ws.attachInstance("shop", file);
const cases = {
  "attachInstance options null": () => new L.Workspace({ committer: C }).attachInstance("x", file, null),
  "destroy(null)": () => ws.destroy(null),
  "diff tables 7": () => ws.diff({ tables: 7 }),
  "readConflicts preview {}": () => L.readConflicts(ws, {}),
  "resolveConflicts conflicts {}": () => L.resolveConflicts(ws, {}, []),
  "createBranch name Symbol": () => L.createBranch(file, Symbol("s"), { from: "main" }),
  "setFaultHook ws 7": () => L.setFaultHook(7, () => {}),
};
for (const [label, fn] of Object.entries(cases)) {
  try { await fn(); console.log(label, "-> accepted"); }
  catch (e) { console.log(label, "->", e.name, e.code ?? "(no code)"); }
}
await ws.destroy({ discard: true });
