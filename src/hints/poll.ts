// Cheap polling for the hints module (spec 8): one read of dolt_branches per instance. SQLite commit hooks cannot be used,
// because ref moves (dolt_commit, dolt_branch, dolt_tag) fire none (D24).
import type { DoltLiteInstance } from "../instance.js";
import { readOnlyJob } from "../ops/readonly.js";

/**
 * A signature of the branches that matter to this instance's hints: the other workspaces' sandboxes (names starting with the
 * prefix, compared with `substr`, not LIKE, because a prefix may contain `_`) and the source branch. A changed `hash` means a new
 * commit; with `includeUncommitted`, a changed `dirty` flag means uncommitted work appeared or went away. The instance's own
 * sandbox is left out: its own edits are not news.
 */
export async function branchSignature(inst: DoltLiteInstance, prefix: string, includeUncommitted: boolean): Promise<string> {
  const o = inst.state.owner;
  if (o === undefined) return "";
  const conn = inst.connection();
  return readOnlyJob(conn, async () => {
    const rows = await conn.all(
      "SELECT name, hash, dirty, latest_commit_date FROM dolt_branches WHERE (substr(name, 1, ?) = ? AND name <> ?) OR name = ? ORDER BY name",
      [[...prefix].length, prefix, o.sandboxBranch, o.sourceBranch]
    );
    return JSON.stringify(rows.map((r) => [r.name, r.hash, includeUncommitted ? r.dirty : 0]));
  });
}
