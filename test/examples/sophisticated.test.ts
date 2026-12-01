import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

// These tests spawn real processes; on a loaded CI runner they slow down about 5x (the slowest takes about 4 s idle).
// 60 s is 15x the idle worst case, so a timeout means a hang, not a busy machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
import { DoltLiteInstance, LibraryError, Workspace, doltliteAdapter } from "doltlite-workspace";
import { COMMITTER, DB_IDS, ensureDatabases, filesIn, type Files } from "../../examples/sophisticated/databases.ts";
import { run, type RunOptions, type RunResult } from "../../examples/sophisticated/main.ts";
import { edit } from "../../examples/sophisticated/peer.ts";
import { abortingResolver, countingResolver, scriptedResolver } from "../../examples/sophisticated/resolver.ts";
import { ReviewError, reviewBeforeMerge } from "../../examples/sophisticated/review.ts";
import { retrying } from "../../examples/sophisticated/conflicts.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlw-soph-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function query(file: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
  try {
    return (await db.query(sql, params)) as Record<string, unknown>[];
  } finally {
    await db.close();
  }
}

async function heads(files: Files): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of DB_IDS) out[id] = String((await query(files[id], "SELECT dolt_hashof('HEAD') AS h"))[0]?.h);
  return out;
}

async function noSandboxes(files: Files): Promise<void> {
  for (const id of DB_IDS) {
    const names = (await query(files[id], "SELECT name FROM dolt_branches")).map((r) => r.name);
    expect(names, `${id} branches (no ws- branch left; staging only in inventory)`).toEqual(id === "inventory" ? ["main", "staging"] : ["main"]);
  }
}

const quiet = (): { lines: string[]; out: (l: string) => void } => {
  const lines: string[] = [];
  return { lines, out: (l) => { lines.push(l); } };
};

function expectAllChecksOk(result: RunResult): void {
  expect(result.verification, "verification ran").toBeDefined();
  const failed = result.verification?.checks.filter((c) => !c.ok) ?? [];
  expect(failed).toEqual([]);
}

describe("sophisticated example, milestone 1", () => {
  it("1. happy path with scripted decisions", async () => {
    await withDir(async (dir) => {
      const { lines, out } = quiet();
      const result = await run({ dataDir: dir, out });
      expect(result.outcome).toBe("merged");
      expect(result.refusals).toEqual(["source-dirty", "constraints", "conflicts", "rules"]);
      expect(result.attempts).toBe(5);
      expectAllChecksOk(result);
      const text = lines.join("\n");
      for (const needle of [
        "SOURCE_DIRTY", "CONSTRAINT VIOLATION", "both created sku-000900", "CONFLICT 1 of 3  inventory.items {\"id\":10}",
        "unit_cost_cents  base=1000", "<- both changed", "DECISION 1: value unit_cost_cents=1075", "RESOLVED BY POLICY", "RULE PROBLEMS", "rule 3:",
        "JSON row-conflicts", "JSON rule-decisions"
      ]) expect(text, needle).toContain(needle);
      // refusals changed nothing: every head after a refused attempt equals the next one's start (checked inside the loop too)
      expect(result.refusalHeads.length).toBe(4);
      // the spot checks of plan section 9, read independently of the verifier
      const f = filesIn(dir);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c, name FROM items WHERE id = 10")).toEqual([{ c: 1075, name: "Item 10 zinc" }]);
      expect(await query(f.inventory, "SELECT on_hand FROM stock WHERE warehouse_id = 'wh-north' AND item_id = 1")).toEqual([{ on_hand: 40 }]);
      expect(await query(f.purchasing, "SELECT item_id, unit_cost_cents AS c, qty FROM po_lines WHERE po_id = 33 ORDER BY line_no")).toEqual([
        { item_id: 900, c: 4000, qty: 10 }, { item_id: 18, c: 1800, qty: 5 }
      ]);
      expect(await query(f.partners, "SELECT display_name FROM suppliers WHERE id = 'sup-0003'")).toEqual([{ display_name: "Supplier 03 (peer)" }]);
      await noSandboxes(f);
    });
  });

  it("2. theirs everywhere", async () => {
    await withDir(async (dir) => {
      const { out } = quiet();
      const result = await run({ dataDir: dir, decisions: "theirs", out });
      expect(result.outcome).toBe("merged");
      expectAllChecksOk(result);
      const f = filesIn(dir);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c FROM items WHERE id IN (10, 11) ORDER BY id")).toEqual([{ c: 1100 }, { c: 1180 }]);
      expect(await query(f.purchasing, "SELECT count(*) AS c FROM po_lines WHERE po_id = 3 AND line_no = 2")).toEqual([{ c: 0 }]);
      expect(await query(f.inventory, "SELECT on_hand FROM stock WHERE warehouse_id = 'wh-north' AND item_id = 1")).toEqual([{ on_hand: 40 }]);   // policy still applies
      expect(await query(f.purchasing, "SELECT count(*) AS c FROM po_lines WHERE po_id = 33")).toEqual([{ c: 1 }]);
    });
  });

  it("3a. --decisions abort rejects in the review step, before any merge attempt", async () => {
    await withDir(async (dir) => {
      const { lines, out } = quiet();
      const result = await run({ dataDir: dir, decisions: "abort", out });
      expect(result.outcome).toBe("rejected");
      expect(result.heads.after).toEqual(result.heads.before);   // the colleague's heads, burst 1 already ran
      expect(lines.join("\n")).not.toContain("MERGE attempt");
      await noSandboxes(filesIn(dir));
      expect(await query(filesIn(dir).inventory, "SELECT id FROM items WHERE sku = 'sku-000900'")).toEqual([{ id: 900 }]);
    });
  });

  it("3b. a resolver that answers abort to the first question leaves main as the colleague left it", async () => {
    await withDir(async (dir) => {
      const { out } = quiet();
      const result = await run({ dataDir: dir, resolver: abortingResolver(), out });
      expect(result.outcome).toBe("aborted");
      expect(result.refusalHeads.length).toBe(2);   // source dirty, then constraints (the first question)
      expect(result.heads.after).toEqual(result.refusalHeads[1]);
      await noSandboxes(filesIn(dir));
      const f = filesIn(dir);
      for (const id of DB_IDS) expect((await query(f[id], "SELECT count(*) AS c FROM dolt_log WHERE message LIKE 'Merge ws-soph-0001%'"))[0]?.c).toBe(0);   // no app change landed
      expect(await query(f.purchasing, "SELECT count(*) AS c FROM purchase_orders WHERE id = 33")).toEqual([{ c: 0 }]);
    });
  });

  it("4. the whole-row trap: a plan (and force) lose the peer's rename", async () => {
    for (const variant of ["plan", "force"] as const) {
      await withDir(async (dir) => {
        const files = filesIn(dir);
        await ensureDatabases(files);
        const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
        try {
          for (const id of DB_IDS) await ws.attachInstance(id, files[id]);
          await ws.executeInstance("inventory", "UPDATE items SET unit_cost_cents = ? WHERE id = ?", [1050, 10]);
          await ws.saveWork("app: item X cost");
          await edit(files.inventory, ["UPDATE items SET unit_cost_cents = 1100, name = 'Item 10 zinc' WHERE id = 10"], "peer: C1");
          await expect(ws.mergeBack()).rejects.toMatchObject({ name: "WorkspaceOperationError" });
          if (variant === "plan") await ws.mergeBack({ resolutions: { inventory: { tables: { items: { rows: [{ pk: { id: 10 }, take: "sandbox" }] } } } } });
          else await ws.mergeBack({ force: true });
          await ws.destroy();
        } catch (error) {
          await ws.destroy({ discard: true }).catch(() => undefined);
          throw error;
        }
        // the app's price wins, and the peer's rename is silently lost: why the example resolves in objects
        expect(await query(files.inventory, "SELECT unit_cost_cents AS c, name FROM items WHERE id = 10")).toEqual([{ c: 1050, name: "Item 10" }]);
      });
    }
  });

  it("5. the peer moves again during resolution (burst 2); too few attempts stops and changes nothing", async () => {
    await withDir(async (dir) => {
      const { out } = quiet();
      const result = await run({ dataDir: dir, out });
      expect(result.refusals).toContain("rules");   // the loop went round again after burst 2 and still ended clean
      expect(result.outcome).toBe("merged");
    });
    await withDir(async (dir) => {
      const { out } = quiet();
      await expect(run({ dataDir: dir, out, attempts: 3 })).rejects.toThrow(/gave up after 3 merge attempts/);
      const f = filesIn(dir);
      await noSandboxes(f);
      for (const id of DB_IDS) expect((await query(f[id], "SELECT count(*) AS c FROM dolt_log WHERE message LIKE 'Merge ws-soph-0001%'"))[0]?.c).toBe(0);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c FROM items WHERE id = 10")).toEqual([{ c: 1100 }]);   // the peer's value: the app landed nothing
    });
  });

  it("6. idempotent startup: the second run only reads", async () => {
    await withDir(async (dir) => {
      const first = quiet();
      await run({ dataDir: dir, out: first.out });
      const before = await heads(filesIn(dir));
      const second = quiet();
      const result = await run({ dataDir: dir, out: second.out });
      expect(result.outcome).toBe("read-only");
      const text = second.lines.join("\n");
      expect(text.match(/DATABASE [a-z]+: already there/g)?.length).toBe(3);
      expect(text).toContain("STAGING branch: already there");
      expect(text).toContain("MIGRATION: every database is already at schema v2");
      expect(text).toContain("HOUSEKEEPING: 0 leftover sandbox(es)");
      expect(text).toContain("ALREADY APPLIED");
      expect(await heads(filesIn(dir))).toEqual(before);
      await noSandboxes(filesIn(dir));
    });
  });

  it("7. library refusals: UNSAVED_WORK, the guard, and a review that rejects an unexpected table", async () => {
    await withDir(async (dir) => {
      const files = filesIn(dir);
      await ensureDatabases(files);
      const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
      try {
        for (const id of DB_IDS) await ws.attachInstance(id, files[id]);
        await ws.executeInstance("inventory", "UPDATE items SET name = 'x' WHERE id = 1");
        await expect(ws.previewMerge()).rejects.toSatisfy((e: unknown) => e instanceof LibraryError && e.code === "UNSAVED_WORK");
        await expect(ws.agentView().queryInstance("inventory", "SELECT dolt_commit('-Am', 'x')")).rejects.toSatisfy((e: unknown) => e instanceof LibraryError && e.code === "NOT_ALLOWED_IN_WORKSPACE");
        // the app changed a table it should not have (audit_log is hidden data): the review refuses
        await ws.executeInstance("partners", "UPDATE audit_log SET note = 'tampered' WHERE id = 1");
        await ws.saveWork("test");
        const { out } = quiet();
        await expect(reviewBeforeMerge({ ws, out, resolver: scriptedResolver() }, { inventory: ["items"], partners: ["suppliers"], purchasing: [] })).rejects.toBeInstanceOf(ReviewError);
      } finally {
        await ws.destroy({ discard: true });
      }
    });
  });

  it("7b. the retrying helper retries only retryable errors", async () => {
    let calls = 0;
    await expect(retrying(async () => { if (++calls === 1) throw Object.assign(new Error("busy"), { retryable: true }); return "ok"; })).resolves.toBe("ok");
    expect(calls).toBe(2);
    calls = 0;
    await expect(retrying(async () => { calls++; throw new Error("no"); })).rejects.toThrow("no");
    expect(calls).toBe(1);
  });

  it("counts the questions of the scripted run (3 row conflicts, 1 duplicate, 1 rule problem)", async () => {
    await withDir(async (dir) => {
      const resolver = countingResolver(scriptedResolver());
      const result = await run({ dataDir: dir, resolver, out: quiet().out });
      expect(result.outcome).toBe("merged");
      expect(resolver.asked).toEqual({ rows: 3, duplicates: 1, rules: 1 });
    });
  });

  it("8. spawned run of main.ts", async () => {
    await withDir(async (dir) => {
      const flags = Number(process.versions.node.split(".")[0]) < 23 ? ["--experimental-strip-types"] : [];
      const r = spawnSync(process.execPath, [...flags, "examples/sophisticated/main.ts", "--data", path.join(dir, "data")], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
      if (r.status !== 0 && /Cannot find (module|package)|ERR_MODULE_NOT_FOUND/.test(r.stderr)) throw new Error("the spawned run imports the built package: run `npm run build` first");
      expect(r.status, r.stderr).toBe(0);
      for (const needle of ["MERGE attempt 5: merged into main", "RESOLVED BY POLICY", "RULE PROBLEMS", "ok   the rules of section 4.4 hold"]) expect(r.stdout).toContain(needle);
      expect(r.stdout).not.toContain("FAIL");
    });
  });

  it("an unknown flag prints a usage line and exits with code 2", () => {
    const flags = Number(process.versions.node.split(".")[0]) < 23 ? ["--experimental-strip-types"] : [];
    const r = spawnSync(process.execPath, [...flags, "examples/sophisticated/main.ts", "--nope"], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage:");
  });
});

// ------------------------------------------------------------------------------------------------ milestone 2

import { WORKSPACE_AGENT_GUIDE } from "doltlite-workspace";
import { MapperError, ValidationError, compose, deserializeChangeSet, serializeChangeSet, tableOf } from "doltlite-workspace/mapper";
import { changesOf, loadGraphs } from "../../examples/sophisticated/graphs.ts";
import { migrate } from "../../examples/sophisticated/migrate.ts";
import { procurementMapping } from "../../examples/sophisticated/mappings.ts";
import { promoteStaging } from "../../examples/sophisticated/staging.ts";
import { agentResolver } from "../../examples/sophisticated/agent-resolver.ts";

const nodeFlags = Number(process.versions.node.split(".")[0]) < 23 ? ["--experimental-strip-types"] : [];
const spawnMain = (dir: string, args: string[]) =>
  spawnSync(process.execPath, [...nodeFlags, "examples/sophisticated/main.ts", "--data", dir, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });

const SCRIPTED: Pick<RunOptions, "expectMode"> = { expectMode: "scripted" };

async function runScripted(dir: string, extra: Partial<RunOptions> = {}): Promise<{ result: RunResult; lines: string[] }> {
  const { lines, out } = quiet();
  const result = await run({ dataDir: dir, out, ...extra });
  return { result, lines };
}

describe("sophisticated example, milestone 2", () => {
  it("14.1 crash after conflicts-resolved (spawned, exit 3); the restart asks only C7 and ends with milestone 1's data", async () => {
    await withDir(async (dir) => {
      const r = spawnMain(dir, ["--crash-after", "conflicts-resolved"]);
      expect(r.status, r.stderr).toBe(3);
      const job = JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) as { state: string; sandboxBranchName: string; peer: { burst1: string; burst2: string } };
      expect(job.state).toBe("conflicts-resolved");
      expect(job.peer).toEqual({ burst1: "done", burst2: "pending" });
      expect(job.sandboxBranchName).toMatch(/^ws-soph-/);
      const resolver = countingResolver(scriptedResolver());
      const { result, lines } = await runScripted(dir, { resolver, ...SCRIPTED });
      expect(result.resumed).toBe(true);
      expect(result.outcome).toBe("merged");
      expect(resolver.asked).toEqual({ rows: 0, duplicates: 0, rules: 1 });   // burst 2 had not happened yet: only C7
      expect(lines.join("\n")).toContain("the job's sandbox is kept (live)");
      expectAllChecksOk(result);
      await noSandboxes(filesIn(dir));
    });
  });

  it("14.1 crash after rules-fixed; the restart asks nothing", async () => {
    await withDir(async (dir) => {
      expect(spawnMain(dir, ["--crash-after", "rules-fixed"]).status).toBe(3);
      const resolver = countingResolver(scriptedResolver());
      const { result } = await runScripted(dir, { resolver, ...SCRIPTED });
      expect(resolver.asked).toEqual({ rows: 0, duplicates: 0, rules: 0 });
      expect(result.outcome).toBe("merged");
      expectAllChecksOk(result);
    });
  });

  it("14.1 crash inside the conflict step (after the sync): the stored decisions are re-applied on restart", async () => {
    await withDir(async (dir) => {
      expect(spawnMain(dir, ["--crash-after", "after-sync"]).status).toBe(3);
      const resolver = countingResolver(scriptedResolver());
      const { result, lines } = await runScripted(dir, { resolver, ...SCRIPTED });
      expect(lines.join("\n")).toContain("RESUME: a crash inside the conflict step");
      expect(resolver.asked).toEqual({ rows: 0, duplicates: 0, rules: 1 });
      expect(result.outcome).toBe("merged");
      expectAllChecksOk(result);
    });
  });

  it("14.1 crash after saved, then --abandon-job: every main head is untouched, no sandbox is left, and a fresh run still works", async () => {
    await withDir(async (dir) => {
      expect(spawnMain(dir, ["--crash-after", "saved"]).status).toBe(3);
      const f = filesIn(dir);
      const before = await heads(f);
      const abandoned = await runScripted(dir, { abandonJob: true });
      expect(abandoned.result.outcome).toBe("abandoned");
      expect(await heads(f)).toEqual(before);
      await noSandboxes(f);
      expect((JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8")) as { state: string }).state).toBe("abandoned");
      const fresh = await runScripted(dir, SCRIPTED);
      expect(fresh.result.outcome).toBe("merged");
      expectAllChecksOk(fresh.result);
    });
  });

  it("14.2 hints: a sandbox-overlap and a source-moved hint for inventory, and the colleague's merge lands before the app's", async () => {
    await withDir(async (dir) => {
      const { result } = await runScripted(dir);
      expect(result.hintLines.some((l) => /HINT inventory\.items: sandbox-overlap/.test(l))).toBe(true);
      expect(result.hintLines.some((l) => /HINT inventory\.\w+: source-moved/.test(l))).toBe(true);
      const log = await query(filesIn(dir).inventory, "SELECT committer, message FROM dolt_log WHERE message LIKE 'Merge ws-%'");   // newest first
      const order = log.map((r) => String(r.committer));
      expect(order.includes("Colleague")).toBe(true);
      expect(order.indexOf("Sophisticated App")).toBeLessThan(order.indexOf("Colleague"));   // the app merged last, on top of the colleague
    });
  });

  it("14.3 migration: v2 columns exist in every database", async () => {
    await withDir(async (dir) => {
      await runScripted(dir);
      const f = filesIn(dir);
      expect((await query(f.purchasing, "SELECT name FROM pragma_table_info('purchase_orders') ORDER BY name")).map((r) => r.name)).toEqual(["erp_ref", "expected_at", "id", "ordered_at", "status", "supplier_id"]);
      expect((await query(f.inventory, "SELECT name FROM pragma_table_info('items') ORDER BY name")).map((r) => r.name)).toContain("thumbnail");
      for (const id of DB_IDS) expect(await query(f[id], "SELECT max(v) AS v FROM schema_version")).toEqual([{ v: 2 }]);
    });
  });

  it("14.3 a schema conflict during the migration: undo our column, merge, then take another name", async () => {
    await withDir(async (dir) => {
      const files = filesIn(dir);
      await ensureDatabases(files);
      const { lines, out } = quiet();
      const result = await migrate(files, out, {
        beforeMerge: async () => { await edit(files.purchasing, ["ALTER TABLE po_lines ADD COLUMN note INTEGER"], "colleague: po_lines.note INTEGER"); }
      });
      expect(result.schemaConflict.join()).toContain("different definitions");
      expect(lines.join("\n")).toContain("SCHEMA CONFLICT purchasing.po_lines");
      const cols = await query(files.purchasing, "SELECT name, type, \"notnull\" AS nn FROM pragma_table_info('po_lines') WHERE name IN ('note', 'line_note') ORDER BY name");
      expect(cols).toEqual([{ name: "line_note", type: "TEXT", nn: 1 }, { name: "note", type: "INTEGER", nn: 0 }]);   // the colleague's definition won; ours is line_note
      expect(await query(files.purchasing, "SELECT v, note FROM schema_version WHERE v = 2")).toEqual([{ v: 2, note: "note taken by another definition; using line_note" }]);
      for (const id of DB_IDS) expect((await query(files[id], "SELECT name FROM dolt_branches")).map((r) => r.name)).toEqual(["main"]);   // the migration left no sandbox
    });
  });

  it("14.4 / 14.5 value types, the refused second feed, the warehouse list and the persisted change set", async () => {
    await withDir(async (dir) => {
      const { result, lines } = await runScripted(dir, SCRIPTED);
      expectAllChecksOk(result);   // includes the exact bigint, the BLOB bytes and the complete warehouse list
      const text = lines.join("\n");
      expect(text).toContain("REFUSED second price feed");
      expect(text).toMatch(/"inventory.items" \{"id":10\}/);
      expect(await query(filesIn(dir).inventory, "SELECT unit_cost_cents AS c FROM items WHERE id = 10")).toEqual([{ c: 1075 }]);   // the refused feed wrote nothing
      expect((await query(filesIn(dir).inventory, "SELECT id FROM warehouses ORDER BY id")).map((r) => r.id)).toEqual(["wh-east", "wh-north", "wh-south", "wh-west"]);
      // the audit file: JSON-safe, and read back with deserializeChangeSet
      const audit = JSON.parse(fs.readFileSync(path.join(dir, "audit", "job-0001.json"), "utf8")) as { changeSet: unknown; decisions: unknown[] };
      expect(JSON.stringify(audit)).toContain("9007199254740993");
      const cs = deserializeChangeSet(audit.changeSet);
      const po = tableOf(cs, "purchasing", "purchase_orders");
      expect(po?.inserts.find((r) => r.id === 33)?.erp_ref).toBe(9007199254740993n);
      expect(JSON.stringify(serializeChangeSet(cs))).toBe(JSON.stringify(audit.changeSet));
      expect(audit.decisions.length).toBeGreaterThan(0);
      expect(fs.readdirSync(path.join(dir, "audit"))).toEqual(["job-0001.json"]);
    });
  });

  it("14.5 validation and mapper errors happen before any SQL runs", async () => {
    await withDir(async (dir) => {
      const files = filesIn(dir);
      await ensureDatabases(files);
      await migrate(files, () => undefined);
      const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
      try {
        for (const id of DB_IDS) await ws.attachInstance(id, files[id]);
        const g = await loadGraphs(ws);
        const line = g.orders.get(1)?.lines[0];
        expect(line).toBeDefined();
        if (line !== undefined) line.qty = 0;
        expect(() => changesOf(g)).toThrow(ValidationError);
        expect((await ws.status()).every((s) => s.uncommitted.length === 0)).toBe(true);   // nothing was written
        expect(() => compose(procurementMapping, {})).toThrow(MapperError);
      } finally {
        await ws.destroy({ discard: true });
      }
    });
  });

  it("14.6 the agent resolver decides like the scripted one, with only an agent view", async () => {
    await withDir(async (dir) => {
      const scripted = await runScripted(dir, SCRIPTED);
      await withDir(async (dir2) => {
        const agent = await runScripted(dir2, { decisions: "agent" });
        expect(agent.result.outcome).toBe("merged");
        expectAllChecksOk(agent.result);
        expect(agent.result.decisionsLog).toEqual(scripted.result.decisionsLog);
        const text = agent.lines.join("\n");
        expect(text).toContain(`WORKSPACE_AGENT_GUIDE (${WORKSPACE_AGENT_GUIDE.length} characters)`);
        expect(text).toContain("AGENT tried dolt_commit: refused with NOT_ALLOWED_IN_WORKSPACE");
        for (const table of ["items", "stock"]) {
          expect(await query(filesIn(dir2).inventory, `SELECT * FROM ${table} ORDER BY 1, 2`)).toEqual(await query(filesIn(dir).inventory, `SELECT * FROM ${table} ORDER BY 1, 2`));
        }
      });
    });
    await withDir(async (dir) => {
      const files = filesIn(dir);
      await ensureDatabases(files);
      const ws = new Workspace({ defaultSourceBranch: "main", committer: COMMITTER });
      try {
        await ws.attachInstance("inventory", files.inventory);
        const view = ws.agentView();
        expect("mergeBack" in view).toBe(false);
        expect("destroy" in view).toBe(false);
        expect("getInstance" in view).toBe(false);
        expect(typeof agentResolver(view, () => undefined).rowConflicts).toBe("function");
      } finally {
        await ws.destroy({ discard: true });
      }
    });
  });

  it("14.7 staging: the proposal lands in staging only; an administrator promotes it", async () => {
    await withDir(async (dir) => {
      const { result } = await runScripted(dir, SCRIPTED);
      expectAllChecksOk(result);
      const f = filesIn(dir);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c FROM items WHERE id IN (21, 22) ORDER BY id")).toEqual([{ c: 2100 }, { c: 2200 }]);
      expect(await promoteStaging(f, () => undefined)).toBe(true);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c FROM items WHERE id IN (21, 22) ORDER BY id")).toEqual([{ c: 2310 }, { c: 2420 }]);
      expect(await query(f.inventory, "SELECT unit_cost_cents AS c FROM items WHERE id = 10")).toEqual([{ c: 1075 }]);   // the app's and the peer's work is intact
    });
  });

  it("14.8 the read-only second run reads through getInstance and detaches partners", async () => {
    await withDir(async (dir) => {
      await runScripted(dir);
      const second = await runScripted(dir);
      expect(second.result.outcome).toBe("read-only");
      expect(second.lines.join("\n")).toMatch(/rows read directly/);
    });
  });

  it("14.8 an unknown crash state exits with code 2", () => {
    expect(spawnSync(process.execPath, [...nodeFlags, "examples/sophisticated/main.ts", "--crash-after", "nope"], { cwd: ROOT, encoding: "utf8" }).status).toBe(2);
  });
});
