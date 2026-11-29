// FIXED M-1 (docs/ISSUES-FOUND.md). Own file: if the deadlock ever comes back, the workspace can never be cleaned up.
import { describe, it, expect } from "../support/t.js";
import { Workspace } from "../../src/workspace.js";
import { unmanagedDb } from "./support-unmanaged.js";

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | "TIMEOUT"> {
  return Promise.race([p, new Promise<"TIMEOUT">((resolve) => setTimeout(() => resolve("TIMEOUT"), ms))]);
}
async function outcome(p: Promise<unknown>): Promise<string> {
  try { await p; return "ok"; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; }
}

describe("merge: validate hook", () => {
  it("FIXED M-1: a validate hook that calls back into the workspace fails fast, and the file is unlocked afterwards", async () => {
    const ws = new Workspace({ busyTimeoutMs: 300, defaultSourceBranch: "main" });
    await ws.attachInstance("a", unmanagedDb());
    await ws.executeInstance("a", "INSERT INTO t VALUES (9,'x')");
    await ws.saveWork("s");
    for (const reenter of [() => ws.executeInstance("a", "INSERT INTO t VALUES (10,'y')"), () => ws.saveWork("inner"), () => ws.previewMerge(), () => ws.mergeBack(), () => ws.destroy({ discard: true })]) {
      const result = await withTimeout(outcome(ws.mergeBack({ validate: async () => { await reenter(); return []; } })), 3000);
      expect(result).toMatch(/^INVALID_ARGUMENT: .*validate hook/);
    }
    // reads through the workspace and the view still work inside validate
    expect(await withTimeout(outcome(ws.mergeBack({ validate: async (view) => { await ws.queryInstance("a", "SELECT 1"); await view.query("a", "SELECT 1"); return []; } })), 3000)).toBe("ok");
    expect(await withTimeout(outcome(ws.saveWork("again")), 1000)).toBe("ok"); // nothing stayed locked
    await ws.destroy({ discard: true });
  });
});
