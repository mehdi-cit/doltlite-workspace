import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import * as inspect from "../support/inspect.js";
import { createDatabase } from "../../src/create-database.js";
import { doltliteAdapter } from "../../src/adapter/doltlite-adapter.js";
import { DoltLiteInstance } from "../../src/instance.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

const SCHEMA = "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO notes VALUES (1, 'first note');";

const newWs = () => {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main" });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
};

/** Everything in a folder, sidecars included. */
const listing = (dir: string) => fs.readdirSync(dir).sort();

describe("createDatabase: the happy path", () => {
  it("creates a database with the schema committed, so a workspace attached to it sees the tables in its sandbox", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "notes.db");
    const created = await createDatabase(file, { schema: SCHEMA });
    expect(created).toBe(fs.realpathSync.native(file));
    expect(inspect.rows(created, "main", "SELECT id, body FROM notes")).toEqual([{ id: 1, body: "first note" }]);
    expect(inspect.rows(created, "main", "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: "Initial schema" }]);
    expect(inspect.isDirty(created, "main")).toBe(false); // everything is committed

    const ws = newWs();
    await ws.attachInstance("notes", created);
    expect((await ws.status())[0]?.sourceDirty).toBe(false);
    expect(await ws.queryInstance("notes", "SELECT body FROM notes")).toEqual([{ body: "first note" }]);
    await ws.executeInstance("notes", "INSERT INTO notes VALUES (2, 'second note')");
    await ws.saveWork("add a note");
    await ws.mergeBack();
    expect(inspect.rows(created, "main", "SELECT count(*) AS c FROM notes")).toEqual([{ c: 2 }]);
  });

  it("without a schema it still creates a database a workspace can attach to (the empty database already has a main branch and a first commit)", async () => {
    const dir = makeTempDir();
    const created = await createDatabase(path.join(dir, "empty.db"));
    expect(inspect.branches(created).map((b) => b.name)).toEqual(["main"]);
    expect(inspect.rows(created, "main", "SELECT message FROM dolt_log LIMIT 1")).toEqual([{ message: "Create database" }]);
    const ws = newWs();
    await ws.attachInstance("empty", created);
    expect((await ws.status())[0]?.sourceDirty).toBe(false); // without the first commit a fresh file looks dirty from other branches
    await ws.executeInstance("empty", "CREATE TABLE later(a INTEGER PRIMARY KEY)");
    await ws.saveWork("schema added through the workspace");
    await ws.mergeBack();
    expect(inspect.rows(created, "main", "SELECT name FROM sqlite_master WHERE name = 'later'")).toEqual([{ name: "later" }]);
  });

  it("uses the commit message and committer you give", async () => {
    const dir = makeTempDir();
    const created = await createDatabase(path.join(dir, "c.db"), { schema: SCHEMA, commitMessage: "notes schema v1", committer: { name: "Setup Script", email: "setup@example.invalid" } });
    expect(inspect.rows(created, "main", "SELECT message, committer, email FROM dolt_log LIMIT 1")).toEqual([{ message: "notes schema v1", committer: "Setup Script", email: "setup@example.invalid" }]);
  });

  it("leaves no temporary or lock files behind, only the database itself", async () => {
    const dir = makeTempDir();
    await createDatabase(path.join(dir, "clean.db"), { schema: SCHEMA });
    expect(listing(dir)).toEqual(["clean.db"]);
  });

  it("works with a relative path, and with a folder name containing spaces and '@'", async () => {
    const base = makeTempDir();
    const dir = path.join(base, "my apps @v2");
    fs.mkdirSync(dir);
    const abs = await createDatabase(path.join(dir, "we@ird name.db"), { schema: SCHEMA });
    expect(inspect.rows(abs, "main", "SELECT count(*) AS c FROM notes")).toEqual([{ c: 1 }]);
    const rel = path.relative(process.cwd(), path.join(base, "relative.db"));
    expect(await createDatabase(rel, { schema: SCHEMA })).toBe(fs.realpathSync.native(path.join(base, "relative.db")));
  });

  it("the result is an ordinary DoltLite database: a standalone instance opens it and so does a workspace", async () => {
    const dir = makeTempDir();
    const created = await createDatabase(path.join(dir, "std.db"), { schema: SCHEMA });
    const inst = new DoltLiteInstance(created, doltliteAdapter, { branch: "main" });
    onCleanup(() => inst.close());
    expect(await inst.query("SELECT doltlite_engine() AS e")).toEqual([{ e: "prolly" }]);
    expect(await inst.currentBranch()).toBe("main");
  });

  it("an empty or whitespace schema creates the database without a schema commit", async () => {
    const dir = makeTempDir();
    const created = await createDatabase(path.join(dir, "ws.db"), { schema: "  \n " });
    expect(inspect.rows(created, "main", "SELECT count(*) AS c FROM sqlite_master WHERE name = 'notes'")).toEqual([{ c: 0 }]);
  });
});

describe("createDatabase: refusals", () => {
  it("never overwrites: an existing file is FILE_EXISTS and stays untouched", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "keep.db");
    const created = await createDatabase(file, { schema: SCHEMA });
    const head = inspect.branchHead(created, "main");
    const err = await thrown<LibraryError>(createDatabase(file, { schema: "CREATE TABLE other(a)" }));
    expect(err.code).toBe("FILE_EXISTS");
    expect(inspect.branchHead(created, "main")).toBe(head);
    expect(inspect.rows(created, "main", "SELECT count(*) AS c FROM sqlite_master WHERE name = 'other'")).toEqual([{ c: 0 }]);
    // not even a file that is not a database is overwritten
    const other = path.join(dir, "text.db");
    fs.writeFileSync(other, "not a database");
    expect((await thrown<LibraryError>(createDatabase(other))).code).toBe("FILE_EXISTS");
    expect(fs.readFileSync(other, "utf8")).toBe("not a database");
  });

  it("refuses a missing folder (it does not create folders), file: URIs, in-memory names and non-strings", async () => {
    const dir = makeTempDir();
    const code = async (p: unknown) => (await thrown<LibraryError>(createDatabase(p as string))).code;
    expect(await code(path.join(dir, "no", "such", "folder", "x.db"))).toBe("INVALID_ARGUMENT");
    expect(fs.existsSync(path.join(dir, "no"))).toBe(false);
    expect(await code(`file:${path.join(dir, "x.db")}`)).toBe("INVALID_ARGUMENT");
    expect(await code(":memory:")).toBe("UNSUPPORTED_DATABASE");
    expect(await code("")).toBe("UNSUPPORTED_DATABASE");
    expect(await code(42)).toBe("INVALID_ARGUMENT");
    expect(await code(dir)).toBe("INVALID_ARGUMENT"); // a folder is in the way: not a file path (ISSUE A-5)
    expect(listing(dir)).toEqual([]);
  });

  it("validates its options before touching the disk", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "v.db");
    for (const options of [{ schema: 5 }, { commitMessage: "  " }, { commitMessage: 5 }, { committer: { name: "" } }]) {
      expect((await thrown<LibraryError>(createDatabase(file, options as never))).code).toBe("INVALID_ARGUMENT");
    }
    expect(listing(dir)).toEqual([]);
  });

  it("a schema that fails leaves nothing behind: no database, no temporary file, no lock file; the raw error is passed through", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "bad.db");
    const err = await thrown<Error & { errcode?: number }>(createDatabase(file, { schema: "CREATE TABLE ok(a); CREATE TABLE ok(b);" }));
    expect(err.message).toContain("table ok already exists");
    expect(err.errcode).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(listing(dir)).toEqual([]);
    // the same name works afterwards
    await createDatabase(file, { schema: "CREATE TABLE ok(a)" });
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe("createDatabase: concurrency", () => {
  it("two creators for the same path at the same time: exactly one wins, the other gets FILE_EXISTS, and the winner's database is intact", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "race.db");
    const results = await Promise.allSettled([createDatabase(file, { schema: "CREATE TABLE a(x)" }), createDatabase(file, { schema: "CREATE TABLE b(x)" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as LibraryError).code).toBe("FILE_EXISTS");
    expect(listing(dir)).toEqual(["race.db"]);
    const tables = inspect.rows(file, "main", "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('a','b')");
    expect(tables).toHaveLength(1);
  });

  it("creates several databases in parallel and attaches them all to one workspace", async () => {
    const dir = makeTempDir();
    const files = await Promise.all(["one", "two", "three"].map((n) => createDatabase(path.join(dir, `${n}.db`), { schema: `CREATE TABLE ${n}_items(id INTEGER PRIMARY KEY)` })));
    const ws = newWs();
    for (const [i, f] of files.entries()) await ws.attachInstance(`db${i}`, f);
    expect((await ws.listInstances()).map((x) => x.id)).toEqual(["db0", "db1", "db2"]);
  });
});

describe("a hand-made database that was never committed (why createDatabase always commits)", () => {
  it("looks dirty from a workspace (so mergeBack would refuse with SOURCE_DIRTY) until it gets its first commit", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "raw.db");
    const { DatabaseSync } = await import("../support/driver.js");
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE t(id INTEGER PRIMARY KEY)"); // created by hand, never committed
    raw.close();
    const ws = newWs();
    await ws.attachInstance("raw", file);
    expect((await ws.status())[0]?.sourceDirty).toBe(true);
    // committing it once (what createDatabase does) settles that
    const fix = new DatabaseSync(`${file}@main`);
    fix.prepare("SELECT dolt_commit('-A', '--allow-empty', '-m', 'first commit')").get();
    fix.close();
    expect((await ws.status())[0]?.sourceDirty).toBe(false);
  });
});
