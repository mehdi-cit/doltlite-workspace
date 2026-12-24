// Which branch a sandbox was copied from, stored in the database file itself as one tag per sandbox. DoltLite records no such thing,
// and it cannot be worked out from the history (every branch shares commits). A tag belongs to the file, not to a branch: it
// never makes a branch dirty, never merges, and survives dolt_gc.
import type { Conn } from "./connection.js";

export const SOURCE_TAG_PREFIX = "doltlite-workspace/source/";

/** The message of a record: {"v":1,"sources":["main"]}. Anything else (another tool's tag) counts as "no record". */
function parseSources(message: unknown): string[] | undefined {
  try {
    const value = JSON.parse(String(message)) as { v?: unknown; sources?: unknown } | null;
    if (value === null || value.v !== 1 || !Array.isArray(value.sources) || value.sources.length === 0) return undefined;
    return value.sources.every((s) => typeof s === "string") ? (value.sources as string[]) : undefined;
  } catch {
    return undefined; // not JSON: not a record of ours, so the sandbox's source is unknown
  }
}

/** Every recorded sandbox of the file and its source branches. A record whose branch is gone may be in it: check the branch too. */
export async function readSandboxSources(conn: Conn): Promise<Map<string, string[]>> {
  const rows = await conn.all("SELECT tag_name, message FROM dolt_tags WHERE substr(tag_name, 1, ?) = ?", [SOURCE_TAG_PREFIX.length, SOURCE_TAG_PREFIX]);
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const sources = parseSources(r.message);
    if (sources !== undefined) out.set(String(r.tag_name).slice(SOURCE_TAG_PREFIX.length), sources);
  }
  return out;
}

/** Remove the record of a sandbox; false when there was none. Call it with the file's write mutex held. */
export async function forgetSandboxSource(conn: Conn, sandbox: string): Promise<boolean> {
  const tag = SOURCE_TAG_PREFIX + sandbox;
  if (Number(await conn.scalar("SELECT count(*) FROM dolt_tags WHERE tag_name = ?", [tag])) === 0) return false;
  await conn.scalar("SELECT dolt_tag('-d', ?)", [tag]);
  return true;
}

/**
 * Write (or replace) the record of a sandbox; the tag points at the head of `at` (before the sandbox exists: its source).
 * Call it inside BEGIN IMMEDIATE with the file's write mutex held.
 */
export async function recordSandboxSource(conn: Conn, sandbox: string, sources: readonly string[], at: string = sandbox): Promise<void> {
  await forgetSandboxSource(conn, sandbox);
  const head = await conn.scalar("SELECT hash FROM dolt_branches WHERE name = ?", [at]);
  if (head === undefined) throw new Error("start point not found"); // the branch was deleted or renamed since the caller looked
  await conn.scalar("SELECT dolt_tag(?, ?, '-m', ?)", [SOURCE_TAG_PREFIX + sandbox, head, JSON.stringify({ v: 1, sources })]);
}
