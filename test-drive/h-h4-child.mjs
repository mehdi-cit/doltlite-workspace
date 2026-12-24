// H4 child process: one resource-abusive call, run by the parent (h.mjs H4). Prints one JSON line. Args: mode file sandbox
import { L } from "./lib.mjs";
const [, , mode, file, sandbox] = process.argv;
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: { name: "H4 child", email: "h4.test-drive@example.invalid" }, sandboxBranchName: sandbox });
await ws.attachInstance("shop", file);
const t0 = Date.now();
const out = { mode };
try {
  switch (mode) {
    case "endless-read":
      out.result = await ws.queryInstance("shop", "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT count(*) AS n FROM c");
      break;
    case "endless-write":
      await ws.executeInstance("shop", "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) INSERT INTO log(v) SELECT CAST(n AS TEXT) FROM c");
      break;
    case "rows": {
      const rows = await ws.queryInstance("shop", "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3000000) SELECT n, 'row ' || n AS t FROM c");
      out.rows = rows.length;
      break;
    }
    case "deep":
      out.result = await ws.queryInstance("shop", `SELECT ${"(".repeat(5000)}1${")".repeat(5000)} AS v`);
      break;
    case "bigparam": {
      const big = await ws.queryInstance("shop", "SELECT length(?) AS n", ["x".repeat(1_000_000)]);
      out.bigParamLength = big[0].n;
      const many = Array(40000).fill("?").join(",");
      out.manyParams = await ws.queryInstance("shop", `SELECT ${many}`, Array(40000).fill(1)).then(() => "ok", (e) => e.code ?? e.name);
      break;
    }
    case "bigbatch": {
      const n = 200_000;
      await ws.executeBatch("shop", Array.from({ length: n }, (_, i) => ({ sql: "INSERT INTO log(id, v) VALUES (?, ?)", params: [i + 1, `v${i}`] })));
      out.logRows = (await ws.queryInstance("shop", "SELECT count(*) AS n FROM log"))[0].n;
      const bad = Array.from({ length: n }, (_, i) => ({ sql: "INSERT INTO log(id, v) VALUES (?, ?)", params: [i + 1, "dup"] }));
      out.failedBatch = await ws.executeBatch("shop", bad).then(() => "ok", (e) => e.code ?? e.name);
      out.logRowsAfterFailedBatch = (await ws.queryInstance("shop", "SELECT count(*) AS n FROM log"))[0].n;
      break;
    }
    default: throw new Error(`unknown mode ${mode}`);
  }
  out.ok = true;
} catch (e) {
  out.ok = false; out.code = e?.code ?? e?.name; out.message = String(e?.message ?? e).slice(0, 200);
}
out.ms = Date.now() - t0;
console.log(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
await ws.destroy({ discard: true });
