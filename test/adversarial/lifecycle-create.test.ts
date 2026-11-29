// L5: createDatabase racing itself across processes, and on paths that already hold something.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import * as inspect from "../support/inspect.js";
import { createDatabase } from "../../src/create-database.js";
import { assertFreshBuild } from "./support-unmanaged.js";

assertFreshBuild(); // the child-process probes run dist/

const WORKER = path.resolve(import.meta.dirname, "support-worker.mjs");

function creator(target: string, name: string, startAt: number): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify({ action: "create", target, name, startAt, files: [] })], { stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    readline.createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
    child.once("exit", () => resolve(lines.find((l) => l.startsWith("DONE") || l.startsWith("ERROR")) ?? "no result"));
  });
}

describe("L5 createDatabase races", () => {
  it("6 processes create the same file at the same moment (x3): exactly one wins, the rest get FILE_EXISTS, the file is intact", async () => {
    for (let round = 0; round < 3; round++) {
      const dir = makeTempDir();
      const target = path.join(dir, "race.db");
      const startAt = Date.now() + 1500;
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => creator(target, `p${i}`, startAt)));
      const winners = results.filter((r) => r === "DONE created");
      const losers = results.filter((r) => r !== "DONE created");
      expect(winners).toHaveLength(1);
      for (const l of losers) expect(l).toContain('"code":"FILE_EXISTS"');
      expect(inspect.rows(target, "main", "SELECT count(*) AS n FROM who")).toEqual([{ n: 1 }]);
      // no temp files or orphan sidecars left except the target's own lock sidecar
      const left = fs.readdirSync(dir).filter((f) => f !== "race.db" && f !== ".race.db-lock");
      expect(left).toEqual([]);
    }
  });

  it("refuses an existing stock file, an empty file and a directory without touching them", async () => {
    const dir = makeTempDir();
    const empty = path.join(dir, "empty.db");
    fs.writeFileSync(empty, "");
    await expect(createDatabase(empty)).rejects.toMatchObject({ code: "FILE_EXISTS" });
    expect(fs.statSync(empty).size).toBe(0);
    fs.mkdirSync(path.join(dir, "sub.db"));
    await expect(createDatabase(path.join(dir, "sub.db"))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" }); // ISSUE A-5: a folder, not "already exists"
    await expect(createDatabase(path.join(dir, "missing", "x.db"))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("a bad schema leaves nothing behind", async () => {
    const dir = makeTempDir();
    const target = path.join(dir, "bad.db");
    await expect(createDatabase(target, { schema: "CREATE TABLE x(; nonsense" })).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
