import fs from "node:fs";
import path from "node:path";

const runtime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined" ? "bun" : "node";
const dir = path.resolve(import.meta.dirname, "..", "..", "docs", "probe-observations");

/** Record what a probe observed, one JSON file per probe and runtime (overwritten on each run). */
export function observe(id: string, data: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.${runtime}.json`);
  let cur: Record<string, unknown> = {};
  try { cur = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>; } catch { /* first write */ }
  fs.writeFileSync(file, JSON.stringify({ ...cur, ...data }, null, 2));
}
