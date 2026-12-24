// D6: file trouble. Runs one case (argv[2]) in its own process and prints what happened as JSON.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { L, raw, checkFile, tempDir, sleep } from "./lib.mjs";

const SCHEMA = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1,'one')";
const dir = tempDir("d6"), sub = path.join(dir, "data"); fs.mkdirSync(sub);
const a = await L.createDatabase(path.join(sub, "a.db"), { schema: SCHEMA }), b = await L.createDatabase(path.join(sub, "b.db"), { schema: SCHEMA });
const out = { steps: {}, bad: [] };
const files = () => { try { return fs.readdirSync(sub).sort().join(" "); } catch { return "(no folder)"; } };
/** Run one action and record its outcome; an undocumented error goes to `bad`. */
async function t(label, fn) {
  try { const v = await fn(); out.steps[label] = `ok${v === undefined ? "" : " " + JSON.stringify(v).slice(0, 200)}`; return true; }
  catch (e) {
    const documented = e?.name === "LibraryError" || e?.name === "WorkspaceOperationError" || typeof e?.retryable === "boolean" || e?.code?.startsWith?.("E") === true && label.startsWith("(fs)");
    out.steps[label] = `${e?.name}:${e?.code ?? ""}:${e?.retryable ?? ""}${e?.partial ? ":partial" : ""} ${String(e?.message).slice(0, 170)}`;
    if (!documented) out.bad.push(`undocumented error in "${label}": ${e?.name} ${e?.code} ${e?.message}`);
    return false;
  }
}
const mk = async (name = "ws-d6", ids = { a, b }, resume = false) => { const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: name }); for (const [id, f] of Object.entries(ids)) await ws.attachInstance(id, f, { resume }); return ws; };
const write = async (ws, v) => { for (const i of await ws.listInstances()) await ws.executeInstance(i.id ?? i.instanceId, "INSERT INTO t(v) VALUES (?)", [v]); };
const healthy = (f) => { try { return `${Object.values(raw(f, "PRAGMA integrity_check")[0])[0]}, rows ${raw(f, "SELECT count(*) AS n FROM t")[0].n}`; } catch (e) { return "unreadable: " + e.message.slice(0, 120); } };
const probe = async (ws) => {
  await t("status", async () => (await ws.status()).length);
  await t("query", () => ws.queryInstance("a", "SELECT count(*) AS n FROM t"));
  await t("write", () => write(ws, "after"));
  await t("saveWork", async () => (await ws.saveWork("s")).map((o) => o.status));
  await t("mergeBack", async () => (await ws.mergeBack()).map((o) => o.status));
  out.steps.folder = files();
};

const CASES = {
  async readonlyBeforeAttach() {
    fs.chmodSync(b, 0o444);
    const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranchName: "ws-d6" });
    await t("attach a", () => ws.attachInstance("a", a)); await t("attach readonly b", () => ws.attachInstance("b", b));
    await t("listBranches", async () => (await L.listBranches(b)).length); await t("createBranch", () => L.createBranch(b, "x", { from: "main" }));
    await t("listDatabases", () => L.listDatabases(sub).then((l) => [l.databases.map((d) => d.name), l.problems.map((p) => p.code)]));
    await t("compact", () => L.compactDatabase(b));
    await t("destroy", () => ws.destroy()); fs.chmodSync(b, 0o666); out.steps.after = healthy(b); out.steps.folder = files();
    out.bad.push(...checkFile(a), ...checkFile(b));
  },
  async readonlyAfterAttach() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    fs.chmodSync(b, 0o444);
    const heads = () => [a, b].map((f) => raw(f, "SELECT hash FROM dolt_branches WHERE name='main'", [], { readOnly: true })[0].hash);
    const h = heads();
    await t("mergeBack with b read-only", async () => (await ws.mergeBack()).map((o) => o.status));
    out.steps.moved = heads().map((x, i) => (x !== h[i] ? "moved" : "same")).join(",");
    fs.chmodSync(b, 0o666);
    await t("retry after repair", async () => (await ws.mergeBack()).map((o) => o.status));
    await t("destroy", () => ws.destroy()); out.bad.push(...checkFile(a), ...checkFile(b));
    out.steps.after = [healthy(a), healthy(b)];
    if (!out.steps.after.every((s) => s.startsWith("ok, rows 2"))) out.bad.push("work lost: " + out.steps.after);
  },
  async deleteAttached() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    const gone = await t("(fs) delete b while attached", async () => fs.rmSync(b));
    await probe(ws);
    if (gone && fs.existsSync(b)) out.bad.push("a deleted file came back: " + fs.statSync(b).size + " bytes");
    await t("destroy", () => ws.destroy()); out.steps.folderEnd = files();
  },
  async renameAttached() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    await t("(fs) rename b while attached", async () => fs.renameSync(b, b + ".moved"));
    await t("(fs) rename folder while attached", async () => fs.renameSync(sub, sub + "2"));
    await probe(ws); await t("destroy", () => ws.destroy({ discard: true }));
  },
  async replaceAttachedWithOtherDatabase() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    const other = await L.createDatabase(path.join(dir, "other.db"), { schema: SCHEMA.replace("'one'", "'other'") });
    const replaced = await t("(fs) overwrite b", async () => fs.copyFileSync(other, b));
    await probe(ws); await t("destroy", () => ws.destroy({ discard: true }));
    if (replaced) out.steps.after = healthy(b);
  },
  async replaceAttachedWithText() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    await t("(fs) overwrite b with text", async () => fs.writeFileSync(b, "this is not a database\n".repeat(50)));
    const bytes = fs.readFileSync(b);
    await probe(ws); await t("destroy", () => ws.destroy({ discard: true }));
    out.steps.textUntouched = fs.existsSync(b) && fs.readFileSync(b).equals(bytes);
  },
  async truncateAttached() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w");
    await t("(fs) truncate b to 0", async () => fs.truncateSync(b, 0));
    await probe(ws); await t("destroy", () => ws.destroy({ discard: true }));
    out.steps.sizeAfter = fs.statSync(b).size;
  },
  async removedAfterClose() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w"); await ws.close();
    fs.rmSync(b);
    const before = files();
    await t("destroy discard after b is gone", () => ws.destroy({ discard: true }));
    await t("resume", () => mk("ws-d6", { b }, true));
    await t("attach", () => mk("ws-d6x", { b }));
    await t("listSandboxes", () => L.listSandboxes(b)); await t("listBranches", () => L.listBranches(b));
    await t("compact", () => L.compactDatabase(b));
    await t("findSandbox", async () => (await L.findSandbox("ws-d6", { a, b })).map((x) => x.error?.code ?? !!x.sandbox));
    if (process.env.D_BREAK) fs.writeFileSync(b, "");
    if (fs.existsSync(b) || files() !== before) out.bad.push(`stray file: ${before} -> ${files()}`);
    out.steps.folder = files();
  },
  async folderRemoved() {
    const ws = await mk(); await write(ws, "mine"); await ws.saveWork("w"); await ws.close();
    fs.rmSync(sub, { recursive: true });
    await t("destroy discard", () => ws.destroy({ discard: true }));
    await t("attach", () => mk("ws-d6x", { a })); await t("createDatabase", () => L.createDatabase(a));
    await t("listDatabases", () => L.listDatabases(sub));
    if (fs.existsSync(sub)) out.bad.push("the removed folder came back: " + files());
  },
  async leftoverLock() {
    const lock = path.join(sub, ".a.db-lock");
    for (const [label, make] of [["garbage", () => fs.writeFileSync(lock, "garbage ".repeat(100))], ["empty", () => fs.writeFileSync(lock, "")], ["deleted", () => fs.rmSync(lock, { force: true })], ["read-only", () => { fs.writeFileSync(lock, ""); fs.chmodSync(lock, 0o444); }]]) {
      fs.rmSync(lock, { force: true }); make();
      let ws;
      await t(`${label}: attach`, async () => { ws = await mk(`ws-${label}`); });
      if (ws) { await t(`${label}: merge`, async () => { await write(ws, label); await ws.saveWork("w"); return (await ws.mergeBack()).map((o) => o.status); }); await t(`${label}: destroy`, () => ws.destroy({ discard: true })); }
      try { fs.chmodSync(lock, 0o666); } catch { /* gone */ }
    }
    fs.rmSync(lock, { force: true }); fs.mkdirSync(lock);
    await t("lock is a folder: attach", async () => { await (await mk("ws-dir")).destroy(); });
    await t("lock is a folder: listDatabases", () => L.listDatabases(sub).then((l) => [l.databases.map((d) => d.name), l.problems.map((p) => p.name + " " + p.code)]));
    fs.rmdirSync(lock); out.steps.after = healthy(a);
  },
  async copyInUse() {
    await raw(a, "CREATE TABLE big(id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i<20000) INSERT INTO big SELECT i, hex(randomblob(60)) FROM s; SELECT dolt_commit('-Am','big')", [], { exec: true });
    const ws = await mk();
    const results = {}; let stop = false;
    const writer = (async () => { for (let i = 0; !stop; i++) { await ws.executeInstance("a", "UPDATE big SET v = hex(randomblob(60)) WHERE id % 7 = ?", [i % 7]); await ws.saveWork("w"); await ws.mergeBack(); await sleep(0); } })();
    for (let i = 0; i < 40; i++) {
      const c = path.join(dir, `copy${i}.db`);
      await sleep(7);
      const child = spawn(process.execPath, ["-e", "require('fs').copyFileSync(process.argv[1], process.argv[2])", a, c], { stdio: "ignore" });
      const code = await new Promise((r) => child.on("exit", r));
      const h = code === 0 ? healthy(c) : "copy refused";
      const key = h.replace(/unreadable: .*/, (m) => m.slice(0, 60)); results[key] = (results[key] ?? 0) + 1;
    }
    stop = true; await writer;
    out.steps.copiesWhileWriting = results;
    await ws.close();
    const c = path.join(dir, "closed.db"); fs.copyFileSync(a, c);
    out.steps.copyAfterClose = healthy(c);
    if (!out.steps.copyAfterClose.startsWith("ok")) out.bad.push("copy after close: " + out.steps.copyAfterClose);
    const w2 = await mk("ws-d6", { a: c }, true); await w2.destroy(); out.bad.push(...checkFile(c));
    await (await mk("ws-d6", { a, b }, true)).destroy();
  }
};
const name = process.argv[2];
if (name === "list") console.log(Object.keys(CASES).join(" "));
else { try { await CASES[name](); } catch (e) { out.bad.push(`case threw: ${e.stack?.slice(0, 700)}`); } console.log(JSON.stringify(out)); process.exit(0); }
