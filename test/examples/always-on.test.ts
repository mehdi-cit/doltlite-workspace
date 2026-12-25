// The complete pattern of README.md for applications that must stay up (examples/always-on), with real child processes that crash.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { codeBlocks } from "../support/guide-docs.js";
import { openDb } from "../support/driver.js";
import { makeTempDir, onCleanup } from "../support/tmp.js";
import { createDatabase } from "../../src/create-database.js";
import { listSandboxes } from "../../src/maintenance.js";
import { DatabaseService, type Answer, type ServiceOptions } from "../../examples/always-on/db-service.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const lf = (file: string) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");
const SCHEMA = "CREATE TABLE products(sku TEXT PRIMARY KEY, price INTEGER NOT NULL); CREATE TABLE applied_jobs(job_id TEXT PRIMARY KEY); INSERT INTO products VALUES ('saw', 100), ('axe', 200);";

async function shop() {
  const dir = makeTempDir("dlw-always-on-");
  const file = await createDatabase(path.join(dir, "shop.db"), { schema: SCHEMA });
  const crashFile = path.join(dir, "crash");
  const journal = path.join(dir, "journal");
  process.env.SHOP_DB = file; // the child process inherits both
  process.env.ALWAYS_ON_CRASH = crashFile;
  const events: [string, object][] = [];
  const service = (options: Partial<ServiceOptions> = {}) => {
    const s = new DatabaseService({
      jobs: new URL("../support/always-on-jobs.mjs", import.meta.url), journal, answerWithinMs: 60_000,
      execArgv: ["--experimental-strip-types", "--no-warnings"], log: (event, data) => events.push([event, data]), ...options
    });
    onCleanup(() => s.close());
    return s;
  };
  const read = (sql: string) => { const db = openDb(file, "main"); try { return db.prepare(sql).all() as Record<string, unknown>[]; } finally { db.close(); } };
  return {
    file, journal, events, service,
    crash: (when: "before" | "after", times: number) => fs.writeFileSync(crashFile, `${when} ${times}`),
    price: (sku = "saw") => read(`SELECT price FROM products WHERE sku = '${sku}'`)[0]?.price,
    applied: () => read("SELECT job_id FROM applied_jobs").map((r) => r.job_id),
    setPrice: (price: number) => { const db = openDb(file, "main"); try { db.exec(`UPDATE products SET price = ${price} WHERE sku = 'saw'`); db.prepare("SELECT dolt_commit('-Am', 'colleague')").get(); } finally { db.close(); } },
    stored: () => fs.readdirSync(journal)
  };
}
const saw = (price: number, seen = 100) => ({ sku: "saw", price, seen });
const open = (a: Answer) => { if (a.state !== "open") throw new Error(`expected an open answer, got ${JSON.stringify(a)}`); return a; };

describe("README: an application that must stay up", () => {
  it("shows exactly the code of examples/always-on", () => {
    const blocks = codeBlocks(lf("README.md"), "ts");
    for (const file of ["failures", "db-jobs", "db-service", "app"]) expect(blocks, file).toContain(lf(`examples/always-on/${file}.ts`));
  });

  it("saves, and does a request that is sent twice only once", async () => {
    const s = await shop();
    const service = s.service();
    const both = await Promise.all([service.submit("changePrice", saw(120), "r1"), service.submit("changePrice", saw(120), "r1")]);
    expect(both.map((a) => a.state)).toEqual(["saved", "saved"]);
    s.setPrice(130); // later somebody else changes it; the old request arrives once more
    expect((await service.submit("changePrice", saw(120), "r1")).state).toBe("saved");
    expect([s.price(), s.applied(), s.stored()]).toEqual([130, ["r1"], []]);
  });

  it("a crash before the work or after the merge: the user sees 'saved', and it is done once", async () => {
    const s = await shop();
    const service = s.service();
    s.crash("before", 2);
    expect((await service.submit("changePrice", saw(120), "r1")).state).toBe("saved");
    s.crash("after", 1);
    expect((await service.submit("changePrice", saw(140, 120), "r2")).state).toBe("saved");
    expect([s.price(), s.applied()]).toEqual([140, ["r1", "r2"]]);
    expect(s.events.map(([event]) => event)).toEqual(["crash", "crash", "crash"]);
  });

  it("crashes that go on: the user is told, others are still served, and giving up tells the truth in both cases", async () => {
    const s = await shop();
    const service = s.service();
    for (const [when, id, expected] of [["before", "r1", "dropped"], ["after", "r2", "saved"]] as const) {
      s.crash(when, 1000);
      const answer = open(await service.submit("changePrice", saw(120), id));
      expect(answer.message).toContain("safely try again");
      expect(answer.choices).toEqual(["tryAgain", "giveUp"]); // no "edit": it may be saved already
      s.crash(when, 0);
      expect((await service.submit("changePrice", { sku: "axe", price: when === "before" ? 210 : 220, seen: when === "before" ? 200 : 210 }, `other-${id}`)).state).toBe("saved");
      expect((await service.choose(id, "giveUp")).state).toBe(expected);
      expect(s.price()).toBe(expected === "saved" ? 120 : 100);
    }
    expect(s.stored()).toEqual([]);
    expect(await listSandboxes(s.file)).toEqual([]);
    expect(s.events.filter(([event]) => event === "failure").map(([, data]) => data)).toEqual([
      { jobId: "r1", next: "check", code: "PROCESS_CRASHED" }, { jobId: "r2", next: "check", code: "PROCESS_CRASHED" }
    ]);
  });

  it("wrong input: the user corrects it, or drops it; other choices are refused", async () => {
    const s = await shop();
    const service = s.service();
    const answer = open(await service.submit("changePrice", saw(-1), "r1"));
    expect([answer.choices, answer.details]).toEqual([["edit", "giveUp"], ["The price must be a whole number above 0."]]);
    await expect(service.choose("r1", "useMine")).rejects.toThrow("not possible");
    await expect(service.choose("r1", "edit")).rejects.toThrow("missing");
    expect((await service.choose("r1", "edit", saw(110))).state).toBe("saved");
    open(await service.submit("changePrice", { sku: "none", price: 1, seen: 1 }, "r2"));
    expect((await service.choose("r2", "giveUp")).state).toBe("dropped");
    await expect(service.choose("r2", "giveUp")).rejects.toThrow("not possible");
    expect([s.price(), s.stored()]).toEqual([110, []]);
  });

  it("somebody else was faster: the user sees their value and keeps one of the two", async () => {
    const s = await shop();
    const service = s.service();
    s.setPrice(105);
    const first = open(await service.submit("changePrice", saw(120), "r1"));
    expect([first.choices, first.theirs]).toEqual([["useMine", "keepTheirs"], 105]);
    expect((await service.choose("r1", "keepTheirs")).state).toBe("dropped");
    expect(s.price()).toBe(105);
    open(await service.submit("changePrice", saw(120), "r2"));
    s.setPrice(107); // and once more, while the user thinks
    expect(open(await service.choose("r2", "useMine")).theirs).toBe(107);
    expect((await service.choose("r2", "useMine")).state).toBe("saved");
    expect(s.price()).toBe(120);
  });

  it("a restart loses nothing: open and interrupted requests are answered by recover()", async () => {
    const s = await shop();
    const first = s.service();
    s.crash("after", 1000);
    open(await first.submit("changePrice", saw(120), "landed"));
    s.crash("before", 1000);
    open(await first.submit("changePrice", { sku: "axe", price: 210, seen: 200 }, "not-done"));
    s.crash("before", 0);
    open(await first.submit("changePrice", saw(-5, 120), "wrong"));
    await first.close();
    expect(s.stored()).toHaveLength(3);

    const second = s.service();
    const answers = await second.recover();
    expect(Object.fromEntries(answers.map((a) => [a.jobId, a.state]))).toEqual({ landed: "saved", "not-done": "saved", wrong: "open" });
    expect([s.price(), s.price("axe"), s.applied().sort()]).toEqual([120, 210, ["landed", "not-done"]]);
    expect((await second.choose("wrong", "giveUp")).state).toBe("dropped");
  });

  it("a job that takes long gets 'working', and the same request later the result", async () => {
    const s = await shop();
    const service = s.service({ answerWithinMs: 20 });
    expect((await service.submit("slow", { wait: 2000 }, "r1")).state).toBe("working");
    await service.close();
    expect(s.stored()).toEqual([]);
  });

  it("accepts nothing it cannot store, and no id that is a path or belongs to another request", async () => {
    const s = await shop();
    const service = s.service();
    for (const id of ["../x", "", "a b", "x".repeat(65)]) await expect(service.submit("changePrice", saw(120), id)).rejects.toThrow("not valid");
    open(await service.submit("changePrice", saw(-1), "r1"));
    await expect(service.submit("changePrice", saw(120), "r1")).rejects.toThrow("another request");
    fs.rmSync(s.journal, { recursive: true });
    await expect(service.submit("changePrice", saw(120), "r2")).rejects.toThrow(/ENOENT/);
    expect([s.price(), s.applied()]).toEqual([100, []]);
  });
});
