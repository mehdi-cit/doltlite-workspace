import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "..", "..", "docs", "probe-observations");

/** Record what a probe observed, one JSON file per probe (keys are merged on each run). */
export function observe(id: string, data: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.node.json`);
  let cur: Record<string, unknown> = {};
  try { cur = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>; } catch { /* first write */ }
  fs.writeFileSync(file, JSON.stringify({ ...cur, ...data }, null, 2));
}
