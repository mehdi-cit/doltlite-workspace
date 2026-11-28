import { spawnSync } from "node:child_process";
import path from "node:path";
import { binPath } from "./driver.js";

/** Create a stock SQLite file (engine "orig") with the bundled CLI. Returns the path. */
export function createStockSqliteDb(dir: string, name: string): string {
  const file = path.join(dir, name);
  const uri = "file:" + file.split(path.sep).join("/") + "?doltlite_engine=sqlite";
  const r = spawnSync(binPath(), [uri], {
    input: "CREATE TABLE s(id INTEGER PRIMARY KEY); INSERT INTO s VALUES (1);\n",
    encoding: "utf8"
  });
  if (r.status !== 0) throw new Error(`doltlite CLI failed: ${r.stderr}`);
  return file;
}
