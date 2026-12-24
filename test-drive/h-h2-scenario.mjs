// H2 scenario body (imported by h.mjs). Hostile names through every call that takes a name.
import fs from "node:fs";
import path from "node:path";
import { L, raw, assert, same, checkFile, tempDir } from "./lib.mjs";
import { codeOf } from "./h-helpers.mjs";
import { NAMES, outcome, h2File, guardState, COMMITTER, MARKER } from "./h-h2.mjs";

const BRANCH_OK = ["ok", "INVALID_BRANCH_NAME", "INVALID_ARGUMENT"];
const SANDBOX_OK = ["ok", "INVALID_SANDBOX_NAME", "INVALID_BRANCH_NAME", "INVALID_ARGUMENT"];
const INSTANCE_OK = ["ok", "INVALID_ARGUMENT"];
const FILE_OK = ["ok", "INVALID_ARGUMENT", "FILE_NOT_FOUND", "NOT_A_DOLTLITE_DATABASE"];
const TABLE_OK = ["ok", "INVALID_ARGUMENT"];

/** Runs every case for one name. Returns the list of problems (empty when all expectations hold). */
export async function caseForName(name, tag, { branchOk = BRANCH_OK } = {}) {
  const { dir, file } = await h2File(`h2-${tag}`);
  const before = guardState(file);
  const problems = [];
  const expect = (label, got, allowed) => { if (!allowed.includes(got)) problems.push(`${label}: got ${got}`); return got; };
  // the hidden lock sidecar (.<name>.db-lock) is documented and stays next to a file: not a change to the folder
  const listing = () => fs.readdirSync(dir).filter((f) => !/^\..*\.db-lock$/.test(f)).sort().join("|");
  const files0 = listing();
  const seen = {};
  try {
    // 1. ordinary branch named by the hostile string
    const b = await outcome(() => L.createBranch(file, name, { from: "main" }));
    seen.branch = expect("branch", b, branchOk);
    if (b === "ok") {
      assert(raw(file, "SELECT COUNT(*) AS n FROM dolt_branches WHERE name = ?", [name])[0].n === 1, "created branch is not stored under the exact name");
      const d = await outcome(() => L.deleteBranch(file, name));
      expect("branch delete", d, ["ok"]);
      assert(raw(file, "SELECT COUNT(*) AS n FROM dolt_branches WHERE name = ?", [name])[0].n === 0, "deleted branch still listed");
    }
    // 2. sandbox name with the hostile string after the prefix
    // since the fix of h-7 the constructor itself refuses an invalid name (INVALID_SANDBOX_NAME)
    let sb; const s = await outcome(async () => { sb = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: `ws-${name}` }); await sb.attachInstance("shop", file); });
    seen.sandbox = expect("sandbox", s, SANDBOX_OK);
    if (s === "ok") {
      const rows = await sb.queryInstance("shop", "SELECT COUNT(*) AS n FROM products");
      same(rows, [{ n: 1 }], "sandbox with a hostile name reads the right data");
      await sb.executeInstance("shop", "INSERT INTO log(v) VALUES (?)", [name]);
      await sb.saveWork(name);
      await sb.destroy({ discard: true });
    }
    // 3. instance id; then diff by table name, a parameter, a stored value
    const wi = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
    const a = await outcome(() => wi.attachInstance(name, file));
    seen.instance = expect("instance id", a, INSTANCE_OK);
    if (a === "ok") {
      same(await wi.queryInstance(name, "SELECT name FROM products"), [{ name: "seed" }], "instance id as data reads its own file");
      const t = await outcome(() => wi.diff({ tables: [name] }));
      seen.diffTable = expect("diff tables", t, TABLE_OK);
      const got = await wi.queryInstance(name, "SELECT ? AS v", [name]);
      same(got, [{ v: name }], "a parameter comes back exactly");
      await wi.executeInstance(name, "INSERT INTO log(v) VALUES (?)", [name]);
      same(await wi.queryInstance(name, "SELECT v FROM log"), [{ v: name }], "a stored value comes back exactly");
      await wi.destroy({ discard: true });
    } else {
      await wi.destroy({ discard: true }).catch(() => {});
    }
    // 4. comparison by table name (no workspace)
    const c = await outcome(() => L.compareRevisions(file, "main", "other", { tables: [name] }));
    seen.compare = expect("compareRevisions tables", c, TABLE_OK);
    // 5. file name: a copy of the database under the hostile name
    const copy = path.join(dir, `${name}.db`);
    let fsRefused = false;
    try { fs.copyFileSync(file, copy); } catch { fsRefused = true; }
    if (fsRefused) seen.file = "fs-refused-name (not the library)";
    else {
      const wf = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
      const f = await outcome(() => wf.attachInstance("f", copy));
      // a path too long for the driver: its own error is passed on (GUIDE section 12), nothing is created
      seen.file = expect("file name", f, name.length >= 200 ? [...FILE_OK, "UNDOCUMENTED:Error:unable to open database file"] : FILE_OK);
      if (f === "ok") { same(await wf.queryInstance("f", "SELECT name FROM products"), [{ name: "seed" }], "copy under the hostile name reads its data"); }
      await wf.destroy({ discard: true }).catch(() => {});
      fs.rmSync(copy, { force: true });
    }
    // Nothing on disk changed, except files the library may have made for the copy and removed again.
    const files1 = listing();
    if (files1 !== files0) problems.push(`folder changed: before ${files0} after ${files1}`);
  } catch (e) {
    problems.push(`unexpected throw: ${String(e.message).split("\n")[0]}`);
  } finally {
    for (const x of checkFile(file)) problems.push(`I1/I2: ${x}`);
  }
  if (guardState(file) !== before) problems.push("main, a table, a branch or a tag changed");
  return { problems, seen };
}

/** Conflict ids built from hostile strings: they must be refused as unknown decisions, and the real id must work. */
export async function conflictPart() {
  const { file } = await h2File("h2-conflict");
  raw(file, "CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL); INSERT INTO kv VALUES ('a''b', 'orig'), ('x\"y', 'orig');", [], { exec: true });
  raw(file, "SELECT dolt_commit('-Am', 'kv')");
  const A = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h2agt" });
  const B = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h2peer" });
  const problems = [];
  try {
    await A.attachInstance("shop", file);
    await A.executeInstance("shop", "UPDATE kv SET v = ? WHERE k = ?", ["mine", "a'b"]);
    await A.saveWork("mine");
    await B.attachInstance("shop", file);
    await B.executeInstance("shop", "UPDATE kv SET v = ? WHERE k = ?", ["theirs", "a'b"]);
    await B.saveWork("theirs");
    same((await B.mergeBack()).map((o) => o.status), ["succeeded"], "peer merges first");
    const preview = await A.previewMerge({ includeRows: true, rowLimit: 10 });
    const conflicts = await L.readConflicts(A, preview);
    same(conflicts.length, 1, "one real conflict");
    const real = conflicts[0].conflictId;
    const state = () => JSON.stringify({ kv: raw(file, "SELECT * FROM kv ORDER BY k"), marker: raw(file, `SELECT * FROM ${MARKER}`) });
    const before = state();
    const hostile = [real + "'; DROP TABLE marker; --", "x'; DROP TABLE marker; --", "", `${real}\u0000`, real.replace("a'b", "a'b' OR 1=1"), real + " "];
    const codes = [];
    for (const id of hostile) {
      const c = await outcome(() => L.resolveConflicts(A, conflicts, [{ conflictId: id, take: "sandbox" }]));
      codes.push(c);
      if (c !== "INVALID_ARGUMENT") problems.push(`hostile conflict id ${JSON.stringify(id).slice(0, 60)}: got ${c}`);
      if (state() !== before) problems.push(`hostile conflict id ${JSON.stringify(id).slice(0, 60)} changed main`);
    }
    const good = await outcome(() => L.resolveConflicts(A, conflicts, [{ conflictId: real, take: "sandbox" }]));
    if (good !== "ok") problems.push(`real conflict id refused: ${good}`);
    same(raw(file, "SELECT v FROM kv ORDER BY k"), [{ v: "mine" }, { v: "orig" }], "after the real decision: a'b takes mine, x\"y untouched");
    same(raw(file, `SELECT note FROM ${MARKER}`), [{ note: "keep" }], "marker intact");
    return { problems, codes, realId: real };
  } finally {
    await A.destroy({ discard: true }).catch(() => {});
    await B.destroy({ discard: true }).catch(() => {});
    for (const p of checkFile(file)) problems.push(`I1/I2: ${p}`);
  }
}
