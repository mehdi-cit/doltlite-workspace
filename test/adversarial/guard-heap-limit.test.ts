// FIXED G-1 (docs/ISSUES-FOUND.md). Kept in its own file: vitest runs each file in its own process (pool: forks), so if the
// guard ever lets this pragma through again, only this file's process is poisoned.
import { describe, it, expect } from "../support/t.js";
import { Workspace } from "../../src/workspace.js";
import { unmanagedDb } from "./support-unmanaged.js";

async function message(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return "no error"; } catch (e) { return (e as Error).message; }
}

describe("guard: process-wide pragmas", () => {
  it("FIXED G-1: PRAGMA hard_heap_limit from the agent view is refused; other workspaces keep working", async () => {
    const third = unmanagedDb(); // created before the poison
    const agentWs = new Workspace({ busyTimeoutMs: 300, defaultSourceBranch: "main" });
    const otherWs = new Workspace({ busyTimeoutMs: 300, defaultSourceBranch: "main" });
    await agentWs.attachInstance("a", unmanagedDb());
    await otherWs.attachInstance("b", unmanagedDb());
    expect(await message(() => agentWs.agentView().executeInstance("a", "PRAGMA hard_heap_limit = 100000"))).toContain("not allowed in a workspace");
    expect(await message(() => agentWs.agentView().executeInstance("a", "PRAGMA soft_heap_limit = 1"))).toContain("not allowed in a workspace");
    expect(await message(() => otherWs.queryInstance("b", "SELECT count(*) FROM t"))).toBe("no error"); // another workspace, another file
    const third2 = new Workspace({ defaultSourceBranch: "main" });
    expect(await message(() => third2.attachInstance("c", third))).toBe("no error");
    for (const w of [agentWs, otherWs, third2]) await w.destroy({ discard: true });
  });
});
