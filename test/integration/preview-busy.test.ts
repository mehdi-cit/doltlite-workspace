// A preview takes the same write locks as the merge (GUIDE 6 "How long a preview blocks others"). When another connection holds a
// file for longer than busyTimeoutMs, the application gets an error it can catch, recognize and repeat; nothing has changed.
import { describe, it, expect } from "../support/t.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { onCleanup } from "../support/tmp.js";
import { WorkspaceOperationError } from "../../src/errors.js";
import { Workspace } from "../../src/workspace.js";

/** A workspace with one saved change in each of two files. */
async function twoFiles(busyTimeoutMs: number): Promise<{ ws: Workspace; files: string[] }> {
  const files = [fixture({ noBranch: true }).file, fixture({ noBranch: true }).file];
  const ws = new Workspace({ defaultSourceBranch: "main", busyTimeoutMs });
  onCleanup(() => ws.destroy({ discard: true }));
  for (const [i, file] of files.entries()) {
    await ws.attachInstance(`f${i}`, file);
    await ws.executeInstance(`f${i}`, "UPDATE t SET v = 'mine' WHERE id = 1");
  }
  await ws.saveWork("mine");
  return { ws, files };
}

/** Holds the write lock of a file, like another process in the middle of a write, until the returned function is called. */
function hold(file: string): () => void {
  const peer = openDb(file, "main");
  peer.exec("BEGIN IMMEDIATE");
  let held = true;
  const release = () => { if (held) { held = false; peer.exec("ROLLBACK"); peer.close(); } };
  onCleanup(release);
  return release;
}

const isBusy = (error: unknown) => error instanceof WorkspaceOperationError && error.outcomes.some((o) => o.error?.retryable);

describe("a preview while another connection holds a file", () => {
  for (const call of ["previewMerge", "previewSync"] as const) {
    it(`${call} fails with an error marked retryable that names the file, changes nothing, and works when repeated`, async () => {
      const { ws, files } = await twoFiles(100);
      const release = hold(files[1]!);
      const error = await ws[call]().then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(WorkspaceOperationError);
      const failed = (error as WorkspaceOperationError).outcomes.filter((o) => o.status === "failed");
      expect(failed.map((o) => [o.instanceId, o.error?.retryable])).toEqual([["f1", true]]);
      expect((error as WorkspaceOperationError).partial).toBe(false);

      // the locks already taken are free again: the other file can be written at once
      hold(files[0]!)();

      release();
      expect((await ws[call]()).clean).toBe(true);
      await ws.mergeBack();
    });
  }

  it("a loop that repeats only retryable errors, as in the guide, gets the preview once the other one is done", async () => {
    const { ws, files } = await twoFiles(50);
    const release = hold(files[0]!);
    let refused = 0;
    for (;;) {
      try {
        expect((await ws.previewMerge()).clean).toBe(true);
        break;
      } catch (error) {
        if (!isBusy(error)) throw error;
        if (++refused === 2) release(); // the other one finishes after two refusals: no clock involved
      }
    }
    expect(refused).toBe(2);
  });

  it("waits, and succeeds without an error, when the other one is done within busyTimeoutMs", async () => {
    const { ws, files } = await twoFiles(15_000);
    const release = hold(files[0]!);
    const preview = ws.previewMerge();
    setTimeout(release, 50);
    expect((await preview).clean).toBe(true);
  });
});
