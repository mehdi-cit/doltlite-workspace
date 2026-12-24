// H5 side check: misspelled option names. Each call must be refused (INVALID_ARGUMENT); a call that succeeds ignored the key.
import path from "node:path";
import { L, raw, tempDir, checkFile } from "./lib.mjs";
const COMMITTER = { name: "Test Drive H5 typos", email: "h5t.test-drive@example.invalid" };
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);";

async function world(tag) {
  const dir = tempDir(`h5t-${tag}`); const file = path.join(dir, "shop.db");
  await L.createDatabase(file, { schema: SCHEMA, commitMessage: "schema", committer: COMMITTER });
  raw(file, "INSERT INTO products VALUES (1, 'seed', 100)", [], { exec: true }); raw(file, "SELECT dolt_commit('-Am', 'seed')"); raw(file, "SELECT dolt_branch('other')");
  return { dir, file };
}
const outcomeOf = async (fn) => { try { const r = await fn(); return { result: "accepted", value: r }; } catch (e) { return { result: e?.name === "LibraryError" ? e.code : `other:${e?.code ?? e?.name}` }; } };

/** Each row: [label, expected, run(world) -> outcome]. A misspelled key is expected to be refused as INVALID_ARGUMENT. */
export async function typoRows() {
  const rows = [];
  const add = (label, run) => rows.push({ label, run });
  add("attachInstance(options.resum) on an existing sandbox", async () => { const w = await world("a"); const a = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5ta" }); await a.attachInstance("shop", w.file); await a.close(); const b = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5ta" }); try { return await outcomeOf(() => b.attachInstance("shop", w.file, { resum: true })); } finally { await b.destroy({ discard: true }).catch(() => {}); await a.destroy({ discard: true }).catch(() => {}); } });
  add("new Workspace({ defaultSourceBranc })", async () => { const w = await world("b"); const x = new L.Workspace({ defaultSourceBranc: "other", committer: COMMITTER }); try { return await outcomeOf(() => x.attachInstance("shop", w.file)); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  add("new Workspace({ sandboxBranch })", async () => { const x = await outcomeOf(async () => new L.Workspace({ sandboxBranch: "ws-h5fixed", committer: COMMITTER })); return x; });
  add("mergeBack({ validat }) with a rule that refuses", async () => {
    const w = await world("c"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5tc" });
    try {
      await x.attachInstance("shop", w.file); await x.executeInstance("shop", "INSERT INTO products VALUES (2, 'rule-breaker', 1)"); await x.saveWork("bad");
      const r = await outcomeOf(() => x.mergeBack({ validat: () => ["rule: no price below 10"] }));
      const mainRows = raw(w.file, "SELECT COUNT(*) AS n FROM products")[0].n;
      return { ...r, mainRows: Number(mainRows) };
    } finally { await x.destroy({ discard: true }).catch(() => {}); }
  });
  add("mergeBack({ validate }) correctly spelled, same rule (control)", async () => {
    const w = await world("d"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5td" });
    try {
      await x.attachInstance("shop", w.file); await x.executeInstance("shop", "INSERT INTO products VALUES (2, 'rule-breaker', 1)"); await x.saveWork("bad");
      const r = await outcomeOf(() => x.mergeBack({ validate: () => ["rule: no price below 10"] }));
      return { ...r, mainRows: Number(raw(w.file, "SELECT COUNT(*) AS n FROM products")[0].n) };
    } catch (e) { return { result: `threw ${e?.name}: ${e?.problems?.join(";") ?? e?.message}` }; }
    finally { await x.destroy({ discard: true }).catch(() => {}); }
  });
  add("syncFromSource({ forc: true })", async () => { const w = await world("e"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5te" }); try { await x.attachInstance("shop", w.file); return await outcomeOf(() => x.syncFromSource({ forc: true })); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  add("mergeBack({ forse: true }) with a conflict", async () => { const w = await world("f"); const a = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5tfa" }); const b = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5tfb" }); try { await a.attachInstance("shop", w.file); await b.attachInstance("shop", w.file); await a.executeInstance("shop", "UPDATE products SET name = 'a' WHERE id = 1"); await a.saveWork("a"); await b.executeInstance("shop", "UPDATE products SET name = 'b' WHERE id = 1"); await b.saveWork("b"); await b.mergeBack(); return await outcomeOf(() => a.mergeBack({ forse: true })); } finally { await a.destroy({ discard: true }).catch(() => {}); await b.destroy({ discard: true }).catch(() => {}); } });
  add("destroy({ discrad: true }) with unmerged work", async () => { const w = await world("g"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5tg" }); try { await x.attachInstance("shop", w.file); await x.executeInstance("shop", "INSERT INTO products VALUES (2, 'x', 1)"); await x.saveWork("x"); return await outcomeOf(() => x.destroy({ discrad: true })); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  add("detachInstance(id, { kep: true }) with unmerged work", async () => { const w = await world("h"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5th" }); try { await x.attachInstance("shop", w.file); await x.executeInstance("shop", "INSERT INTO products VALUES (2, 'x', 1)"); await x.saveWork("x"); return await outcomeOf(() => x.detachInstance("shop", { kep: true })); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  add("diff({ incldeRows: true })", async () => { const w = await world("i"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5ti" }); try { await x.attachInstance("shop", w.file); return await outcomeOf(() => x.diff({ incldeRows: true })); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  add("createDatabase(path, { schem })", async () => { const w = await world("j"); const f = path.join(w.dir, "typo.db"); const r = await outcomeOf(() => L.createDatabase(f, { schem: SCHEMA })); return { ...r, tables: r.result === "accepted" ? raw(f, "SELECT name FROM sqlite_master WHERE type = 'table'").length : null }; });
  add("listSandboxes(path, { prefx })", async () => { const w = await world("k"); return await outcomeOf(() => L.listSandboxes(w.file, { prefx: "ws-" })); });
  add("compareRevisions(..., { tabels })", async () => { const w = await world("l"); return await outcomeOf(() => L.compareRevisions(w.file, "main", "other", { tabels: ["products"] })); });
  add("deleteBranch(path, name, { forse })", async () => { const w = await world("m"); return await outcomeOf(() => L.deleteBranch(w.file, "other", { forse: true })); });
  add("executeBatch statement with { param } (no placeholders)", async () => { const w = await world("n"); const x = new L.Workspace({ defaultSourceBranch: "main", committer: COMMITTER, sandboxBranchName: "ws-h5tn" }); try { await x.attachInstance("shop", w.file); return await outcomeOf(() => x.executeBatch("shop", [{ sql: "INSERT INTO products VALUES (7, 'x', 1)", param: [] }])); } finally { await x.destroy({ discard: true }).catch(() => {}); } });
  return rows;
}

// Run directly: prints a table.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const rows = await typoRows();
  for (const r of rows) { const o = await r.run(); console.log(JSON.stringify({ case: r.label, ...o })); }
}
