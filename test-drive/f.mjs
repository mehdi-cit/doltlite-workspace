// Section F (tester T3): long-lived branches. Run all: node test-drive/f.mjs   One: node test-drive/f.mjs F1
import fs from "node:fs";
import path from "node:path";
import { L, tempDir, scenario, main, checkFile, same, assert, run, retry, here, commitOn } from "./lib.mjs";
import { COMMITTER, PRODUCTS, pad, branchNames, insertSql, asObj, productsOn, setupDb, expectCode, control } from "./f-helpers.mjs";

const BASE = Array.from({ length: 20 }, (_, i) => [i + 1, `p${i + 1}`, 1001 + i]);   // [id, name, price_cents]
const BASE_OBJ = asObj(BASE);

// ---------------------------------------------------------------- F1
scenario("F1", "A month of feature branches", async (note) => {
  const dir = tempDir("f1");
  const file = await setupDb(dir, "catalog.db");
  commitOn(file, "main", insertSql(BASE), "seed main");
  await L.createBranch(file, "develop", { from: "main" });
  const FEATS = Array.from({ length: 10 }, (_, k) => `feature/f${pad(k + 1)}`);
  for (const b of FEATS) await L.createBranch(file, b, { from: "develop" });
  await L.createBranch(file, "feature/empty", { from: "develop" });
  // Expected branch list, written by hand: main, develop, 10 features, one untouched feature
  const expectNames = ["develop", "feature/empty", ...FEATS, "main"].sort();
  same(branchNames(file), expectNames, "branches after creating develop and 11 features");

  // Each feature gets its own work: one price change (row k) and one new product (id 100+k)
  for (let k = 1; k <= 10; k++) {
    const ws = new L.Workspace({ defaultSourceBranch: FEATS[k - 1], committer: COMMITTER, sandboxBranchName: `ws-f1feat${pad(k)}` });
    await ws.attachInstance("catalog", file, { sourceBranch: FEATS[k - 1] });
    await ws.executeInstance("catalog", "UPDATE products SET price_cents = ? WHERE id = ?", [5000 + k, k]);
    await ws.executeInstance("catalog", "INSERT INTO products (id, name, price_cents) VALUES (?, ?, ?)", [100 + k, `new-${k}`, 700 + k]);
    await ws.saveWork(`feature ${k}: price and new product`);
    const outcomes = await ws.mergeBack();
    same(outcomes.map((o) => o.status), ["succeeded"], `feature ${k} merged back into its branch`);
    await ws.destroy();
    const expect = BASE.map((r) => (r[0] === k ? [k, `p${k}`, 5000 + k] : r)).concat([[100 + k, `new-${k}`, 700 + k]]);
    same(productsOn(`${file}@${FEATS[k - 1]}`), asObj(expect).map((r) => ({ ...r })), `feature ${k} holds exactly its own work`);
  }
  same(productsOn(`${file}@develop`), BASE_OBJ, "develop holds no feature work");
  same(productsOn(`${file}@main`), BASE_OBJ, "main holds no feature work");

  // Comparison with develop, counted and with rows
  const c3 = await L.compareRevisions(file, "develop", FEATS[2], { includeRows: true, limit: 50 });
  same(c3.tables.map((t) => t.name), ["products"], "only products differs for feature 3");
  const t3 = c3.tables[0];
  same({ added: t3.rowsAdded, removed: t3.rowsRemoved, modified: t3.rowsModified, identical: c3.identical },
    { added: 1, removed: 0, modified: 1, identical: false }, "develop -> feature 3 counts");
  const modified = t3.rows.find((r) => r.from_id === 3);
  const added = t3.rows.find((r) => r.to_id === 103);
  same([modified?.from_price_cents, modified?.to_price_cents, added?.from_id, added?.to_name],
    [1003, 5003, null, "new-3"], "develop -> feature 3 rows: before and after values");
  control(note, "F1", "rowsModified of develop -> feature 3", t3.rowsModified, 2);
  const swap = await L.compareRevisions(file, FEATS[2], "develop", { includeRows: true, limit: 50 });
  same([swap.tables[0].rowsAdded, swap.tables[0].rowsRemoved, swap.tables[0].rowsModified], [0, 1, 1], "swapping the sides swaps additions and removals");
  const empty = await L.compareRevisions(file, "develop", "feature/empty");
  same(empty.identical, true, "an untouched feature is identical to develop");

  // Rename one feature; its commits and data move with it
  await L.renameBranch(file, "feature/f01", "feature/f01-prices");
  same(branchNames(file).includes("feature/f01"), false, "old name is gone after rename");
  same(productsOn(`${file}@feature/f01-prices`)[0].price_cents, 5001, "renamed feature keeps its data");
  const c1 = await L.compareRevisions(file, "develop", "feature/f01-prices");
  same([c1.tables[0].rowsAdded, c1.tables[0].rowsModified], [1, 1], "renamed feature still compares");

  // Delete: a branch with commits nobody else has is refused; an untouched one goes; force removes the rest
  await expectCode(() => L.deleteBranch(file, "feature/f10"), "UNMERGED_WORK", "delete feature/f10 with its own commits");
  same(branchNames(file).includes("feature/f10"), true, "refused delete changed nothing (f10 still there)");
  await L.deleteBranch(file, "feature/f10", { force: true });
  await L.deleteBranch(file, "feature/empty");
  same(branchNames(file), ["develop", "feature/f01-prices", ...FEATS.slice(1, 9), "main"].sort(), "names after rename and deletes");

  // Protected operations are refused with their documented codes, and change nothing
  const before = branchNames(file);
  await expectCode(() => L.deleteBranch(file, "main"), "BRANCH_PROTECTED", "delete main");
  await expectCode(() => L.deleteBranch(file, "main", { force: true }), "BRANCH_PROTECTED", "delete main with force");
  await expectCode(() => L.renameBranch(file, "main", "trunk"), "BRANCH_PROTECTED", "rename main");
  await expectCode(() => L.createBranch(file, "Develop", { from: "main" }), "BRANCH_EXISTS", "create Develop (case variant)");
  await expectCode(() => L.createBranch(file, "feature/f02", { from: "main" }), "BRANCH_EXISTS", "create an existing feature");
  await expectCode(() => L.renameBranch(file, "feature/f02", "develop"), "BRANCH_EXISTS", "rename onto develop");
  await expectCode(() => L.createBranch(file, "ws-sneaky", { from: "main" }), "INVALID_BRANCH_NAME", "create a branch with the sandbox prefix");
  await expectCode(() => L.createBranch(file, "bad name", { from: "main" }), "INVALID_BRANCH_NAME", "create a name with a space");
  await expectCode(() => L.deleteBranch(file, "no-such-branch"), "BRANCH_MISSING", "delete a missing branch");
  await expectCode(() => L.compareRevisions(file, "develop", "no-such-branch"), "REVISION_MISSING", "compare with a missing branch");
  same(branchNames(file), before, "refused calls changed no branch (I4)");

  // A live sandbox protects its source branch; a sandbox is never a branch to delete
  await L.createBranch(file, "feature/live", { from: "develop" });
  const live = new L.Workspace({ defaultSourceBranch: "feature/live", committer: COMMITTER, sandboxBranchName: "ws-f1live1" });
  await live.attachInstance("catalog", file, { sourceBranch: "feature/live" });
  await expectCode(() => L.deleteBranch(file, "ws-f1live1"), "SANDBOX_NOT_ALLOWED", "delete a sandbox as a branch");
  await expectCode(() => L.deleteBranch(file, "feature/live"), "BRANCH_IN_USE", "delete a branch with a live sandbox");
  await expectCode(() => L.deleteBranch(file, "feature/live", { force: true }), "BRANCH_IN_USE", "force-delete a branch with a live sandbox");
  await expectCode(() => L.renameBranch(file, "feature/live", "feature/live2"), "BRANCH_IN_USE", "rename a branch with a live sandbox");
  const sc = await L.compareRevisions(file, "develop", "ws-f1live1");
  same(sc.identical, true, "a sandbox may be a side of a comparison; it equals its source");
  await live.destroy();
  await L.deleteBranch(file, "feature/live");

  same(branchNames(file), ["develop", "feature/f01-prices", ...FEATS.slice(1, 9), "main"].sort(), "final branch list");
  same(checkFile(file), [], "I1 and I2: no sandbox or source tag left");
  note("branches", branchNames(file).length);
});

// ---------------------------------------------------------------- F2
scenario("F2", "Release and hot fix", async (note) => {
  const dir = tempDir("f2");
  const file = await setupDb(dir, "catalog.db");
  const h1 = commitOn(file, "main", insertSql(BASE.slice(0, 10)), "release-1 content");
  commitOn(file, "main", `${insertSql(BASE.slice(10))}; UPDATE products SET price_cents = 9999 WHERE id = 3`, "newer work on main");
  const R1 = BASE.slice(0, 10).map((r) => [...r]);
  // Expected, written by hand
  same(productsOn(`${file}@main`).length, 20, "main has 20 products before the release branch");

  await L.createBranch(file, "release/1.0", { from: h1 });
  await expectCode(() => L.createBranch(file, "short-hash", { from: h1.slice(0, 12) }), "REVISION_MISSING", "a short commit hash is not a revision");
  same(productsOn(`${file}@release/1.0`), asObj(R1), "release/1.0 starts from the old commit exactly");

  const ws = new L.Workspace({ defaultSourceBranch: "release/1.0", committer: COMMITTER, sandboxBranchName: "ws-f2hotfix" });
  await ws.attachInstance("catalog", file, { sourceBranch: "release/1.0" });
  await ws.executeInstance("catalog", "UPDATE products SET name = ? WHERE id = ?", ["p4-fixed", 4]);
  await ws.saveWork("hot fix: product 4 name");
  same((await ws.mergeBack()).map((o) => o.status), ["succeeded"], "hot fix merged into release");
  await ws.destroy();

  const releaseExpect = R1.map((r) => (r[0] === 4 ? [4, "p4-fixed", 1004] : r));
  same(productsOn(`${file}@release/1.0`), asObj(releaseExpect), "release holds exactly the fix");
  const mainExpect = BASE.map((r) => (r[0] === 3 ? [3, "p3", 9999] : r));
  same(productsOn(`${file}@main`), asObj(mainExpect), "main does not get the hot fix and keeps its newer work");

  const fix = await L.compareRevisions(file, h1, "release/1.0", { includeRows: true, limit: 50 });
  same([fix.tables.length, fix.tables[0].rowsAdded, fix.tables[0].rowsRemoved, fix.tables[0].rowsModified], [1, 0, 0, 1], "old commit -> release shows exactly the fix");
  same([fix.tables[0].rows[0].from_name, fix.tables[0].rows[0].to_name], ["p4", "p4-fixed"], "the fixed row before and after");

  const toMain = await L.compareRevisions(file, "release/1.0", "main", { includeRows: true, limit: 50 });
  const tm = toMain.tables[0];
  same([tm.rowsAdded, tm.rowsRemoved, tm.rowsModified], [10, 0, 2], "release -> main: the newer work and the fix's difference");
  same(tm.rows.filter((r) => r.from_id != null).map((r) => r.from_id).sort((a, b) => a - b), [3, 4], "modified rows are 3 and 4");
  control(note, "F2", "rowsModified release -> main", tm.rowsModified, 1);
  const back = await L.compareRevisions(file, "main", "release/1.0");
  same([back.tables[0].rowsAdded, back.tables[0].rowsRemoved, back.tables[0].rowsModified], [0, 10, 2], "main -> release swaps the sides");
  const h1Rows = productsOn(`${file}@${h1}`);
  same(h1Rows.length, 10, "the old commit is still readable after the fix (raw read by hash)");
  same(checkFile(file), [], "I1 and I2 after the hot fix");
});

// ---------------------------------------------------------------- F3
scenario("F3", "Housekeeping by someone else", async (note) => {
  const dir = tempDir("f3");
  const file = await setupDb(dir, "catalog.db");
  // 250 products named init; workers own ids 1-50, 101-150, 201-250
  commitOn(file, "main", insertSql(Array.from({ length: 250 }, (_, i) => [i + 1, "init", 100])), "seed 250");
  const workers = [0, 1, 2].map((w) => run(path.join(here, "f-worker.mjs"), [file, w, 10], { timeoutMs: 240_000 }));
  const hk = run(path.join(here, "f-housekeeper.mjs"), [file, 40], { timeoutMs: 240_000 });
  const all = await Promise.all([...workers, hk].map((p) => p.done));
  const parsed = all.map((r) => {
    const line = r.out.trim().split("\n").pop() ?? "";
    let j = null; try { j = JSON.parse(line); } catch { /* reported below */ }
    return { code: r.code, signal: r.signal, timedOut: r.timedOut, j, err: r.err.slice(0, 500) };
  });
  note("processes", parsed.map((p) => `${p.code}:${p.j ? JSON.stringify(p.j) : "no json"}`).join(" | "));
  for (const p of parsed) same([p.code, p.timedOut, p.j?.ok ?? false], [0, false, true], `a process finished with ok (${JSON.stringify(p.j)} ${p.err})`);

  // Expected final names, written by hand
  const expect = Array.from({ length: 250 }, (_, i) => {
    const id = i + 1;
    const w = [[1, 50, 0], [101, 150, 1], [201, 250, 2]].find(([a, b]) => id >= a && id <= b);
    return { id, name: w ? `w${w[2]}-r10` : "init", price_cents: 100 };
  });
  same(productsOn(`${file}@main`), expect, "main equals the expected names after all merges");
  same(branchNames(file), ["main"], "housekeeping left no branch behind (hk/* all deleted)");
  control(note, "F3", "name of worker 1 rows", productsOn(`${file}@main`)[100].name, "w1-r9");
  same(checkFile(file), [], "I1 and I2 after all processes ended");
});

// ---------------------------------------------------------------- F4
scenario("F4", "A messy folder", async (note) => {
  const root = tempDir("f4");
  const dir = path.join(root, "messy");
  fs.mkdirSync(dir);
  const healthy = [];
  for (let i = 1; i <= 12; i++) { await setupDb(dir, `db-${pad(i)}.db`); healthy.push(`db-${pad(i)}.db`); }
  fs.copyFileSync(path.join(dir, "db-01.db"), path.join(dir, "copy of db-01.db"));
  fs.copyFileSync(path.join(dir, "db-02.db"), path.join(dir, "db-02-copy.db"));
  healthy.push("copy of db-01.db", "db-02-copy.db");
  const unusual = ["ünïcode-名前.db", "a.b.c.db", "spaces here.db"];
  for (const n of unusual) await setupDb(dir, n);
  healthy.push(...unusual);
  const locked = ["locked-01.db", "locked-02.db"];
  for (const n of locked) { await setupDb(dir, n); healthy.push(n); }
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(dir, `text-0${i}.db`), "not a database\n");
  const { DatabaseSync: StockDb } = await import("node:sqlite");
  for (let i = 1; i <= 4; i++) { const s = new StockDb(path.join(dir, `stock-0${i}.db`)); s.exec("CREATE TABLE t(a)"); s.close(); }
  for (let i = 1; i <= 4; i++) fs.writeFileSync(path.join(dir, `empty-0${i}.db`), "");
  // Damaged: three half-size copies (the driver sees them as healthy, see note) and one 100-byte copy (header damaged)
  const cut = ["cut-01.db", "cut-02.db", "cut-03.db", "cut-04.db"];
  const srcBytes = fs.readFileSync(path.join(dir, "db-03.db"));
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(dir, cut[i]), srcBytes.subarray(0, Math.floor(srcBytes.length / 2)));
  fs.writeFileSync(path.join(dir, cut[3]), srcBytes.subarray(0, 100));
  for (const f of ["folder-a.db", "folder-b.db", "folder-c.db"]) { fs.mkdirSync(path.join(dir, f)); await setupDb(path.join(dir, f), "inner.db"); }
  for (let i = 1; i <= 19; i++) fs.writeFileSync(path.join(dir, `note-${pad(i)}.txt`), `note ${i}\n`);
  fs.writeFileSync(path.join(dir, ".stale-01.db-lock"), "lock\n");
  fs.writeFileSync(path.join(dir, ".stale-02.db-lock"), "lock\n");
  note("created_files", 12 + 2 + 3 + 2 + 6 + 4 + 4 + 4 + 3 + 19 + 2);

  // Two healthy files are held open by a live workspace while the folder is listed
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-f4locked" });
  await ws.attachInstance("locked-01", path.join(dir, "locked-01.db"));
  await ws.attachInstance("locked-02", path.join(dir, "locked-02.db"));

  const snapshot = () => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).sort().map((rel) => {
    const full = path.join(dir, rel);
    const st = fs.statSync(full);
    return [rel, st.isDirectory() ? "dir" : `${st.size}:${st.mtimeMs}:${fs.readFileSync(full).toString("hex")}`];
  }));
  const before = snapshot();
  const listing = await L.listDatabases(dir);
  const listing2 = await L.listDatabases(dir);
  // Checks record their failure and go on; the scenario fails at the end if any failed
  const fails = [];
  const soft = (label, fn) => { try { fn(); } catch (e) { fails.push(`${label}: ${String(e.message).split("\n").slice(0, 2).join(" / ")}`); } };
  soft("listing changed nothing on disk", () => same(snapshot(), before, "listing changed nothing on disk"));
  const expectNames = [...healthy].sort();
  const gotNames = listing.databases.map((d) => d.name).sort();
  soft("exactly the healthy databases are listed", () => same(gotNames, expectNames, "exactly the healthy databases are listed"));
  soft("a second listing gives the same", () => same(listing2.databases.map((d) => d.name).sort(), expectNames, "a second listing gives the same"));
  soft("each entry's path has its name", () => same(listing.databases.every((d) => path.basename(d.path) === d.name), true, "each entry's path has its name"));
  const problemNames = listing.problems.map((p) => p.name).sort();
  note("problems", listing.problems.map((p) => `${p.name}:${p.code}`).join(", "));
  soft("the damaged databases are in problems", () => same(problemNames, [...cut].sort(), "the damaged databases are in problems"));
  soft("problem codes are documented", () => same(listing.problems.every((p) => ["NOT_A_DOLTLITE_DATABASE", "FILE_UNREADABLE"].includes(p.code)), true, "problem codes are documented"));
  for (const bad of ["text-01.db", "stock-01.db", "empty-01.db", ".stale-01.db-lock", "folder-a.db", "inner.db", "note-01.txt"]) {
    soft(`${bad} is left out`, () => same(gotNames.includes(bad) || problemNames.includes(bad), false, `${bad} is left out`));
  }
  control(note, "F4", "database count", gotNames.length, expectNames.length - 1);
  await expectCode(() => L.listDatabases(path.join(root, "missing")), "FOLDER_NOT_FOUND", "list a folder that does not exist");

  await ws.destroy();
  soft("a file used by a workspace is healthy after destroy", () => same(checkFile(path.join(dir, "locked-01.db")), [], "healthy after destroy"));
  note("failed_checks", fails.length);
  if (fails.length) throw new Error("CHECK FAILED: " + fails.join(" ; "));
});
// ---------------------------------------------------------------- F5
scenario("F5", "Names", async (note) => {
  const dir = tempDir("f5");
  const file = await setupDb(dir, "catalog.db");
  commitOn(file, "main", insertSql(BASE), "seed");
  const names0 = branchNames(file);

  // Accepted names: every call must work with them
  const accepted = ["feature/a.b", "release.v1.2", "a-b_c", "x".repeat(200), "Feature/X", "tags/v1", "hotfix-2026-12-24", "refs-like/heads"];
  // Refused names: documented code, nothing created
  const refused = [["", "INVALID_BRANCH_NAME"], ["a b", "INVALID_BRANCH_NAME"], ["ws-abc", "INVALID_BRANCH_NAME"], ["x".repeat(201), "INVALID_BRANCH_NAME"], ["café", "INVALID_BRANCH_NAME"], ["tab\there", "INVALID_BRANCH_NAME"], ["a\u0000b", "INVALID_BRANCH_NAME"]];
  // Uncertain names: either accepted and fully usable, or refused with INVALID_BRANCH_NAME and nothing created
  const uncertain = ["WS-abc", "semi;colon", 'quote"s', "--force", "-D", "doltlite-workspace/source/abc", "0123456789abcdef0123456789abcdef01234567", "a..b", "trailing/"];

  const lifecycle = async (name, i) => {
    await L.createBranch(file, name, { from: "main" });
    same(branchNames(file).includes(name), true, `${name}: listed exactly as created`);
    same((await L.compareRevisions(file, "main", name)).identical, true, `${name}: usable in compareRevisions`);
    const ws = new L.Workspace({ defaultSourceBranch: name, committer: COMMITTER, sandboxBranchName: `ws-f5n${pad(i)}` });
    await ws.attachInstance("catalog", file, { sourceBranch: name });
    same(Number((await ws.queryInstance("catalog", "SELECT count(*) AS n FROM products"))[0].n), 20, `${name}: sandbox sees main's 20 rows`);
    await ws.destroy();
    await L.deleteBranch(file, name);
    same(branchNames(file), names0, `${name}: deleted cleanly`);
  };

  let i = 0;
  for (const n of accepted) { i++; await lifecycle(n, i); }
  note("accepted_ok", accepted.length);
  for (const [n, code] of refused) {
    await expectCode(() => L.createBranch(file, n, { from: "main" }), code, `refuse ${JSON.stringify(n).slice(0, 30)}`);
  }
  same(branchNames(file), names0, "refused names created nothing (I4)");
  const outcomes = {};
  for (const n of uncertain) {
    i++;
    try { await lifecycle(n, i); outcomes[n] = "accepted and usable"; }
    catch (e) {
      if (e instanceof L.LibraryError && e.code === "INVALID_BRANCH_NAME" && branchNames(file).length === names0.length) { outcomes[n] = "refused INVALID_BRANCH_NAME"; continue; }
      if (e instanceof L.LibraryError && e.code === "INVALID_BRANCH_NAME") { outcomes[n] = "refused but a branch is left"; }
      else if (branchNames(file).includes(n)) { await L.deleteBranch(file, n, { force: true }).catch(() => {}); outcomes[n] = "accepted but NOT usable: " + String(e.message).slice(0, 160); }
      else outcomes[n] = "unexpected " + (e.code ?? e.message);
    }
  }
  note("uncertain_outcomes", outcomes);
  same(Object.values(outcomes).filter((v) => v.startsWith("accepted but") || v.startsWith("unexpected") || v.startsWith("refused but")), [], "no uncertain name is half-accepted or unexpected");

  // Case variants count as the same name
  await L.createBranch(file, "Feature/X2", { from: "main" });
  await expectCode(() => L.createBranch(file, "feature/x2", { from: "main" }), "BRANCH_EXISTS", "case variant of an existing name");
  await L.createBranch(file, "Other", { from: "main" });
  await expectCode(() => L.renameBranch(file, "Feature/X2", "other"), "BRANCH_EXISTS", "rename onto a case variant of another branch");
  await L.deleteBranch(file, "Other");
  await L.deleteBranch(file, "Feature/X2");
  same(branchNames(file), names0, "case test cleaned up");
  control(note, "F5", "branch names", branchNames(file), [...names0, "x"]);
  same(checkFile(file), [], "I1 and I2 after names");
});

await main("f");
