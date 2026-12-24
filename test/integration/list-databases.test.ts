// R1: listDatabases.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { openDb } from "../support/driver.js";
import { LibraryError, Workspace, createDatabase, doltliteAdapter, listDatabases } from "../../src/index.js";

const snapshot = (dir: string) => fs.readdirSync(dir).map((n) => { const s = fs.statSync(path.join(dir, n)); return [n, s.size, s.mtimeMs]; });

describe("listDatabases", () => {
  it("returns every database and nothing else, keeps damaged files apart, and changes nothing", async () => {
    const dir = makeTempDir();
    const good = await createDatabase(path.join(dir, "good.db"), { schema: "CREATE TABLE t(id INTEGER PRIMARY KEY)" });
    fs.copyFileSync(good, path.join(dir, "no-extension"));
    fs.copyFileSync(good, path.join(dir, "half.db.creating-0a1b2c3d"));
    fs.writeFileSync(path.join(dir, "notes.txt"), "hello");
    fs.writeFileSync(path.join(dir, "empty.db"), "");
    fs.writeFileSync(path.join(dir, "stock.db"), Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(4080)]));
    const bytes = fs.readFileSync(good);
    fs.writeFileSync(path.join(dir, "cut.db"), bytes.subarray(0, 200));
    fs.writeFileSync(path.join(dir, "garbage.db"), Buffer.concat([bytes.subarray(0, 16), Buffer.alloc(bytes.length - 16, 0xff)]));
    fs.mkdirSync(path.join(dir, "sub"));
    fs.copyFileSync(good, path.join(dir, "sub", "deeper.db"));
    const before = snapshot(dir);
    const { databases, problems } = await listDatabases(dir);
    expect(snapshot(dir)).toEqual(before);
    expect(databases).toEqual([{ name: "good.db", path: good }, { name: "no-extension", path: path.join(dir, "no-extension") }]);
    expect(problems.map((p) => [p.name, p.code])).toEqual([["cut.db", "NOT_A_DOLTLITE_DATABASE"], ["garbage.db", "NOT_A_DOLTLITE_DATABASE"]]);
    for (const p of problems) expect(p.message).not.toContain(dir);
  });

  it("finds a database that is attached and locked by a writer, not its lock file", async () => {
    const dir = makeTempDir();
    const file = await createDatabase(path.join(dir, "busy.db"));
    const ws = new Workspace({ defaultSourceBranch: "main" });
    onCleanup(async () => { await ws.destroy({ discard: true }); });
    await ws.attachInstance("a", file);
    const peer = openDb(file, "main");
    try {
      peer.exec("BEGIN IMMEDIATE");
      expect(fs.readdirSync(dir)).toContain(".busy.db-lock");
      expect(await listDatabases(dir)).toEqual({ databases: [{ name: "busy.db", path: file }], problems: [] });
      peer.exec("ROLLBACK");
    } finally {
      peer.close();
    }
  });

  it("an empty folder is an empty list; a missing folder or a file is a coded error without a path", async () => {
    const dir = makeTempDir();
    expect(await listDatabases(dir)).toEqual({ databases: [], problems: [] });
    const fail = (p: string) => listDatabases(p).then(() => undefined, (e: unknown) => e as LibraryError);
    const missing = await fail(path.join(dir, "nope"));
    expect(missing?.code).toBe("FOLDER_NOT_FOUND");
    expect(missing?.message).not.toContain(dir);
    fs.writeFileSync(path.join(dir, "f.txt"), "x");
    expect((await fail(path.join(dir, "f.txt")))?.code).toBe("INVALID_ARGUMENT");
    expect((await fail(""))?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("listDatabases when DoltLite cannot open a file", () => {
  it("does not call a healthy file damaged: FILE_UNREADABLE, without a path, and the others are still listed", async () => {
    const dir = makeTempDir();
    for (const n of ["a.db", "b.db"]) await createDatabase(path.join(dir, n));
    let opens = 0; // the first open is the one of a.db; its path does not tell, because on Linux and macOS a file is opened through a second name
    const failing = { ...doltliteAdapter, open: (target: string, o?: { readOnly?: boolean }) => { if (++opens === 1) throw Object.assign(new Error("unable to open database file"), { errcode: 14 }); return doltliteAdapter.open(target, o); } };
    const { databases, problems } = await listDatabases(dir, failing);
    expect(databases.map((d) => d.name)).toEqual(["b.db"]);
    expect(problems.map((p) => [p.name, p.code])).toEqual([["a.db", "FILE_UNREADABLE"]]);
    expect(problems[0]?.message).not.toContain(dir);
  });
});
