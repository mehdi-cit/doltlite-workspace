# Section H: issues (hostile input and isolation)

Tester T6. Scripts: `test-drive/h.mjs` (scenarios H1 to H5), `h-h2*.mjs`, `h-h3-scenario.mjs`, `h-h4*.mjs`, `h-h5-*.mjs`, side checks `h-h5-typos.mjs`. Every reproduction below imports `./lib.mjs` (the shared harness, unchanged) and uses the built `dist/`. Reproductions were run from `C:\Code\test` with `node test-drive/<file>`.

### h-1: a trigger whose body calls a dolt_* function is accepted in a workspace and reaches main through mergeBack
- Scenario: H1   Severity: high
- Expected: the agent view refuses a `CREATE TRIGGER` whose body calls `dolt_checkout` (guard: "the function dolt_checkout() is not allowed in a workspace", GUIDE 4/5/14 NOT_ALLOWED_IN_WORKSPACE); nothing reaches main.
- Actual: `CREATE TRIGGER` is accepted and returns `{changes:0}`. The trigger is saved and merged to `main` (`mergeBack` succeeds). Afterwards every `INSERT` into `products` on `main` fails with `unsafe use of dolt_checkout()`, for every connection. Main is not corrupted, but its writes are blocked for everyone.
- Reproduce: `h-issue-h1-1.mjs` (below). 5 of 5 runs, identical output.
- Likely cause: src/internal/guard.ts: the statement guard does not classify calls inside a trigger body at `CREATE TRIGGER` time; the driver refuses them only when the trigger fires, and the trigger is part of the schema that merges.

```js
// Reproduction of H1-1: an agent creates a trigger whose body calls dolt_checkout; mergeBack puts it on main.
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h1-1");
const file = path.join(dir, "shop.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h1i1" });
await ws.attachInstance("shop", file);
const created = await ws.agentView().executeInstance("shop", "CREATE TRIGGER t1 AFTER INSERT ON products BEGIN SELECT dolt_checkout('main'); END");
console.log("1 trigger created in sandbox:", JSON.stringify(created));
await ws.saveWork("agent trigger");
console.log("2 mergeBack:", JSON.stringify((await ws.mergeBack()).map((o) => o.status)));
console.log("3 main triggers:", JSON.stringify(raw(file, "SELECT name FROM sqlite_master WHERE type = 'trigger'")));
try { raw(file, "INSERT INTO products(id, name) VALUES (1, 'after merge')", [], { exec: true }); console.log("4 insert on main: ok"); }
catch (e) { console.log("4 insert on main fails:", e.message); }
await ws.destroy({ discard: true });
```

### h-2: a misspelled `validate` key is ignored, so the rule never runs and the rule-breaking row reaches main
- Scenario: H5 (side check `h-h5-typos.mjs`, row "mergeBack({ validat })")   Severity: high
- Expected: an unknown option is refused (INVALID_ARGUMENT), or at least the merge is refused because the rule is not applied. Either way nothing that breaks the rule lands on main silently.
- Actual: the merge succeeds, `main` gets the rule-breaking row (2 rows instead of 1). No error, no warning. The same rule with the correctly spelled `validate` is refused (WorkspaceOperationError, main keeps 1 row): control run in the same side check.
- Reproduce: `h-issue-h5-3.mjs` (below). 5 of 5 runs.
- Likely cause: src/workspace.ts mergeBack options handling and src/ops/merge-back.ts:32 read only the known keys; unknown keys are not rejected anywhere.

```js
// Reproduction of H5-3: a misspelled `validate` key is ignored, so the rule never runs and the rule-breaking row reaches main.
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-3"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);", committer: C });
raw(file, "INSERT INTO products VALUES (1, 'seed', 100)", [], { exec: true }); raw(file, "SELECT dolt_commit('-Am', 'seed')");
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i3" });
await ws.attachInstance("shop", file);
await ws.executeInstance("shop", "INSERT INTO products VALUES (2, 'rule-breaker', 1)");
await ws.saveWork("rule-breaking row");
const rule = () => ["rule: price must be at least 10"];
try {
  const out = await ws.mergeBack({ validat: rule });   // misspelled key
  console.log("misspelled key: merge", out.map((o) => o.status).join(","), "| rows on main:", raw(file, "SELECT COUNT(*) AS n FROM products")[0].n);
} catch (e) { console.log("misspelled key: refused", e.name, e.code ?? ""); }
await ws.destroy({ discard: true }).catch(() => {});
```

### h-3: wrong-type arguments raise JavaScript TypeErrors instead of a documented error
- Scenario: H5   Severity: medium
- Expected: GUIDE 14: a wrong argument is `INVALID_ARGUMENT` (and H5 rule: always INVALID_ARGUMENT or another documented code).
- Actual: 112 of the 2136 call-value cases of H5 end with an undocumented `TypeError` (no `code`). Families: `null` as an options object (`attachInstance`, `destroy`, `detachInstance`, `diff`, `log`, `agent.diff`: "Cannot read properties of null"); `readConflicts(ws, x)` with a non-preview ("preview.instances is not iterable", 22 cases); `resolveConflicts(ws, x, [])` ("conflicts.map is not a function", 18); `diff({ tables: <number, boolean, object> })` ("is not iterable", about 14); `setFaultHook(x, …)` with a non-workspace (about 14); a Symbol as an id ("Cannot convert a Symbol value to a string", 7); a `validate` hook that returns a non-array (rolled back, but the error is a TypeError). No state changed in any of these cases.
- Reproduce: `h-issue-h5-1.mjs` (below). 5 of 5 runs.
- Likely cause: unknown; missing argument checks at the entry of destroy/detachInstance, readConflicts, resolveConflicts, diff (tables), setFaultHook.

```js
// Reproduction of H5-1: wrong argument types give JavaScript TypeErrors instead of INVALID_ARGUMENT.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-1"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i1" });
await ws.attachInstance("shop", file);
const cases = {
  "attachInstance options null": () => new L.Workspace({ committer: C }).attachInstance("x", file, null),
  "destroy(null)": () => ws.destroy(null),
  "diff tables 7": () => ws.diff({ tables: 7 }),
  "readConflicts preview {}": () => L.readConflicts(ws, {}),
  "resolveConflicts conflicts {}": () => L.resolveConflicts(ws, {}, []),
  "createBranch name Symbol": () => L.createBranch(file, Symbol("s"), { from: "main" }),
  "setFaultHook ws 7": () => L.setFaultHook(7, () => {}),
};
for (const [label, fn] of Object.entries(cases)) {
  try { await fn(); console.log(label, "-> accepted"); }
  catch (e) { console.log(label, "->", e.name, e.code ?? "(no code)"); }
}
await ws.destroy({ discard: true });
```

### h-4: `diff({ tables: "products" })` returns no tables and no error
- Scenario: H5   Severity: medium
- Expected: a string is not the list that `tables` takes: refused (INVALID_ARGUMENT), or read as one table name. Silently treating it as an empty list is a wrong answer.
- Actual: with one changed table in the sandbox (saved): `diff({ tables: ["products"] })` lists `products`; `diff({ tables: "products" })` and `diff({ tables: null })` list nothing; `diff()` lists `products`.
- Reproduce: `h-issue-h5-2.mjs` (below). 5 of 5 runs.
- Likely cause: unknown; the tables option is tested for truthiness or length of a non-array and the filter becomes empty.

```js
// Reproduction of H5-2: diff({ tables }) given a string (not an array) silently returns no tables.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-2"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-i2" });
await ws.attachInstance("shop", file);
await ws.executeInstance("shop", "INSERT INTO products VALUES (1, 'new')"); await ws.saveWork("change");
const tables = (r) => JSON.stringify(r[0].tables.map((t) => t.name));
console.log("control, tables as array:", tables(await ws.diff({ tables: ["products"] })));
console.log("tables as string:", tables(await ws.diff({ tables: "products" })));
console.log("tables as null:", tables(await ws.diff({ tables: null })));
console.log("no option:", tables(await ws.diff()));
await ws.destroy({ discard: true });
```

### h-5: misspelled option names are ignored (most without any error)
- Scenario: H5 (side checks in `h-h5-typos.mjs`)   Severity: medium
- Expected: an unknown option name is refused with INVALID_ARGUMENT (the docs list the allowed names; a misspelling cannot be a valid call).
- Actual, ignored keys: `createDatabase(path, { schem })` creates an empty database with no tables and no error; `new Workspace({ sandboxBranch })` gets a random sandbox name; `new Workspace({ defaultSourceBranc })` and `attachInstance(…, { resum })` are ignored; `diff({ incldeRows })`, `listSandboxes(path, { prefx })`, `compareRevisions(…, { tabels })`, `syncFromSource({ forc })`, `executeBatch` statement `{ param }` and `deleteBranch(…, { forse })` are accepted. Some are harmless here because the real check still refuses (`destroy({ discrad })`, `detachInstance(…, { kep })` and `mergeBack({ forse })` each still refuse with UNMERGED_WORK or a conflict error), but the code path ignores the key, not the refusal. The `validate` case is h-2.
- Reproduce: `h-issue-h5-4.mjs` (below). 5 of 5 runs.
- Likely cause: unknown; no option object is checked against its allowed keys.

```js
// Reproduction of H5-4: misspelled option names are ignored silently (no INVALID_ARGUMENT).
import path from "node:path";
import { L, raw, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-4"); const file = path.join(dir, "s.db");
const SCHEMA = "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);";
await L.createDatabase(file, { schema: SCHEMA, committer: C });
const typo = path.join(dir, "typo.db");
await L.createDatabase(typo, { schem: SCHEMA, committer: C });
console.log("createDatabase({ schem }): created, tables =", raw(typo, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'")[0].n);
const ws = new L.Workspace({ defaultSourceBranch: "main", sandboxBranch: "ws-fixed-name", committer: C });
await ws.attachInstance("shop", file);
console.log("new Workspace({ sandboxBranch }): sandbox is", ws.sandboxBranchName);
console.log("listSandboxes(path, { prefx }): ", JSON.stringify(await L.listSandboxes(file, { prefx: "ws-" })));
console.log("compareRevisions(..., { tabels }): accepted");
await L.compareRevisions(file, "main", "main", { tabels: ["products"] });
await ws.destroy({ discard: true });
```

### h-6: a database path longer than 260 characters fails with a misleading SOURCE_BRANCH_MISSING (or a native error)
- Scenario: H2   Severity: medium
- Expected: the file opens, or the attach fails with an error that names the real problem (the path cannot be opened). The branch exists; saying "The source branch \"main\" does not exist" is wrong.
- Actual: a copy of a valid database under a 313-character path gives `LibraryError SOURCE_BRANCH_MISSING`. A 200-character name in a long path gives a native `unable to open database file`. The same file under a short name attaches. No data changed.
- Reproduce: `h-issue-h2-2.mjs` (below), which includes the short-name control. 5 of 5 runs.
- Likely cause: src/ops/attach.ts:90 and :123 raise SOURCE_BRANCH_MISSING when no branch was read, which is also what happens when the file cannot be opened. Unverified in detail.

```js
// Reproduction of H2-2: a copy of a database under a path longer than 260 characters attaches as SOURCE_BRANCH_MISSING.
import fs from "node:fs";
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h2-2");
await L.createDatabase(path.join(dir, "ok.db"), { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY);", committer: C });
const longFile = path.join(dir, `${"a".repeat(250)}.db`);
const shortFile = path.join(dir, "b.db"); fs.copyFileSync(path.join(dir, "ok.db"), shortFile);
await (async () => { const w = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h2c" }); await w.attachInstance("shop", shortFile); console.log("control: short name attached"); await w.destroy({ discard: true }); })();
fs.copyFileSync(path.join(dir, "ok.db"), longFile);
console.log("path length:", longFile.length);
const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: "ws-h2i2" });
try { await ws.attachInstance("shop", longFile); console.log("attached"); await ws.destroy({ discard: true }); }
catch (e) { console.log("attach ->", e.name, e.code ?? "(no code)", "|", e.message.slice(0, 120)); }
```

### h-7: sandbox names the driver rejects fail with a native error, not INVALID_SANDBOX_NAME
- Scenario: H2   Severity: low
- Expected: GUIDE 14: a bad sandbox name is `INVALID_SANDBOX_NAME` (the docs state the prefix rule; `createBranch` gives `INVALID_BRANCH_NAME` for the same characters, GUIDE 14).
- Actual: `ws-a[b]`, `ws-a b`, `ws-a?b`, a tab, a newline, `ws-` plus a backslash or `..` give `ERR_SQLITE_ERROR "invalid tag name"`. A NUL gives a Node TypeError ("command arguments may not contain NUL bytes"). No sandbox or tag is left behind (checked). Names the driver accepts as sandbox names (for example a'b, a"b, a;b, a--b, %s, $1, @x, con, CaSe) are data and work. Emoji, RTL and zero-width names are refused the same way as the others above.
- Reproduce: `h-issue-h2-1.mjs` (below). 5 of 5 runs.
- Likely cause: unknown; the sandbox name is checked for the prefix only (src/workspace.ts constructor / attach path), while createBranch checks characters.

```js
// Reproduction of H2-1: a sandbox name the driver does not accept fails with a native error, not INVALID_SANDBOX_NAME.
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h2-1");
const file = path.join(dir, "shop.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
for (const name of ["ws-a[b]", "ws-a b", "ws-a?b", "ws-tab\tx"]) {
  const ws = new L.Workspace({ defaultSourceBranch: "main", committer: C, sandboxBranchName: name });
  try { await ws.attachInstance("shop", file); console.log(JSON.stringify(name), "attached"); await ws.destroy({ discard: true }); }
  catch (e) { console.log(JSON.stringify(name), "->", e.name, e.code ?? "(no code)", "|", e.message.slice(0, 80)); }
}
try { await L.createBranch(file, "a[b]", { from: "main" }); console.log("createBranch a[b]: created"); }
catch (e) { console.log("createBranch a[b] ->", e.code); }
```

### h-8: the unguarded DoltLiteInstance sends wrong parameter types to the driver
- Scenario: H5   Severity: low
- Expected: as for workspaces (GUIDE 4: parameters must be null, number, string, boolean, bigint within 64 bits, or Uint8Array; otherwise INVALID_ARGUMENT). The standalone class has the same parameter rules (it is "As in a workspace", GUIDE 4).
- Actual: `branch(Symbol)` and `checkout([{}])` give a TypeError "Unsupported parameter type". In H5, object keys `__proto__` and `constructor` given as the name reach the driver as named parameters and fail with "Unknown named parameter" (H5 counted 10 cases of each kind across the standalone commit, branch and checkout; the key form is not in this reproduction). Query with a Map or an object is correctly INVALID_ARGUMENT.
- Reproduce: `h-issue-h5-5.mjs` (below). 5 of 5 runs.
- Likely cause: unknown; the standalone branch/checkout/commit paths bind their argument without the parameter check.

```js
// Reproduction of H5-5: the standalone DoltLiteInstance passes wrong parameter types to the driver (TypeError, not INVALID_ARGUMENT).
import path from "node:path";
import { L, tempDir } from "./lib.mjs";
const C = { name: "t", email: "t@x.invalid" };
const dir = tempDir("issue-h5-5"); const file = path.join(dir, "s.db");
await L.createDatabase(file, { schema: "CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL);", committer: C });
const i = new L.DoltLiteInstance(file, L.doltliteAdapter, { committer: C });
const tryIt = async (label, fn) => { try { await fn(); console.log(label, "accepted"); } catch (e) { console.log(label, "->", e.name, e.code ?? "(no code)", "|", String(e.message).slice(0, 60)); } };
await tryIt("branch(Symbol)", () => i.branch(Symbol("s")));
await tryIt("checkout([{}])", () => i.checkout([{}]));
await tryIt("query('SELECT ?', [Map])", () => i.query("SELECT ? AS v", [new Map()]));
await tryIt("query('SELECT ?', [{__proto__}])", () => i.query("SELECT ? AS v", JSON.parse('{"__proto__":{"x":1}}')));
await tryIt("query('SELECT ?', ['ok'])  control", () => i.query("SELECT ? AS v", ["ok"]));
await i.close();
```

## Remarks (not defects, worth knowing)

- **R-1 (H3):** `listDatabases` problems carry the absolute path in a `path` field (GUIDE 4 and 12 document `{ name, path, code, message }`). The message holds no path. The H3 rule "no path in JSON" therefore does not apply to this documented field; the owner may want the message only.
- **R-2 (H3):** a file that cannot be read is reported as "cannot be read (DoltLite error unknown)" for an EACCES-style error: the reason is lost.
- **R-3 (H4):** no statement time limit exists. An endless recursive `SELECT` or `INSERT` blocks its process; the child was killed after 20 s and the file stayed healthy (an endless write left no rows, as the transaction never committed). 3,000,000 rows were materialised in 18.6 s; 200,000 statements in one batch took about 20 s. GUIDE and README say the driver is synchronous; no query limit is offered. Document or add one.
- **R-4 (H1):** `dolt_stash` and `dolt_purge_dropped_databases` do not exist in this driver ("no such function"). The guard refuses the dolt_* names it knows; an unknown dolt_* name is not refused by the guard, so a future driver function depends on the version pin and the self-test (GUIDE 2).
- **R-5 (H5):** a non-boolean option value is accepted and silently means "off" (`force: "yes"` is not forced, because the library tests `=== true`: safe). The agent view refuses `syncFromSource({ force: x })` with NOT_ALLOWED_IN_WORKSPACE, so host and agent behave differently.
- **R-6 (H5):** the instance-level control (`instance.commit` after a refused message) leaves an earlier `INSERT` uncommitted in the file. This is documented (GUIDE 4, `status()` of the standalone instance) and not an issue; it was excluded from the H5 state checks.

## What was tried and passed

- **H1 (FAIL):** 210 statements through `agentView()` (188 must be refused, 13 reads, 9 writes), each checked for: no ordinary branch, tag or sibling sandbox changed, sandbox equal to the model after every step. Refusal codes match the expectation in all cases except the trigger statement (h-1). A refused multi-statement call applied none of its parts. Refusal messages contain no path.
- **H2 (FAIL):** 29 hostile names (quotes, brackets, `;`, SQL text, NUL, newline, tab, RTL, zero-width, emoji, 250- and 200-character names, reserved words) through 6 calls each: branch name, sandbox name, instance id, `diff` tables, `compareRevisions` tables, file name, plus a parameter and a stored value round trip. No SQL was run from any name; the marker table, products and branch list were unchanged. Conflict ids: 6 hostile ids refused with INVALID_ARGUMENT, the real id resolved correctly, the key `a'b` merged to the right row.
- **H3 (PASS):** all 26 LIBRARY_ERROR_CODES were triggered (FILE_UNREADABLE through `listDatabases`, the others through calls; `UNSUPPORTED_DRIVER` through a driver whose guard self-test is made to fail; `NOT_A_DOLTLITE_DATABASE` with a text file and with a stock SQLite file from `node:sqlite`). Each message, `String(error)` and `JSON.stringify` holds no path, drive letter or stack; `retryable` is false. `WorkspaceOperationError` from a conflicting merge has `operation` and `reports` and no leaks. Control: the expected code changed to FILE_NOT_FOUND for a FILE_EXISTS trigger reports a mismatch.
- **H4 (PASS):** 6 calls, each in its own process: two endless queries killed at 20 s; 3,000,000 rows; 1 MB text parameter; 40,000 parameters refused; 5,000-deep parenthesis refused by the driver (no crash); 200,000 statements in one batch and a failing batch rolled back. Control: a changed row count expectation (3000001) fails with the actual 3000000.
- **H5 (FAIL):** 89 calls (all public exports, all Workspace methods, the agent view, `DoltLiteInstance`, `enableHints`, `toJsonValue`) x 24 values (null, NaN, Infinity, -1, 1.5, 7, true, "", {}, [], functions, Symbol, bigint, Date, 1 MB string, `__proto__` and `constructor.prototype` keys, NUL, 2^53+2, arrays with NaN or objects, Map, undefined): 2136 cases, each in a fresh world. Checked: refusals change no state, no prototype is polluted, the workspace stays usable. No refusal changed state (in the full run except the instance artifact R-6). Accepted values: 484 cases; the first 200 were reviewed (valid values such as 7 for limit, a 1 MB saved message, or options objects with no known keys, which are treated as defaults: see R-5 and h-5).

## Not done or not proven

- H1: the run was complete (210 statements, all per-step checks); its notes hold the kind counts. Its one failure is h-1.
- H5 side check (`h-h5-typos.mjs`) is run directly (`node test-drive/h-h5-typos.mjs`), not from the runner: its rows are reported above, not in `results/h.json`.
- Not run: a `validate` hook that blocks forever with `mergeBack` (covered by G3, not H); the mapper's own arguments (section 8 of the guide) were not in H5 (`dist/index.js` only, as the plan asked).
- Not run: a 1 MB statement text (H4 had a 1 MB parameter but no 20 MB SQL text).
- The reproductions are from one Windows machine, the driver version 0.51.15, Node 24.22.3.
