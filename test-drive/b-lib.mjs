import path from "node:path";
import { L, tempDir, raw, commitOn } from "./lib.mjs";
export const committer = { name: "t1", email: "t1@example.invalid" };
export async function db(schema, seed = []) {
  const file = path.join(tempDir("b"), "m.db");
  await L.createDatabase(file, { schema: [schema, ...seed].join(";\n") });
  return file;
}
export async function open(file, id = "d", opts = {}) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer, ...opts });
  await ws.attachInstance(id, file);
  return ws;
}
export const conflictsOf = async (ws, dir = "merge") => L.readConflicts(ws, await (dir === "merge" ? ws.previewMerge : ws.previewSync).call(ws, { includeRows: true, rowLimit: 100000 }), dir);
export const head = (file, b = "main") => raw(file, "SELECT hash FROM dolt_branches WHERE name = ?", [b])[0].hash;
