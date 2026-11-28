import { describe, it, expect } from "../support/t.js";
import { onCleanup } from "../support/tmp.js";
import { fixture } from "../support/kit.js";
import { openDb } from "../support/driver.js";
import { Workspace } from "../../src/workspace.js";
import { LibraryError } from "../../src/errors.js";
import type { InstanceDiff, WorkspaceOptions } from "../../src/types.js";

function newWs(options: WorkspaceOptions = {}): Workspace {
  const ws = new Workspace({ busyTimeoutMs: 500, defaultSourceBranch: "main", ...options });
  onCleanup(async () => { try { await ws.destroy({ discard: true }); } catch { /* ignore */ } });
  return ws;
}

async function attached(schema?: string, seed?: string, options: WorkspaceOptions = {}) {
  const { file } = fixture({ noBranch: true, ...(schema ? { schema } : {}), ...(seed ? { seed } : {}) });
  const ws = newWs(options);
  await ws.attachInstance("a", file);
  return { ws, file };
}

async function thrown<E = Error>(p: Promise<unknown>): Promise<E> {
  try { await p; } catch (e) { return e as E; }
  throw new Error("expected the call to throw");
}

const table = (d: InstanceDiff | undefined, name: string, uncommitted = false) =>
  d?.tables.find((t) => t.name === name && (t.uncommitted ?? false) === uncommitted);

describe("diff: table level (D15)", () => {
  it("reports changed tables with their diff type and stat, and no rows unless asked", async () => {
    const { ws } = await attached("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); CREATE TABLE gone(a INTEGER PRIMARY KEY); CREATE TABLE sch(a INTEGER PRIMARY KEY); CREATE TABLE untouched(a INTEGER PRIMARY KEY);",
      "INSERT INTO t VALUES (1,'a'),(2,'b'),(3,'c'); INSERT INTO gone VALUES (1); INSERT INTO sch VALUES (1); INSERT INTO untouched VALUES (1);");
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x'),(20,'y'); UPDATE t SET v='A' WHERE id=1; DELETE FROM t WHERE id=2; DROP TABLE gone; CREATE TABLE fresh(x INTEGER PRIMARY KEY); INSERT INTO fresh VALUES (1); ALTER TABLE sch ADD COLUMN extra TEXT");
    await ws.saveWork("changes");
    const [d] = await ws.diff();
    expect(d?.instanceId).toBe("a");
    expect(d?.tables.map((t) => [t.name, t.diffType])).toEqual([["fresh", "added"], ["gone", "dropped"], ["sch", "modified"], ["t", "modified"]]);
    expect(table(d, "untouched")).toBeUndefined();
    expect(table(d, "t")?.stat).toMatchObject({ rows_added: 2, rows_deleted: 1, rows_modified: 1 });
    expect(table(d, "t")?.rows).toBeUndefined();
    expect(table(d, "t")?.patch).toBeUndefined();
    expect(table(d, "fresh")?.stat).toMatchObject({ rows_added: 1 });
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
  });

  it("has no tables for a fresh sandbox, and ignores uncommitted work unless asked", async () => {
    const { ws } = await attached();
    expect((await ws.diff())[0]?.tables).toEqual([]);
    await ws.executeInstance("a", "INSERT INTO t VALUES (5,'uncommitted')");
    expect((await ws.diff())[0]?.tables).toEqual([]);
  });

  it("three dots: a change the source got after the sandbox was created does not appear (log uses two dots)", async () => {
    const { ws, file } = await attached();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'sandbox')");
    await ws.saveWork("sandbox work");
    const peer = openDb(file, "main");
    peer.exec("INSERT INTO t VALUES (100,'source only'); CREATE TABLE source_only(a INTEGER PRIMARY KEY)");
    peer.prepare("SELECT dolt_commit('-Am','source work')").get();
    peer.close();
    const [d] = await ws.diff({ includeRows: true });
    expect(d?.tables.map((t) => t.name)).toEqual(["t"]);
    expect((table(d, "t")?.rows as { to_id: number }[]).map((r) => r.to_id)).toEqual([10]);
    const [l] = await ws.log();
    expect(l?.commits.map((c) => c.message)).toEqual(["sandbox work"]);
  });

  it("reports a table whose primary key changed as primaryKeyChanged: true, without stat or rows", async () => {
    const { ws } = await attached("CREATE TABLE rekey(a INTEGER PRIMARY KEY, b TEXT NOT NULL);", "INSERT INTO rekey VALUES (1,'x');");
    await ws.executeInstance("a", "DROP TABLE rekey; CREATE TABLE rekey(a INTEGER, b TEXT NOT NULL, PRIMARY KEY(b)); INSERT INTO rekey VALUES (1,'x')");
    await ws.saveWork("rekey");
    const [d] = await ws.diff({ includeRows: true });
    expect(d?.tables).toEqual([{ name: "rekey", diffType: "modified", primaryKeyChanged: true }]);
    const patch = await ws.diff({ format: "patch" });
    expect(patch[0]?.tables[0]).toEqual({ name: "rekey", diffType: "modified", primaryKeyChanged: true });
  });
});

describe("diff: rows, paging, filters (D15, D31)", () => {
  async function many() {
    const ctx = await attached();
    await ws2(ctx.ws);
    return ctx;
  }
  async function ws2(ws: Workspace) {
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x'),(20,'y'),(30,'z'),(40,'w'); UPDATE t SET v='A' WHERE id=1");
    await ws.saveWork("rows");
  }

  it("returns row-level changes in primary key order with JSON-encoded values", async () => {
    const { ws } = await many();
    const [d] = await ws.diff({ includeRows: true });
    const rows = table(d, "t")?.rows as Record<string, unknown>[];
    expect(rows.map((r) => [r.diff_type, r.to_id])).toEqual([["modified", 1], ["added", 10], ["added", 20], ["added", 30], ["added", 40]]);
    expect(rows[0]).toMatchObject({ from_v: "base", to_v: "A", diff_type: "modified" });
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
  });

  it("pages with limit and offset per table", async () => {
    const { ws } = await many();
    const ids = async (o: { limit?: number; offset?: number }) => ((table((await ws.diff({ includeRows: true, ...o }))[0], "t")?.rows ?? []) as { to_id: number }[]).map((r) => r.to_id);
    expect(await ids({ limit: 2 })).toEqual([1, 10]);
    expect(await ids({ limit: 2, offset: 2 })).toEqual([20, 30]);
    expect(await ids({ offset: 4 })).toEqual([40]);
    expect(await ids({ offset: 50 })).toEqual([]);
    expect(await ids({ limit: 0 })).toEqual([]);
  });

  it("filters by table name and by instance", async () => {
    const f1 = fixture({ noBranch: true, name: "one.db", schema: "CREATE TABLE t(id INTEGER PRIMARY KEY); CREATE TABLE u(id INTEGER PRIMARY KEY);", seed: "SELECT 1;" }).file;
    const f2 = fixture({ noBranch: true, name: "two.db" }).file;
    const ws = newWs();
    await ws.attachInstance("one", f1);
    await ws.attachInstance("two", f2);
    await ws.executeInstance("one", "INSERT INTO t VALUES (1); INSERT INTO u VALUES (1)");
    await ws.executeInstance("two", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("both");
    expect((await ws.diff()).map((d) => [d.instanceId, d.tables.map((t) => t.name)])).toEqual([["one", ["t", "u"]], ["two", ["t"]]]);
    expect((await ws.diff({ tables: ["u"] })).map((d) => [d.instanceId, d.tables.map((t) => t.name)])).toEqual([["one", ["u"]], ["two", []]]);
    expect((await ws.diff({ instanceId: "two" })).map((d) => d.instanceId)).toEqual(["two"]);
    expect((await thrown<LibraryError>(ws.diff({ instanceId: "nope" }))).code).toBe("INVALID_ARGUMENT");
  });

  it("covers dropped and added tables with row detail", async () => {
    const { ws } = await attached("CREATE TABLE gone(a INTEGER PRIMARY KEY);", "INSERT INTO gone VALUES (1),(2);");
    await ws.executeInstance("a", "DROP TABLE gone; CREATE TABLE fresh(x INTEGER PRIMARY KEY); INSERT INTO fresh VALUES (7)");
    await ws.saveWork("shape");
    const [d] = await ws.diff({ includeRows: true });
    expect((table(d, "gone")?.rows as { diff_type: string }[]).map((r) => r.diff_type)).toEqual(["removed", "removed"]);
    expect((table(d, "fresh")?.rows as { to_x: number }[]).map((r) => r.to_x)).toEqual([7]);
  });

  it("validates its options", async () => {
    const { ws } = await attached();
    for (const o of [{ limit: -1 }, { offset: -1 }, { limit: 1.5 }, { offset: "x" as unknown as number }]) {
      expect((await thrown<LibraryError>(ws.diff(o))).code).toBe("INVALID_ARGUMENT");
    }
    expect((await thrown<LibraryError>(ws.diff({ format: "xml" as unknown as "rows" }))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown<LibraryError>(ws.log({ limit: -3 }))).code).toBe("INVALID_ARGUMENT");
    expect((await thrown<LibraryError>(ws.log({ instanceId: "nope" }))).code).toBe("INVALID_ARGUMENT");
  });
});

describe("diff: uncommitted changes and the patch format", () => {
  it("adds entries marked uncommitted with the rows of WORKING", async () => {
    const { ws } = await attached();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'committed')");
    await ws.saveWork("committed");
    await ws.executeInstance("a", "INSERT INTO t VALUES (40,'uncommitted'); UPDATE t SET v='UNC' WHERE id=2; CREATE TABLE scratch_new(a INTEGER PRIMARY KEY); INSERT INTO scratch_new VALUES (1)");
    const [d] = await ws.diff({ includeUncommitted: true, includeRows: true });
    expect(d?.tables.map((t) => [t.name, t.uncommitted ?? false, t.diffType])).toEqual([["t", false, "modified"], ["scratch_new", true, "added"], ["t", true, "modified"]]);
    const committed = table(d, "t")?.rows as { to_id: number }[];
    expect(committed.map((r) => r.to_id)).toEqual([10]);
    const working = table(d, "t", true)?.rows as { to_id: number; to_commit: string }[];
    expect(working.map((r) => [r.to_id, r.to_commit])).toEqual([[2, "WORKING"], [40, "WORKING"]]);
    expect(table(d, "t", true)?.stat).toMatchObject({ rows_added: 1, rows_modified: 1 });
    expect((table(d, "scratch_new", true)?.rows as { to_a: number }[]).map((r) => r.to_a)).toEqual([1]);
  });

  it("includeUncommitted without uncommitted changes adds nothing", async () => {
    const { ws } = await attached();
    expect((await ws.diff({ includeUncommitted: true }))[0]?.tables).toEqual([]);
  });

  it("format: patch returns executable SQL statements per table, for committed and uncommitted changes", async () => {
    const { ws } = await attached();
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x'); UPDATE t SET v='A' WHERE id=1; DELETE FROM t WHERE id=2");
    await ws.saveWork("patchme");
    await ws.executeInstance("a", "INSERT INTO t VALUES (50,'later')");
    const [d] = await ws.diff({ format: "patch", includeUncommitted: true });
    expect(table(d, "t")?.patch).toEqual(["UPDATE \"t\" SET \"v\"='A' WHERE \"id\"=1;", "DELETE FROM \"t\" WHERE \"id\"=2;", "INSERT INTO \"t\"(\"id\",\"v\") VALUES (10,'x');"]);
    expect(table(d, "t", true)?.patch).toEqual(["INSERT INTO \"t\"(\"id\",\"v\") VALUES (50,'later');"]);
    expect(table(d, "t")?.rows).toBeUndefined();
  });

  it("diff and log are read-only and leave the connection writable", async () => {
    const { ws } = await attached();
    await ws.diff({ includeRows: true, includeUncommitted: true });
    await ws.log();
    expect(await ws.executeInstance("a", "INSERT INTO t VALUES (60,'still writable')")).toMatchObject({ changes: 1 });
  });
});

describe("diff and log: values and bound parameters (T31, T35)", () => {
  it("[T35] encodes BLOBs and integers above 2^53 as {$base64} and decimal strings, and keeps them native in queryInstance", async () => {
    const { ws } = await attached("CREATE TABLE ledger(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, image BLOB);", "SELECT 1;");
    await ws.executeInstance("a", "INSERT INTO ledger VALUES (?, ?, ?)", [1, 9007199254740993n, new Uint8Array([1, 2, 3])]);
    await ws.saveWork("ledger");
    const [d] = await ws.diff({ includeRows: true });
    const row = (table(d, "ledger")?.rows as Record<string, unknown>[])[0];
    expect(row).toMatchObject({ to_id: 1, to_amount: "9007199254740993", to_image: { $base64: "AQID" }, diff_type: "added" });
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
    const native = (await ws.queryInstance("a", "SELECT amount, image FROM ledger")) as { amount: unknown; image: unknown }[];
    expect(native[0]?.amount).toBe(9007199254740993n);
    expect(native[0]?.image instanceof Uint8Array).toBe(true);
  });

  it("[T31] branch names and table names with quotes are bound or quoted, never concatenated", async () => {
    const { file } = fixture({ noBranch: true });
    const m = openDb(file, "main");
    m.prepare("SELECT dolt_branch(?, 'main')").get("dev'x");
    m.exec('CREATE TABLE "we""ird"(id INTEGER PRIMARY KEY)');
    m.prepare("SELECT dolt_commit('-Am','odd table')").get();
    m.prepare("SELECT dolt_branch(?, 'main')").get("dev'y");
    m.close();
    const ws = newWs({ defaultSourceBranch: "dev'y", sandboxBranchName: "ws-it's" });
    await ws.attachInstance("a", file);
    await ws.executeInstance("a", 'INSERT INTO "we""ird" VALUES (1); INSERT INTO t VALUES (10,\'q\')');
    await ws.saveWork("odd");
    const [d] = await ws.diff({ includeRows: true, format: "rows" });
    expect(d?.tables.map((t) => t.name)).toEqual(['we"ird', "t"].sort());
    expect((table(d, 'we"ird')?.rows as { to_id: number }[]).map((r) => r.to_id)).toEqual([1]);
    const [l] = await ws.log();
    expect(l?.commits.map((c) => c.message)).toEqual(["odd"]);
    const patch = (await ws.diff({ format: "patch", tables: ['we"ird'] }))[0];
    expect(patch?.tables[0]?.patch?.length).toBe(1);
  });
});

describe("log (D15)", () => {
  it("lists the sandbox's own commits, newest first, with the committer, JSON-serializable", async () => {
    const { ws } = await attached(undefined, undefined, { committer: { name: "Agent One", email: "agent.one@example.invalid" } });
    expect((await ws.log())[0]?.commits).toEqual([]);
    await ws.executeInstance("a", "INSERT INTO t VALUES (10,'x')");
    await ws.saveWork("first");
    await ws.executeInstance("a", "INSERT INTO t VALUES (11,'y')");
    await ws.saveWork("second");
    const [l] = await ws.log();
    expect(l?.instanceId).toBe("a");
    expect(l?.commits.map((c) => c.message)).toEqual(["second", "first"]);
    expect(l?.commits[0]).toMatchObject({ committer: "Agent One", email: "agent.one@example.invalid" });
    expect(Object.keys(l?.commits[0] ?? {})).toEqual(["commit_hash", "committer", "email", "date", "message"]);
    expect(JSON.parse(JSON.stringify(l))).toEqual(l);
    expect((await ws.log({ limit: 1 }))[0]?.commits.map((c) => c.message)).toEqual(["second"]);
    expect((await ws.log({ limit: 0 }))[0]?.commits).toEqual([]);
  });

  it("works for several instances and an empty workspace", async () => {
    expect(await new Workspace().log()).toEqual([]);
    expect(await new Workspace().diff()).toEqual([]);
  });
});
