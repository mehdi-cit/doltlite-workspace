// The simulated colleague of burst 1: a standalone connection that commits on main, like another process would (GUIDE 11).
// Burst 2 is a second Workspace in the same process: see colleague.ts.
import { DoltLiteInstance, doltliteAdapter } from "doltlite-workspace";
import type { DbId, Files } from "./databases.ts";
import type { Out } from "./conflicts.ts";

export const PEER = { name: "Peer", email: "peer@example.invalid" } as const;

export async function edit(file: string, statements: readonly string[], commitMessage: string | null): Promise<string | null> {
  const peer = new DoltLiteInstance(file, doltliteAdapter, { branch: "main", committer: PEER });
  try {
    for (const sql of statements) await peer.execute(sql);
    if (commitMessage === null) return null;   // left uncommitted on purpose: the file keeps the edits
    await peer.add();
    return await peer.commit(commitMessage);
  } finally {
    await peer.close();
  }
}

export interface PeerLog { burst: 1; db: DbId; commit: string | null; message: string }

export class Peer {
  files: Files;
  out: Out;
  log: PeerLog[] = [];
  constructor(files: Files, out: Out) {
    this.files = files;
    this.out = out;
  }

  /** Burst 1: C1 to C6, C8 committed; C9 left uncommitted on partners.db until finish() is called. */
  async burst1(): Promise<void> {
    await this.commit(1, "inventory", [
      "UPDATE items SET unit_cost_cents = 1100, name = 'Item 10 zinc' WHERE id = 10",                                   // C1
      "UPDATE items SET unit_cost_cents = 1180 WHERE id = 11",                                                          // C2
      "UPDATE items SET name = 'Item 12 v2' WHERE id = 12",                                                             // C4
      "INSERT INTO items(id, sku, name, unit_cost_cents) VALUES (900, 'sku-000900', 'Peer gadget', 4200)",              // C5
      "UPDATE stock SET on_hand = 99 WHERE warehouse_id = 'wh-south' AND item_id = 30",                                 // C6
      "INSERT INTO item_tags(item_id, tag_id) VALUES (20, 1)",                                                          // C6
      "UPDATE stock SET on_hand = 45 WHERE warehouse_id = 'wh-north' AND item_id = 1"                                   // C8
    ], "peer: burst 1 (items, stock, tags)");
    await this.commit(1, "purchasing", ["DELETE FROM po_lines WHERE po_id = 3 AND line_no = 2"], "peer: drop a line of order 3");   // C3
    // C9: its process "is still working": the edit is in the file but not committed
    await edit(this.files.partners, ["UPDATE suppliers SET display_name = 'Supplier 03 (peer)' WHERE id = 'sup-0003'"], null);
    this.log.push({ burst: 1, db: "partners", commit: null, message: "uncommitted rename of sup-0003" });
    this.out("PEER burst 1 done: inventory and purchasing committed on main; partners has an UNCOMMITTED edit");
  }

  /** The colleague finishes its work on partners.db (idempotent: nothing to commit the second time). */
  async finish(): Promise<boolean> {
    const peer = new DoltLiteInstance(this.files.partners, doltliteAdapter, { branch: "main", committer: PEER });
    try {
      if ((await peer.status()).length === 0) return false;
      await peer.add();
      const hash = await peer.commit("peer: rename supplier sup-0003");
      this.log.push({ burst: 1, db: "partners", commit: hash, message: "rename of sup-0003 committed" });
      this.out("PEER finished: the rename of sup-0003 is committed on main");
      return true;
    } finally {
      await peer.close();
    }
  }

  private async commit(burst: 1, db: DbId, statements: string[], message: string): Promise<void> {
    const hash = await edit(this.files[db], statements, message);
    this.log.push({ burst, db, commit: hash, message });
  }
}
