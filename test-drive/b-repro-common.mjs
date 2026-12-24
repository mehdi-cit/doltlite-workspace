import { L, raw, commitOn, tempDir } from "./lib.mjs";
import path from "node:path";
export { L, raw, commitOn };
export async function start(schema, seed) {
  const f = path.join(tempDir(), "m.db");
  await L.createDatabase(f, { schema: schema + ";" + seed });
  const ws = new L.Workspace({ defaultSourceBranch: "main" });
  await ws.attachInstance("d", f);
  return { f, ws };
}
export const read = async (ws) => L.readConflicts(ws, await ws.previewMerge({ includeRows: true }));
export const main = (f) => JSON.stringify(raw(f, "SELECT * FROM p"));
