// Workspace.close() and detachInstance(id, { keep: true }): end the connections, keep the sandboxes and their work.
import fs from "node:fs";
import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import * as inspect from "../support/inspect.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";

const names = (file: string) => inspect.branches(file).map((b) => String(b.name));

function newWs(sandboxBranchName: string): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", sandboxBranchName });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* already closed or destroyed */ } });
  return ws;
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `other:${(e as Error).message}`; }
}

describe("Workspace.close", () => {
  it("closes every connection, keeps the sandbox with saved and unsaved work, and a new workspace resumes it", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = newWs("ws-close1");
    await ws.attachInstance("p", file);
    await ws.executeInstance("p", "UPDATE t SET v = ? WHERE id = 1", ["saved"]);
    await ws.saveWork("saved edit");
    await ws.executeInstance("p", "UPDATE t SET v = ? WHERE id = 2", ["unsaved"]);

    await ws.close();
    expect(await ws.listInstances()).toEqual([]);
    expect(names(file)).toContain("ws-close1");
    // the connection is really closed: on Windows an open file cannot be renamed
    fs.renameSync(file, `${file}.moved`);
    fs.renameSync(`${file}.moved`, file);
    expect(await codeOf(ws.queryInstance("p", "SELECT 1"))).toBe("INVALID_ARGUMENT");

    const again = newWs("ws-close1");
    await again.attachInstance("p", file, { resume: true });
    const rows = (await again.queryInstance("p", "SELECT id, v FROM t ORDER BY id")) as { id: number; v: string }[];
    expect(rows).toEqual([{ id: 1, v: "saved" }, { id: 2, v: "unsaved" }]);
    const [status] = await again.status();
    expect(status?.unmergedCommits).toBe(1);
    expect(status?.uncommitted.map((u) => u.table_name)).toEqual(["t"]);
    await again.saveWork("after resume");
    await again.mergeBack();
    expect(inspect.rows(file, "main", "SELECT v FROM t ORDER BY id").map((r) => r.v)).toEqual(["saved", "unsaved"]);
  });

  it("is safe to repeat, waits for in-flight calls, and lets the same workspace attach again with resume", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = newWs("ws-close2");
    await ws.attachInstance("p", file);
    const write = ws.executeInstance("p", "INSERT INTO t VALUES (?, ?)", [3, "in flight"]);
    await Promise.all([write, ws.close()]);
    await ws.close();
    await ws.attachInstance("p", file, { resume: true });
    expect(await ws.queryInstance("p", "SELECT v FROM t WHERE id = 3")).toEqual([{ v: "in flight" }]);
  });

  it("waits for an attach that is in flight and closes it too", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = newWs("ws-close3");
    const attach = ws.attachInstance("p", file);
    await Promise.all([attach, ws.close()]);
    expect(await ws.listInstances()).toEqual([]);
    expect(names(file)).toContain("ws-close3");
  });

  it("on a workspace with nothing attached does nothing", async () => {
    await new Workspace().close();
  });
});

describe("detachInstance({ keep: true })", () => {
  it("closes one instance and keeps its sandbox; the others stay attached", async () => {
    const a = fixture({ noBranch: true, name: "a.db" }).file;
    const b = fixture({ noBranch: true, name: "b.db" }).file;
    const ws = newWs("ws-keep1");
    await ws.attachInstance("a", a);
    await ws.attachInstance("b", b);
    await ws.executeInstance("a", "UPDATE t SET v = ? WHERE id = 1", ["kept"]);
    await ws.detachInstance("a", { keep: true });
    expect((await ws.listInstances()).map((i) => i.id)).toEqual(["b"]);
    expect(names(a)).toContain("ws-keep1");
    await ws.attachInstance("a", a, { resume: true });
    expect(await ws.queryInstance("a", "SELECT v FROM t WHERE id = 1")).toEqual([{ v: "kept" }]);
  });

  it("refuses keep together with discard", async () => {
    const { file } = fixture({ noBranch: true });
    const ws = newWs("ws-keep2");
    await ws.attachInstance("p", file);
    expect(await codeOf(ws.detachInstance("p", { keep: true, discard: true }))).toBe("INVALID_ARGUMENT");
    expect((await ws.listInstances()).length).toBe(1);
  });
});
