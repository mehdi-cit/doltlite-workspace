// ISSUE E-3: library error messages never contain an absolute path (apps show messages to end users). The file is named by
// its base name only; the full path is in `error.path`, which `toJSON()` leaves out.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { createStockSqliteDb } from "../support/fixtures-stock.js";
import { Workspace } from "../../src/workspace.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError } from "../../src/errors.js";
import { createDatabase } from "../../src/create-database.js";
import { deleteSandboxes, listSandboxes } from "../../src/maintenance.js";

async function caught(p: Promise<unknown>): Promise<LibraryError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LibraryError) return e;
    throw new Error(`expected a LibraryError, got ${(e as Error).message}`);
  }
  throw new Error("expected a LibraryError, but the call succeeded");
}

function newWs(options: ConstructorParameters<typeof Workspace>[0] = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* nothing attached */ } });
  return ws;
}

/** The message names the file, never its folder; `path` holds the full path; JSON has no path. */
function expectPathFree(e: LibraryError, code: string, dir: string, file: string): void {
  expect(e.code).toBe(code);
  const real = fs.realpathSync.native(dir);
  for (const p of [dir, real, dir.replace(/\\/g, "/"), real.replace(/\\/g, "/")]) {
    expect(e.message.includes(p), `${code} message contains the path: ${e.message}`).toBe(false);
  }
  expect(e.message).toContain(path.basename(file));
  expect(typeof e.path === "string" && path.isAbsolute(e.path), `${code}: error.path is ${String(e.path)}`).toBe(true);
  const json = JSON.stringify(e);
  expect(json.includes(path.basename(real)) && json.includes(real.replace(/\\/g, "\\\\")), `${code}: toJSON leaks the path: ${json}`).toBe(false);
  expect(JSON.parse(json).path).toBeUndefined();
}

describe("library error messages never contain an absolute path", () => {
  it("attach: missing file, folder, empty file, text file, stock SQLite file", async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "missing.db");
    expectPathFree(await caught(newWs().attachInstance("p", missing)), "FILE_NOT_FOUND", dir, missing);

    const folder = path.join(dir, "folder.db");
    fs.mkdirSync(folder);
    expectPathFree(await caught(newWs().attachInstance("p", folder)), "INVALID_ARGUMENT", dir, folder);

    const empty = path.join(dir, "empty.db");
    fs.writeFileSync(empty, "");
    expectPathFree(await caught(newWs().attachInstance("p", empty)), "NOT_A_DOLTLITE_DATABASE", dir, empty);

    const text = path.join(dir, "text.db");
    fs.writeFileSync(text, "this is not a database, just some text that is long enough to have a header\n".repeat(20));
    expectPathFree(await caught(newWs().attachInstance("p", text)), "NOT_A_DOLTLITE_DATABASE", dir, text);

    const stock = createStockSqliteDb(dir, "stock.db");
    expectPathFree(await caught(newWs().attachInstance("p", stock)), "NOT_A_DOLTLITE_DATABASE", dir, stock);
  });

  it("attach: missing source branch, sandbox exists, sandbox missing, the same file twice", async () => {
    const { dir, file } = fixture({ noBranch: true });
    expectPathFree(await caught(newWs().attachInstance("p", file, { sourceBranch: "nope" })), "SOURCE_BRANCH_MISSING", dir, file);

    const first = newWs({ sandboxBranchName: "ws-paths1" });
    await first.attachInstance("p", file);
    expectPathFree(await caught(newWs({ sandboxBranchName: "ws-paths1" }).attachInstance("p", file)), "SANDBOX_EXISTS", dir, file);
    expectPathFree(await caught(newWs({ sandboxBranchName: "ws-paths2" }).attachInstance("p", file, { resume: true })), "SANDBOX_MISSING", dir, file);
    expectPathFree(await caught(first.attachInstance("q", file)), "INVALID_ARGUMENT", dir, file);
  });

  it("createDatabase, listSandboxes, deleteSandboxes and a standalone branch connection", async () => {
    const dir = makeTempDir();
    const inMissingFolder = path.join(dir, "no-such-folder", "x.db");
    expectPathFree(await caught(createDatabase(inMissingFolder)), "INVALID_ARGUMENT", dir, inMissingFolder);

    const made = path.join(dir, "made.db");
    await createDatabase(made);
    expectPathFree(await caught(createDatabase(made)), "FILE_EXISTS", dir, made);

    const folder = path.join(dir, "a-folder.db");
    fs.mkdirSync(folder);
    expectPathFree(await caught(createDatabase(folder)), "INVALID_ARGUMENT", dir, folder);

    const text = path.join(dir, "text.db");
    fs.writeFileSync(text, "not a database ".repeat(50));
    expectPathFree(await caught(listSandboxes(text)), "NOT_A_DOLTLITE_DATABASE", dir, text);
    expectPathFree(await caught(deleteSandboxes(text, ["ws-x"])), "NOT_A_DOLTLITE_DATABASE", dir, text);
    const standalone = new DoltLiteInstance(text, doltliteAdapter, { branch: "main" });
    expectPathFree(await caught(standalone.query("SELECT 1")), "NOT_A_DOLTLITE_DATABASE", dir, text);
    await standalone.close();
  });

  it("an error without a file has no path", async () => {
    const e = await caught(newWs().attachInstance("p", ""));
    expect(e.path).toBeUndefined();
  });
});
