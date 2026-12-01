// ISSUE A-5: opening "<file>@<branch>" on a file that is not a DoltLite database used to create a stray empty database literally
// named "<file>@<branch>" next to it, and the call then "succeeded" on that stray file. Every branch open now checks the file first.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { createStockSqliteDb } from "../support/fixtures-stock.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { LibraryError } from "../../src/errors.js";
import { compactDatabase, deleteSandboxes, listSandboxes } from "../../src/maintenance.js";
import { Workspace } from "../../src/workspace.js";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return "none"; } catch (e) { return e instanceof LibraryError ? e.code : `native:${(e as Error).message}`; }
}

function textFile(): { dir: string; file: string } {
  const dir = makeTempDir();
  const file = path.join(dir, "products.db");
  fs.writeFileSync(file, "this is not a database, just some text that is long enough to have a header\n".repeat(20));
  return { dir, file };
}

describe("files that are not DoltLite databases", () => {
  for (const [label, make] of [
    ["a text file", textFile],
    ["a stock SQLite file", () => { const dir = makeTempDir(); return { dir, file: createStockSqliteDb(dir, "products.db") }; }]
  ] as const) {
    it(`${label}: every entry point refuses with NOT_A_DOLTLITE_DATABASE and creates no stray file`, async () => {
      const { dir, file } = make();
      const before = fs.readdirSync(dir).sort();

      expect(await codeOf(listSandboxes(file))).toBe("NOT_A_DOLTLITE_DATABASE");
      expect(await codeOf(deleteSandboxes(file, ["ws-x"]))).toBe("NOT_A_DOLTLITE_DATABASE");
      const standalone = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
      expect(await codeOf(standalone.query("SELECT 1"))).toBe("NOT_A_DOLTLITE_DATABASE");
      await standalone.close();
      // connections WITHOUT a branch give the same classification (they never create a file, but used to surface the raw
      // driver error, or for a stock SQLite file, no error at all)
      const bare = new DoltLiteInstance(file, doltliteAdapter);
      expect(await codeOf(bare.query("SELECT 1"))).toBe("NOT_A_DOLTLITE_DATABASE");
      await bare.close();
      expect(await codeOf(compactDatabase(file))).toBe("NOT_A_DOLTLITE_DATABASE");
      const ws = new Workspace({ defaultSourceBranch: "main" });
      expect(await codeOf(ws.attachInstance("p", file))).toBe("NOT_A_DOLTLITE_DATABASE");

      expect(fs.readdirSync(dir).sort()).toEqual(before);   // no "products.db@main", no lock sidecar for it
    });
  }
});
