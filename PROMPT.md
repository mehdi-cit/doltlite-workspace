# PROMPT: Implement `doltlite-workspace` in TypeScript

You are implementing a TypeScript library from a finished design. Read this whole prompt once before doing anything. Then work through the phases in section 10, in order, one at a time.

---

## 0. How to use this prompt

- This prompt tells you **how** to build the library: the process, project layout, tests and order of work.
- The **specification** tells you **what** to build: every behavior, type and error code.
- The **decision log** tells you **why**. Read an entry when the specification refers to it (for example "D27") and you need the reason.
- Work in phases (section 10). Each phase ends with a Definition of Done. Do not start a phase until the previous one is done.
- Keep `docs/PROGRESS.md` up to date (section 12). If the session is interrupted, a new session must be able to continue from it alone.
- **Serena (optional).** If Serena's tools are available in this session, use its symbol tools (find symbol, find references, replace symbol body) to navigate and refactor existing code once `src/` has real content. Do not run Serena's onboarding before Phase 1 is done, since there is nothing to index yet. `docs/PROGRESS.md` remains the single source of truth for progress: do not keep progress or decisions in Serena memories. If Serena is not available, ignore this paragraph.
- You should rarely need to ask the user anything. Section 4 lists the only situations where you stop and ask. In every other situation, follow this prompt and the specification, record what you did, and continue.

---

## 1. Mission

Build `doltlite-workspace`: a thin, ESM-only TypeScript library that developers import into their own Node.js or Bun applications to work on several local **DoltLite** database files at once. DoltLite is SQLite with Dolt-style version control (branches, commits, merges) exposed as SQL functions.

A `Workspace` gives each attached database file a private **sandbox branch**. Code (written by a developer, or run by an agent the developer controls) reads and writes the sandboxes, then calls group operations across all attached databases: `saveWork` (commit), `syncFromSource` (pull source changes into the sandboxes), `mergeBack` (merge every sandbox into its source branch, all or nothing), previews, status, diff and log.

The library is a pure code API. It never calls an LLM or any other third-party service. Agents use only this library, never DoltLite directly, and an **execution guard** enforces that.

---

## 2. Inputs and precedence

You start in a directory that contains only this prompt and a `design/` folder. You create the whole project from scratch in this directory (Phase 0). The inputs are:

1. `design/doltlite-workspace Specification v3.md`: the contract. Implement it exactly. Section numbers in this prompt (for example "spec 6.3") refer to it.
2. `design/doltlite-workspace Decision Log.md`: the reasons. Entries D1 to D41. Passages marked **[Superseded by Dnn …]** are history: never implement them.
3. `design/doltlite-docs/`: the DoltLite documentation pages (several `.md` files), the reference for DoltLite behavior.

Never edit the files in `design/`. Record any disagreement with them in `docs/DEVIATIONS.md`. If an input is missing, stop and tell the user which one.

**Precedence when documents disagree:**

| Topic | Winner |
|---|---|
| Library behavior, types, error codes | Newest Decision Log entry, then the specification. If they disagree, record it in `docs/DEVIATIONS.md` and follow the newest Decision Log entry. |
| Process, layout, tooling, test organization | This prompt |
| What DoltLite actually does | A probe test against the installed driver (Phase 0), then the DoltLite docs |

Do not rename public types, methods, options or error codes from the specification. Their names are part of the contract.

---

## 3. Non-negotiable rules

1. **Never weaken a safety mechanism to make a test pass.** This includes the execution guard (spec 3.5), `query_only`, the all-or-nothing merge, the refusals (`UNSAVED_WORK`, `SOURCE_DIRTY`, `UNMERGED_WORK`), `BEGIN IMMEDIATE`, and the mutex. Fix the root cause instead.
2. **Never delete, skip or loosen a test to make it pass**, unless the test itself is wrong. If it is, fix it and explain why in the commit message.
3. **Never invent DoltLite behavior.** If you are not sure what DoltLite does, write a probe (Phase 0 style) and observe it.
4. **SQL is always parameterized** (spec D32). Values are bound parameters. Identifiers go through the one `quoteIdent` helper. Never build SQL by concatenating caller input. Never use `eval` or `new Function`.
5. **No runtime dependencies** besides the peer dependency `@dolthub/doltlite`. Dev dependencies are limited to the list in section 5. Adding anything else requires a one-line justification in `docs/DEVIATIONS.md`. Pin every version exactly (no `^` or `~`).
6. **No top-level `await`** anywhere in `src/` (it would break `require()` of the package, spec D22). Test files may use it.
7. **Synthetic test data only.** Never use realistic names, emails or other personal data. Use values like `Customer 0001` or `sku-000123`. In code, comments and docs, say "personal data", never "PII".
8. **Raw DoltLite error messages are never rewritten** (spec section 7). Library errors are separate typed errors with a `code`.
9. **The library never logs.** No `console.*` in `src/`.
10. Commit at the end of every phase (section 12). Small intermediate commits are welcome.

---

## 4. When to stop and ask, and when to proceed

**Stop, write `docs/STOP_REPORT.md`, and ask the user** only in these cases:

| Situation | Why it matters |
|---|---|
| Probe P1 fails: `dolt_merge('--no-ff', '--no-commit', …)` inside `BEGIN IMMEDIATE` moves `HEAD` or leaves anything durable | The all-or-nothing `mergeBack` depends on it (spec test 1, D27) |
| Probe P2 fails: the driver has no `setAuthorizer`, or the authorizer is not called for `dolt_*` functions | The execution guard depends on it (spec test 28, D26) |
| Probe P3 fails: `BEGIN IMMEDIATE` does not take DoltLite's write lock at once | The in-transaction dirty check and the locking model depend on it (spec test 19, D24) |
| Probe P4 fails: after `ROLLBACK` of a prepared merge, the source branch's HEAD or working set changed | All-or-nothing depends on it (spec test 2) |
| `npm install @dolthub/doltlite` fails on this machine and cannot be fixed by documented prerequisites (Python 3 and a C++ toolchain for `node-gyp`) | Nothing can be tested |
| Any other finding that would force you to break a guarantee in section 3 | The design must change, which is the user's decision |

`STOP_REPORT.md` contains: what you ran (exact SQL or command), what you expected (with the spec or doc reference), what happened (exact output and error), and the options you see. Then stop working and tell the user.

**Proceed without asking** in every other case:

- A DoltLite detail differs from the docs but no guarantee is affected (a column name, an error message text, a return value type). Adapt, add a probe asserting the observed behavior, and record it in `docs/DEVIATIONS.md`.
- The driver's API differs in naming from `node:sqlite` (for example `columns()` vs another name). Hide it in the adapter and record it in `docs/DRIVER_API.md`.
- You must choose an internal detail the spec does not fix (a private helper's name, file split, backoff constants). Choose the simplest option and continue.
- A probe for a non-gate behavior fails (for example whether `dolt_merge('--abort')` ends the transaction). Record the result. The spec already avoids depending on it.

---

## 5. Tooling and project setup

### 5.1 Stack

- TypeScript, `strict: true`, plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noImplicitOverride`.
- ESM only: `"type": "module"`, `module` and `moduleResolution` set to `NodeNext`, target ES2022.
- Build with `tsc` only (no bundler). Output to `dist/`, with `.d.ts` files.
- Test runner: **Vitest** on Node, **`bun test`** on Bun. Same test files (see 9.2).
- Coverage: `@vitest/coverage-v8`.

### 5.2 Allowed dev dependencies

Pin exact versions (look up the current stable versions when you install):

| Package | Why |
|---|---|
| `typescript` | Compiler and type checking |
| `vitest` | Test runner on Node |
| `@vitest/coverage-v8` | Coverage thresholds |
| `@types/node` | Node type definitions |
| `@types/bun` | Bun type definitions (for the runtime switch in tests) |
| `@dolthub/doltlite` | Installed as a dev dependency for tests; declared as a **peer** dependency for users |

Nothing else (no ESLint, Prettier, tsx or ts-node). Type checking with `tsc --noEmit` is the lint step.

### 5.3 `package.json` essentials

```jsonc
{
  "name": "doltlite-workspace",
  "type": "module",
  "exports": {
    ".":       { "types": "./dist/index.d.ts",       "import": "./dist/index.js" },
    "./hints": { "types": "./dist/hints/index.d.ts", "import": "./dist/hints/index.js" }
  },
  "typesVersions": { "*": { "hints": ["dist/hints/index.d.ts"] } },
  "files": ["dist", "README.md"],
  "peerDependencies": { "@dolthub/doltlite": "<exact range decided in Phase 0>" },
  "engines": { "node": "<decided in Phase 0>", "bun": "<decided in Phase 0>" },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:unit": "vitest run test/unit",
    "test:probes": "vitest run test/probes",
    "test:integration": "vitest run test/integration",
    "test:scenarios": "vitest run test/scenarios",
    "test:coverage": "vitest run --coverage",
    "test:bun": "bun test test/unit test/probes test/integration test/scenarios",
    "test:smoke": "node test/smoke/run-smoke.mjs",
    "check": "npm run typecheck && npm run test:coverage && npm run test:bun"
  }
}
```

**Engine floor (decide in Phase 0):** Node `>=22.12.0`, or higher if the driver's own `engines` field requires it (`require()` of ESM is enabled by default from 22.12). Bun: the lowest version the driver supports, and at least the one you test on. Record the decision in `docs/DRIVER_API.md`.

### 5.4 Vitest configuration

- `test/**/*.test.ts` only.
- `pool: "forks"` (DoltLite uses native code and file locks; process isolation is safer than threads).
- Per-test timeout 20 s, hook timeout 20 s.
- Coverage on `src/**`, excluding `src/index.ts` (re-exports only). Thresholds: **lines 90, functions 90, branches 85, statements 90**. The coverage run fails below them.

---

### 5.5 Development platform

The developer works on **Windows x64** with Node 24. `@dolthub/doltlite` ships a prebuilt Windows x64 binary, so no compiler should be needed. If `npm install` tries to build from source anyway, stop and report the exact error (section 4). Do not install compilers yourself. Use PowerShell-compatible commands, or Node scripts, for anything you run. Avoid bash-only syntax in `package.json` scripts. Traps 23–25 (section 8) cover the Windows-specific behavior.

## 6. Repository layout

Create exactly this structure. One responsibility per file. Keep files under about 400 lines; split if they grow.

```
doltlite-workspace/
├─ package.json  tsconfig.json  tsconfig.build.json  vitest.config.ts  README.md
├─ docs/
│  ├─ PROGRESS.md        phase checklist and handoff notes (section 12)
│  ├─ DRIVER_API.md      what the installed driver actually exposes (Phase 0)
│  ├─ PROBE_RESULTS.md   observed DoltLite behavior, one entry per probe
│  ├─ DEVIATIONS.md      every difference from spec/docs and how it was handled
│  ├─ TRACEABILITY.md    spec test number and decision -> test file and test name
│  └─ STOP_REPORT.md     only if you had to stop (section 4)
├─ src/
│  ├─ index.ts                  public exports only (spec section 5)
│  ├─ errors.ts                 LibraryError (code), WorkspaceOperationError, retry classification
│  ├─ types.ts                  all public types from spec 5 and 6.6
│  ├─ adapter/
│  │  ├─ types.ts               IDatabaseConnection, IStatement, IDatabaseDriverAdapter, AuthorizerCallback
│  │  └─ doltlite-adapter.ts    doltliteAdapter: wraps @dolthub/doltlite, hides API differences
│  ├─ internal/
│  │  ├─ registry.ts            globalThis registry (formatVersion 1), mutex per canonical path
│  │  ├─ mutex.ts               async mutex, acquireMany (sorted), non-reentrant
│  │  ├─ queue.ts               per-connection FIFO job queue
│  │  ├─ busy.ts                busy slice, async retry with backoff, isBusy
│  │  ├─ sql.ts                 quoteIdent, isCommitHash, statement counting, parameter helpers
│  │  ├─ guard.ts               pure guard decision function + authorizer installer
│  │  ├─ json.ts                toJsonValue, integer normalization
│  │  ├─ naming.ts              sandbox name generation and validation, git branch rules
│  │  ├─ paths.ts               canonical paths, file: URI refusal, in-memory detection
│  │  └─ connection.ts          Conn: a connection + its queue + guard switch + busy-aware run helpers
│  ├─ instance.ts               DoltLiteInstance (standalone and workspace-owned)
│  ├─ workspace.ts              Workspace: public methods, delegates to ops/
│  ├─ ops/
│  │  ├─ attach.ts              attachInstance (spec 4.1–4.3, D29, D35)
│  │  ├─ teardown.ts            detachInstance, destroy (spec 6.5, D29)
│  │  ├─ query.ts               query, execute (spec 6.1)
│  │  ├─ save.ts                saveWork (spec 6.2, D28)
│  │  ├─ readonly.ts            listInstances, status, describe, diff, log (spec 6.6)
│  │  ├─ merge-engine.ts        shared prepare/decide/commit engine (spec 6.3, D27)
│  │  ├─ merge-back.ts          mergeBack, previewMerge (configures the engine)
│  │  ├─ sync.ts                syncFromSource, previewSync (configures the engine)
│  │  └─ resolve.ts             resolution plans: table level, row level (D30)
│  ├─ agent-guide.ts            WORKSPACE_AGENT_GUIDE (D38)
│  └─ hints/
│     ├─ index.ts               enableHints, Hints (spec section 8)
│     ├─ poll.ts                dolt_branches polling
│     └─ overlap.ts             table and row overlap computation
└─ test/
   ├─ support/
   │  ├─ t.ts                   runtime switch: re-exports describe/it/expect/hooks (9.2)
   │  ├─ tmp.ts                 per-test temp directories, cleanup
   │  ├─ fixtures.ts            create DoltLite fixture databases (driver directly, not the library)
   │  ├─ inspect.ts             ground-truth reader (driver directly, read-only)
   │  ├─ fake-driver.ts         scripted fake IDatabaseDriverAdapter for unit tests
   │  ├─ app-queries.ts         the "application" code used by scenarios (9.6)
   │  ├─ peer-process.mjs       child process that holds locks / writes as a peer
   │  └─ wait.ts                waitFor(condition, timeout) polling helper (no fixed sleeps)
   ├─ unit/                     pure functions and orchestration with the fake driver
   ├─ probes/                   DoltLite behavior through the raw driver (Phase 0)
   ├─ integration/              one area of the library per file, real DoltLite files
   ├─ scenarios/                multi-database end-to-end stories (9.6)
   └─ smoke/                    CommonJS and ESM consumer projects (Phase 8)
```

---

## 7. Architecture in brief

Read spec sections 3 and 4 for the full rules. This section gives the mental model.

- **`Conn`** (internal) wraps one driver connection. It owns one FIFO **queue**: every operation on that connection is a job, and a job runs to completion (including across `await`s) before the next starts. A transaction is one job.
- **Guard switch.** `Conn` installs the authorizer once and keeps a flag `guardActive`. Jobs that run caller SQL set it to `true` for their duration; library-internal jobs leave it `false`. The authorizer callback reads the flag and calls the pure decision function in `guard.ts`.
- **File mutex.** One async mutex per canonical file path, stored in the `globalThis` registry. Writers take the mutex first, then enqueue on the connection. Readers only enqueue. Multi-file operations call `acquireMany(paths)`, which sorts paths and acquires in order, then release everything in `finally`.
- **Per instance**: one **sandbox connection** (opened as `<file>@<sandbox>`, always on the sandbox branch) and, during merge-like operations and deletion, a short-lived **merge connection** (opened as `<file>@<source>`).
- **Busy handling** (spec 3.4, D33): native `busy_timeout` is a short slice; `busy.ts` retries at safe points asynchronously until `busyTimeoutMs`.
- **Merge engine** (`merge-engine.ts`): one implementation of lock → pre-checks → prepare (per instance) → decision → commit, configured by `mergeBack` (merge sandbox into source on the merge connection) and `syncFromSource` (merge source into sandbox on the sandbox connection). The two configurations differ only in the points listed in spec 6.4.

Layering: `workspace.ts` → `ops/*` → `instance.ts` / `internal/connection.ts` → `adapter/*`. `ops/` never imports the driver directly.

---

## 8. Traps: know these before you write code

Each trap has bitten designs like this one. The correct handling is given; the spec reference has details.

1. **`dolt_commit` inside a transaction opens a new one.** After every in-transaction `dolt_commit`, immediately run `COMMIT`. Otherwise the connection keeps DoltLite's write lock (D27).
2. **A conflicting merge throws.** Inside `BEGIN IMMEDIATE`, `dolt_merge` raises `Merge has N conflict(s)…` and leaves the transaction **open**. Catch it, check `conn.isTransaction`, then read `dolt_conflicts`. Any other error, or a closed transaction, is a real failure (D27).
3. **Check HEAD around the prepare merge.** Read `dolt_hashof('HEAD')` before and after `dolt_merge('--no-ff', '--no-commit', ?)`. If it moved, follow spec 6.3 step 3 (D27).
4. **Always `BEGIN IMMEDIATE`, never plain `BEGIN`**, for the prepare phase and multi-statement `execute` (D24).
5. **Never call `dolt_checkout(name)`.** It restores a *table* when `name` is a table name. Switch branches with `dolt_connect_branch(?)` or by opening `<file>@<branch>` (D19).
6. **Deleting a sandbox:** close (or move) the sandbox connection first, then run `dolt_branch('-d' | '-D', ?)` from a connection on the source branch (spec 6.5).
7. **`PRAGMA query_only` must be reset in `finally`**, also when the query throws (D9).
8. **Authorizers decide at prepare time.** Never reuse a prepared statement across a guard on/off switch. Do not cache caller statements at all. Internal statements may be cached in a separate cache that is only used with the guard off.
9. **SQLite function names are case-insensitive.** The guard must lowercase the function name before checking the allowlist: `DOLT_CHECKOUT(...)` is still refused. Same for table names in the write rules. For `SQLITE_FUNCTION`, SQLite passes the function name in the **second** argument (`arg2`); `arg1` is null. For `SQLITE_PRAGMA`, `arg1` is the pragma name and `arg2` the assigned value (null for a read). Confirm both in probe P02.
10. **Never run SQL inside the authorizer callback.** It must be a fast, pure decision.
11. **Bind refs as parameters.** `dolt_log(?)`, `dolt_diff_summary(?)`, `dolt_merge('--no-ff', '--no-commit', ?)`. Table names in `dolt_diff_<t>` and `dolt_conflicts_<t>` go through `quoteIdent('dolt_diff_' + t)` (D32). Probe P11 confirms binding works for table-valued functions; if it does not, use the fallback in D32.
12. **The mutex is not reentrant.** Internal helpers called while a mutex is held take an "already locked" path. Re-acquiring would deadlock.
13. **Pre-checks run after the locks are taken** (D27), never before.
14. **Busy waits block the event loop.** Native `busy_timeout` is `min(busyTimeoutMs, 100)`. Retry asynchronously. Raise the native timeout to `busyTimeoutMs` only for a single `COMMIT` statement (D33).
15. **Integers.** Read with big-integer mode on (`setReadBigInts(true)`) and convert safe values to `number`; keep `bigint` only when needed; JSON-encode `bigint` as a decimal string and BLOBs as `{ "$base64": … }` (D31).
16. **Statement counting** uses the prepared statement's `sourceSQL`: if the input minus `sourceSQL` contains anything other than whitespace, semicolons and comments, there are several statements (D34). A trigger body `CREATE TRIGGER … BEGIN … END;` is **one** statement. Write the unit test for that first.
17. **`saveWork` uses one call** in autocommit: `dolt_commit('-A', '--skip-empty', '-m', ?)`; result `0` means skipped (D28).
18. **Ignored tables** (`dolt_ignore`) are invisible to `dolt_status`. The unmerged guard compares `dolt_hashof_db('WORKING')` with `dolt_hashof_db('HEAD')` (D29).
19. **Branch names may contain `/` and `@`; file paths may contain `@`.** Keep path and branch as separate fields and build the open string in one helper. Mutex keys use the canonical path only (`fs.realpathSync`).
20. **The driver is synchronous.** Do not use worker threads. Wrap calls in the queue.
21. **Every connection gets the committer** (`dolt_config('user.name', ?)`, `dolt_config('user.email', ?)`) right after opening, if configured (D23).
22. **`dolt_status.staged` is `1`/`0`**: convert to boolean (D34).
23. **Windows: branch-in-use detection is unavailable.** On Windows, DoltLite cannot see that another connection has a branch checked out. `dolt_branch('-d', …)` then refuses a branch with *uncommitted changes* instead (spec 6.5, D19). Tests that expect the "in use in other sessions" refusal (P09, T08) must check `process.platform === "win32"` and assert the Windows behavior there. Record both behaviors in `PROBE_RESULTS.md`. Never weaken the library's own unmerged-work guard because of this.
24. **Windows: open files cannot be deleted.** A temp directory with an open DoltLite file fails to delete on Windows. Close every connection (workspaces, instances, `inspect.ts` readers, peer processes) before cleanup. `tmp.ts` removes directories with `fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })`.
25. **Windows: paths.** Use `node:path` and `fs.realpathSync.native` for canonical paths. Never hand-build paths with `/`. The `<file>@<branch>` open string uses the native path. Probe P23 also runs with a Windows path containing a space and an `@`. Peer processes are spawned with `process.execPath` and argument arrays, never through a shell.

---

## 9. Testing strategy

The goal is confidence that the library does what it is built for, on real DoltLite files, on Node and Bun. Write tests together with the code in every phase, never "later".

### 9.1 Test layers

| Layer | Folder | Talks to | Purpose |
|---|---|---|---|
| Unit | `test/unit` | Pure functions, or the library with `fake-driver.ts` | Exhaustive logic: guard decisions, naming, SQL helpers, JSON, retry classification, mutex/queue, busy retry with fake timers, resolution mapping, orchestration branches (for example "one instance conflicts → all roll back") |
| Probe | `test/probes` | The raw driver only | Pin down DoltLite behavior the library relies on. Doubles as a regression suite when the driver is upgraded |
| Integration | `test/integration` | The library + real DoltLite files | One feature area per file. Each spec test (1–37) is covered here or in scenarios |
| Scenario | `test/scenarios` | The library + several real DoltLite files + app code | End-to-end stories with multiple databases (9.6) |
| Smoke | `test/smoke` | The **built** package | `require()` and `import` from a CommonJS project and an ESM project (spec D22) |

### 9.2 One test suite, two runtimes

Test files import their test API from `test/support/t.ts`, never directly from `vitest` or `bun:test`. In Phase 0, implement `t.ts` like this and verify it on both runtimes:

```ts
// test/support/t.ts — test files may use top-level await; src/ may not.
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const api = isBun ? await import("bun:test") : await import("vitest");
export const { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } = api;
```

Use only the API subset both runners share: `describe`, `it`, `expect` with `toBe`, `toEqual`, `toMatchObject`, `toThrow`, `rejects`, `resolves`, `toBeDefined`, `toBeUndefined`, `toHaveLength`, `toContain`, `toBeGreaterThan`, `toBeLessThan`, plus the hooks. For fake timers in unit tests, inject a clock into `busy.ts` instead of using runner-specific fake timers.

### 9.3 Test support helpers

- **`tmp.ts`**: `makeTempDir()` creates a unique directory with `fs.mkdtemp` under the OS temp folder; `afterEach` removes it. Every test gets fresh files. No test depends on another test.
- **`fixtures.ts`** (uses the raw driver, never the library):
  - `createDoltliteDb(dir, name, { schema, seed })`: opens a new file with the driver (creating a DoltLite-format file), runs the schema and seed SQL, commits with `dolt_commit('-Am', 'seed')`, closes. Returns the absolute path.
  - `createStockSqliteDb(dir, name)`: creates a stock SQLite file. Use the bundled `doltlite` CLI from the driver package (`binPath()`, see `bindings.md`) with `'file:<path>?doltlite_engine=sqlite'`. If that is not available, record it and use the driver with the same URI if it accepts URIs.
  - `addSourceEdit(path, branch, sql)`: a peer writing directly to a branch (simulates "someone else changed the source").
- **`inspect.ts`**: ground truth. Opens `<file>@<branch>` read-only with the raw driver, runs a query, closes. Helpers: `rows(path, branch, sql)`, `tableHash(path, branch, table)` (`dolt_hashof_table`), `branchHead(path, branch)`, `branches(path)`, `log(path, range)`, `isDirty(path, branch)`. **Tests never verify the library with the library.** Assert with `inspect.ts`.
- **`fake-driver.ts`**: a scripted fake adapter for unit tests. It records every SQL string and its parameters, answers through a handler `(sql, params) => rows | runResult | throw`, tracks `isTransaction` from `BEGIN…`/`COMMIT`/`ROLLBACK`, stores the authorizer, and can raise errors shaped like the real driver's (same `code`/`errcode` fields as recorded in `DRIVER_API.md`).
- **`peer-process.mjs`**: a plain JavaScript child process using the raw driver. Commands over stdin/stdout as JSON lines: `open`, `beginImmediate`, `exec`, `commit`, `rollback`, `hold <ms>`, `exit`. Spawn it with `process.execPath`, so it runs on Node under Node and on Bun under Bun.
- **`wait.ts`**: `waitFor(fn, { timeoutMs, intervalMs })`. Never use fixed sleeps for synchronization.

### 9.4 Naming, traceability and coverage

- Integration and scenario test names start with the spec test numbers they cover: `it("[T01][T02] prepared merge leaves source untouched after rollback", …)`. Probes start with `[P01]` etc. Scenarios start with `[S01]` etc. and list the spec tests they cover.
- `docs/TRACEABILITY.md` has one table: spec test number (1–37) → test file → test names, and one table: decision (D1–D41) → tests that exercise it. **Every spec test number and every decision that defines behavior must appear.** Update it in each phase.
- Coverage thresholds (5.4) must hold from Phase 1 onward.
- Use short timeouts in tests (`busyTimeoutMs: 500` unless the test is about timing) so the suite stays fast.

### 9.5 What "well tested" means here

For every public method, cover: the happy path; each library error code it can throw; raw DoltLite errors passing through unchanged with `instanceId` and `retryable` attached; behavior with several instances where one fails (outcomes list, nothing extra changed); idempotent re-run where the spec promises it; and the JSON-serializability of every result (`JSON.parse(JSON.stringify(x))` deep-equals the result, after `toJsonValue` where applicable).

### 9.6 Multi-database scenario suite

This suite proves the library manages several DoltLite databases at once, including databases the application only **partly** uses (spec D41: the application queries only what it needs; the tables it ignores must pass through every operation unchanged). Implement it in Phase 7.

**Fixture databases** (create them with `fixtures.ts`; all data synthetic):

| File | How the app uses it | Tables |
|---|---|---|
| `catalog.db` | **Broadly**: reads and writes all tables with free SQL through `queryInstance`/`executeInstance` | `categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`; `products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, price_cents INTEGER NOT NULL CHECK(price_cents >= 0), image BLOB)`; `product_categories(product_id INTEGER REFERENCES products(id), category_id INTEGER REFERENCES categories(id), PRIMARY KEY(product_id, category_id))`. Seed: 20 categories, 500 products (some with a small BLOB), 800 links |
| `crm.db` | **Partly**: only through the app queries in `app-queries.ts`, touching `customers` (a subset of columns and rows) | Used: `customers(id TEXT PRIMARY KEY, display_name TEXT NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('free','pro','enterprise')), active INTEGER NOT NULL)`. Ignored by the app: `interactions(id INTEGER PRIMARY KEY, customer_id TEXT, kind TEXT, at TEXT)` with 5,000 rows; `campaigns(id INTEGER PRIMARY KEY, title TEXT, budget_cents INTEGER)` with 50 rows. Seed: 300 customers |
| `billing.db` | **Partly**: only through app queries on `invoices` | Used: `invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('draft','sent','paid')))`. Ignored: `ledger(id INTEGER PRIMARY KEY, amount INTEGER NOT NULL, note TEXT)` including amounts above `Number.MAX_SAFE_INTEGER`; `exports(id INTEGER PRIMARY KEY, payload BLOB)`. Seed: 1,000 invoices, 2,000 ledger rows, 10 exports |

**`app-queries.ts`** is plain application code built on the public `Workspace` API, written the way a developer would. It is not a library feature. It defines, for example:

- `listActiveCustomers(ws, tier)`: `SELECT id, display_name FROM customers WHERE active = 1 AND tier = ? ORDER BY id`
- `upgradeCustomer(ws, id, tier)`: `UPDATE customers SET tier = ? WHERE id = ?`
- `addCustomer(ws, id, name)`
- `openInvoicesFor(ws, customerId)`, `markInvoicePaid(ws, invoiceId)`, `createDraftInvoice(ws, customerId, totalCents)`

**Scenarios.** Each is one test file. Each verifies with `inspect.ts`, and each checks that **ignored tables are unchanged** by comparing `dolt_hashof_table` before and after, on the sandbox and on the source branch, unless the scenario deliberately changes them through a peer.

| ID | Story | Must assert | Covers |
|---|---|---|---|
| S01 | Happy path across three databases. Attach all three; the app edits `catalog.db` broadly and `crm.db`/`billing.db` through `app-queries.ts`; `status`; `saveWork`; `diff`; `log`; `previewMerge` (clean); `mergeBack`; `destroy` | Source branches contain exactly the intended changes; ignored tables unchanged everywhere; sandboxes deleted; outcomes JSON-serializable | T37, D3, D4, D15 |
| S02 | Peer changes an ignored table on a source branch (`interactions` on `crm.db`) while the app works; `syncFromSource`; `mergeBack` | No conflict; the peer's change survives on the source; the app's changes land; the sandbox received the peer's change after sync | T37, D18, D41 |
| S03 | Cross-database conflict, all or nothing. A peer edits `products` row 7 on `catalog.db`'s source; the app edits the same row in its sandbox, and edits `crm.db` and `billing.db` cleanly; `mergeBack` | Throws `WorkspaceOperationError` with a `ConflictReport` naming `catalog.db`/`products`; **no** source branch moved on **any** of the three files (compare `branchHead`); sandboxes intact | T01, T02, T10, D3, D14 |
| S04 | Resolving S03 three ways: (a) table-level plan `{ catalog: { tables: { products: "sandbox" } } }`; (b) row-level plan for row 7 taking `source`; (c) `force: true` | Each variant commits all three; the conflicting row has the expected value; non-conflicting source edits by the peer are kept (D3b) | T04, T34, D3a, D3b, D30 |
| S05 | Sync first, then merge back with a much smaller conflict risk: peer edits a different row of `invoices`; `previewSync`; `syncFromSource`; app continues; `mergeBack` | Sync creates a merge commit on the sandbox only; the source is untouched by sync; final merge clean | D18 |
| S06 | Refusals: unsaved sandbox work (`UNSAVED_WORK`), a dirty source branch made by a peer (`SOURCE_DIRTY`), unmerged work on `destroy` (`UNMERGED_WORK`), content in an ignored table (`dolt_ignore` pattern on `scratch_%`) on `destroy` | Each refusal changes nothing (heads, working sets, branch list) | D20, D27, D29, T32 |
| S07 | Agent escape attempts. A plain function standing in for an agent, given only the `Workspace`, tries: `dolt_checkout('main')`, `DOLT_CHECKOUT('main')`, `dolt_branch('-D', other sandbox)`, `dolt_commit`, `ATTACH`, `BEGIN`, `SAVEPOINT x`, `PRAGMA query_only=0` via `queryInstance`, a multi-statement `queryInstance`, an insert into `dolt_nonlocal_tables`, a write to `dolt_workspace_products` | Every attempt throws the documented error code (`NOT_ALLOWED_IN_WORKSPACE`, `TRANSACTION_CONTROL_NOT_ALLOWED`, `INVALID_ARGUMENT`); `active_branch()` is still the sandbox; nothing changed in any file | T28, D26, D39 |
| S08 | Two workspaces in one process on the same three files, each with its own sandbox, working in parallel (`Promise.all`); both `mergeBack` in opposite instance order | No deadlock; both sets of changes land; each sandbox only ever contained its own work | T14, D2 |
| S09 | Crash and recovery. Inject a failure after the first instance's commit in `mergeBack`'s commit phase (test-only hook, see Phase 5); create a new `Workspace` with the same sandbox name, `resume: true` on all instances; `mergeBack` again; also: `resume: true` on a file without the sandbox | Re-run finishes the remaining instances and skips the committed one; `SANDBOX_MISSING` creates nothing | T13, D3, D5, D35 |
| S10 | Cross-process contention. `peer-process.mjs` holds the write lock on `billing.db` for 1.5 s; the app calls `saveWork` with `busyTimeoutMs: 5000` while a 50 ms interval timer counts ticks | `saveWork` succeeds after the peer releases; the timer kept ticking during the wait (event loop not blocked); with `busyTimeoutMs: 300` the error is `retryable: true` | T12, T36, D33 |
| S11 | Values round-trip across databases: `products.image` BLOBs and `ledger.amount` above 2^53 read through `queryInstance`, and through `diff()` rows after an app change | Native rows: `Uint8Array` and `bigint`; JSON reports: `{ "$base64" }` and decimal strings; no precision loss | T35, D31 |
| S12 | Attach validation across a mixed set: a stock SQLite file, a missing path, a `file:` URI, a database with a `dolt_nonlocal_tables` rule, plus one good file | Each bad one throws its code (`NOT_A_DOLTLITE_DATABASE`, `FILE_NOT_FOUND`, `INVALID_ARGUMENT`, `UNSUPPORTED_DATABASE`) and leaves no stray branch; the good one attaches | T22, D24, D29, D34 |

---

## 10. Phases

Work through these in order. Each phase lists what to build, which tests to write, and its Definition of Done (DoD). The DoD of **every** phase also includes: `npm run typecheck` passes; all tests so far pass on Node (`npm test`) and Bun (`npm run test:bun`); coverage thresholds hold (from Phase 1); `docs/PROGRESS.md` and `docs/TRACEABILITY.md` are updated; one commit `phase N: <summary>`.

### Phase 0. Setup, driver discovery and probes

1. `git init`. Create `package.json`, `tsconfig.json` (strict settings from 5.1, includes `src` and `test`), `tsconfig.build.json` (only `src`, emits `dist`), `vitest.config.ts`, `.gitignore` (`node_modules`, `dist`, `coverage`).
2. Install the dev dependencies from 5.2 with exact versions.
3. **Discover the driver API.** Read the driver's `package.json` (`engines`, `exports`) and its TypeScript declarations in `node_modules/@dolthub/doltlite`. Write `docs/DRIVER_API.md` answering, with evidence (file and line):
   - How to open a database: constructor name and options (read-only, timeout, big integers, URI handling).
   - Statement API: `all`, `get`, `run`, `sourceSQL` (or equivalent), `columns()` (or equivalent), `setReadBigInts` (or equivalent), how named and positional parameters are bound.
   - Connection API: `exec`, `close`, `isTransaction` (or equivalent), **`setAuthorizer`** and the authorizer constants (`SQLITE_OK`, `SQLITE_DENY`, action codes such as `SQLITE_FUNCTION`, `SQLITE_ATTACH`, `SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT`, `SQLITE_PRAGMA`, `SQLITE_INSERT`, `SQLITE_UPDATE`, `SQLITE_DELETE`).
   - Error shape: which properties carry the SQLite result code and extended code (`code`, `errcode`, `errstr` or others), and what a busy error and a busy-snapshot error look like.
   - `binPath()` for the bundled CLI.
   - The engine floors you chose (5.3).
4. Implement `test/support/t.ts`, `tmp.ts`, `fixtures.ts`, `inspect.ts`, `wait.ts`, `peer-process.mjs`. Verify `t.ts` with one trivial test on Node and Bun.
5. **Write the probe suite** in `test/probes/`, using only the raw driver. Each probe asserts the documented behavior and writes an entry to `docs/PROBE_RESULTS.md` (probe id, what was run, observed result, matches docs yes/no). The gates (section 4) are marked **GATE**:

| Probe | What it checks | Spec test |
|---|---|---|
| **P01 GATE** | `dolt_merge('--no-ff', '--no-commit', ?)` inside `BEGIN IMMEDIATE`, for both a fast-forward-able and a diverged merge: `dolt_hashof('HEAD')` unchanged, merged rows visible in the transaction, `dolt_add('-A')` then `dolt_commit('-m', ?)` produce a two-parent merge commit | 1 |
| **P02 GATE** | `setAuthorizer` exists; it is called with `SQLITE_FUNCTION` for `dolt_checkout`, `dolt_commit`, `dolt_hashof`; returning `SQLITE_DENY` makes the statement fail at prepare; it is called for `ATTACH`, `BEGIN`, `SAVEPOINT`, `PRAGMA query_only = 0`, and writes to `dolt_nonlocal_tables` | 28 |
| **P03 GATE** | `BEGIN IMMEDIATE` on connection A makes a write on connection B (same file, other branch) fail with a busy error at once (B with a short busy timeout) | 19 |
| **P04 GATE** | `ROLLBACK` after a prepared conflicting merge: source HEAD and working set unchanged (`dolt_hashof_db('WORKING')` before/after), no rows in `dolt_constraint_violations` | 2 |
| P05 | Conflicting merge inside `BEGIN IMMEDIATE` raises `Merge has N conflict(s)…`, `isTransaction` is still true, `dolt_conflicts` readable; after `dolt_commit` inside a transaction, `isTransaction` is true and a follow-up `COMMIT` lets a peer write immediately | 29 |
| P06 | Whether `dolt_merge` refuses a dirty working set; whether `dolt_merge('--abort')` ends the transaction | 3, 5 |
| P07 | `dolt_branches.dirty` reflects another connection's uncommitted edit, and is visible inside a `BEGIN IMMEDIATE` transaction | 6 |
| P08 | `dolt_connect_branch(?)` switches branches; a table named like the target branch is untouched | 7 |
| P09 | `dolt_branch('-d', ?)`: refused while another connection (same process; and a peer process) has it checked out; refused when unmerged; `-D` works; merged is measured against the deleting connection's branch | 8 |
| P10 | Statement counting: `sourceSQL` of a multi-statement string, of a string with trailing comments, of a `CREATE TRIGGER … BEGIN … END;` | 11 |
| P11 | Bound ref arguments work for `dolt_log(?)`, `dolt_diff_<t>(?)`, `dolt_diff_summary(?)`, `dolt_diff_stat(?)`, `dolt_patch(?, ?)`, and scalar `dolt_merge(…, ?)`, `dolt_branch(?, ?)` | 31 |
| P12 | Busy-snapshot: a read transaction cannot upgrade after a peer committed; error shape recorded | 20 |
| P13 | A read-only connection on `<file>@<other>` sees the other branch's uncommitted rows, does not block a writer, and whether it blocks `dolt_branch('-d')` | 21 |
| P14 | `doltlite_engine()` values; a fresh DoltLite file has a default branch and an initial commit; a stock file opens as stock | 22 |
| P15 | `dolt_config` keys; committer recorded in `dolt_log` for commits and merge commits | 23 |
| P16 | `dolt_commit` return value on success; `dolt_commit('-A', '--skip-empty', '-m', ?)` returns `0` when nothing is staged; `dolt_status` columns | 24, 33 |
| P17 | Writing on a connection whose branch a peer deleted: error message; recovery with `dolt_connect_branch` | 25 |
| P18 | Whether `PRAGMA data_version` changes on a peer's branch or tag operation (informational) | 26 |
| P19 | `query_only` refuses `dolt_commit`, `dolt_branch` and an `INSERT`, with `attempt to write a readonly database` | 27, 18 |
| P20 | A `dolt_ignore`d table with content: `dolt_status` empty, `dolt_hashof_db('WORKING')` differs from `('HEAD')` | 32 |
| P21 | Per-row resolution mechanics: delete from `dolt_conflicts_<t>` keeps ours; writing theirs then deleting the conflict row; column names when a user column collides with a metadata column | 4, 34 |
| P22 | BLOB and integers above 2^53 with big-integer reading | 35 |
| P23 | Path with `@` in the directory name; branch names with `/` and `@` open the right file and branch | 16 |

6. If a GATE probe fails: stop (section 4). If another probe shows a difference from the docs: record it in `docs/DEVIATIONS.md`, decide per section 4, continue.

**DoD:** `docs/DRIVER_API.md` complete; all probes written and their results recorded; all GATE probes pass; probes pass on Node and Bun (a probe may record a runtime difference if it is not a gate).

### Phase 1. Foundations

Build: `errors.ts`, `types.ts`, `adapter/types.ts`, `adapter/doltlite-adapter.ts`, `internal/registry.ts`, `mutex.ts`, `queue.ts`, `busy.ts`, `sql.ts`, `guard.ts`, `json.ts`, `naming.ts`, `paths.ts`, `connection.ts`.

Unit tests (table-driven where possible):

- `guard.decide`: every row of spec 3.5's table; every allowlisted function allowed; at least ten refused `dolt_*` names; mixed case names; unknown future `dolt_newthing` refused; non-`dolt_` functions (`count`, `json_extract`) allowed; writes to `dolt_docs`, `dolt_ignore`, `dolt_tests` allowed; writes to `dolt_nonlocal_tables`, `dolt_workspace_x`, `dolt_conflicts_x`, `dolt_constraint_violations_x` refused; pragma reads allowed, the four pragma assignments refused; guard inactive → everything allowed.
- `naming`: generated names match `<prefix>[a-z0-9]{8}`; never 40 hex characters; custom names without the prefix → `INVALID_SANDBOX_NAME`; the git rules list from spec 4.2.
- `sql`: `quoteIdent` (quotes, embedded quotes doubled, unicode); `isCommitHash`; statement counting with the cases from P10 plus comments, empty statements, string literals containing `;`.
- `json.toJsonValue`: nested objects and arrays, `bigint`, `Uint8Array`, `null`, `boolean`, round-trip through `JSON.stringify`.
- `errors`: retry classification for `SQLITE_BUSY`, `SQLITE_BUSY_SNAPSHOT`, the `cannot commit: database is busy…` message, and non-retryable errors; `WorkspaceOperationError` is JSON-serializable apart from `cause`.
- `mutex`: exclusive access; `acquireMany` sorts and releases on throw; two `acquireMany` calls with reversed lists do not deadlock (run 100 times).
- `queue`: FIFO order; a job holding the queue across `await`s blocks later jobs; a throwing job does not block the queue.
- `busy`: with an injected clock, retries until success; gives up after `busyTimeoutMs` with `retryable: true`; never retries inside a transaction.
- `registry`: shared through `globalThis`; incompatible `formatVersion` throws at first use.
- `paths`: realpath canonicalization (use a symlink in a temp dir), `file:` URI refused, `:memory:` and shared in-memory names refused.

Integration: `doltlite-adapter` opens a fixture, the authorizer flag switching works on a real connection (guard on: `dolt_checkout` refused; guard off: internal `dolt_connect_branch` works).

**DoD:** as above.

### Phase 2. Branch model: attach, resume, detach, destroy

Build `instance.ts` (internals), `ops/attach.ts`, `ops/teardown.ts`, the corresponding `Workspace` methods, `getInstance`.

Integration tests: source branch resolution through all three tiers and `NO_SOURCE_BRANCH`, `SOURCE_BRANCH_MISSING`; sandbox creation starts at the source's committed tip (uncommitted source edits not included); `SANDBOX_EXISTS`; `resume: true` sees earlier uncommitted work; `SANDBOX_MISSING` (D35); attach cleanup after a failure deletes only the branch it created (T09); file validations (T22) and `dolt_nonlocal_tables` refusal (D29); committer applied (T23); `detachInstance`/`destroy` guard for unmerged commits, uncommitted work and ignored-table content (`UNMERGED_WORK`), `discard: true` with `-D`, branch-in-use refusal from another connection (T08), peer-deleted branch behavior (T25), paths with `@` and branch names with `/` (T16).

**DoD:** as above.

### Phase 3. Query, execute, saveWork, listInstances, status, describe

Build `ops/query.ts`, `ops/save.ts`, the status parts of `ops/readonly.ts`, `describe()`, `DoltLiteInstance.query/execute/commit/add/status/currentBranch/branch/checkout/merge/close` for standalone use.

Integration tests: `query_only` toggling including after an error (T18, T27); single-statement rule for `query` (`INVALID_ARGUMENT`); multi-statement `execute` atomicity with rollback on failure; `changes`/`lastInsertRowid` for single and multi statements; rows detection; `CREATE TRIGGER … BEGIN … END` accepted (T11); guard refusals through `executeInstance`, `queryInstance` and `getInstance(id).execute` (T28 at library level); active-branch check after `execute`; `saveWork` skip/commit/hash/detail, empty message `INVALID_ARGUMENT`, partial failure outcomes, idempotent re-run (T33, T13 for saveWork); `status` fields including `sourceDirty` and `ignoredChanges`; `describe()` shape; standalone `DoltLiteInstance` has no guard and `checkout()`/`merge()` throw on a workspace-owned one.

**DoD:** as above.

### Phase 4. Diff and log

Build the rest of `ops/readonly.ts`.

Integration tests: table-level diff (`dolt_diff_summary`, `dolt_diff_stat`), row-level diff with paging and table filter, uncommitted diff (`WORKING`), patch format, a primary-key change reported as `primaryKeyChanged: true` without rows, three-dot vs two-dot ranges (a source change after branching must not appear in the sandbox's diff or log), JSON encoding of values in diffs (T35), bound ref parameters.

**DoD:** as above.

### Phase 5. Merge engine, previewMerge, mergeBack, resolutions

Build `ops/merge-engine.ts`, `ops/merge-back.ts`, `ops/resolve.ts`.

Add a **test-only failure hook**: an internal, non-exported option on the engine (for example a symbol-keyed field read from the workspace) that throws at a named point (`afterCommit:<instanceId>`, `afterPrepare:<instanceId>`). It must be impossible to reach through the public API types. Use it for crash tests.

Integration tests: P01 behavior through the library (T01); rollback leaves everything untouched (T02); conflicts, schema conflicts and constraint violations all block and are reported (T10, D14); `UNSAVED_WORK`; `SOURCE_DIRTY` (T06), including a peer dirtying the source between your pre-check and lock (must be impossible because pre-checks run under the lock: assert the refusal); idempotent skip of already-merged instances; resolutions table-level, row-level (both sides modified, one side removed, colliding column names, keyless table refused) and `force` (T04, T34); precedence of resolutions over `force`; schema conflict and primary-key change cannot be forced; the commit phase continues after one instance fails and re-run finishes (T13); `COMMIT` after `dolt_commit` releases the lock (T29); constraint-violation path (T30); two concurrent `mergeBack`s with overlapping instances in opposite order (T14); busy and snapshot behavior (T12, T20); `previewMerge` with `includeRows`/`rowLimit` always rolls back.

Unit tests (fake driver): the engine rolls back **all** prepared instances when any one conflicts, fails, or fast-forwards; outcomes and reports are complete and JSON-serializable; side mapping for merge (`source` = ours, `sandbox` = theirs).

**DoD:** as above.

### Phase 6. previewSync and syncFromSource

Build `ops/sync.ts` on the engine.

Integration tests: roles reversed (`sandbox` = ours) in table-level and row-level resolution; `force` keeps sandbox work; dirty source allowed; `UNSAVED_WORK`; skip when already synced; only the sandbox changes (source head unchanged); nonlocal rule introduced by the source is refused (D29); idempotent re-run after an injected commit failure.

**DoD:** as above.

### Phase 7. Multi-database scenarios

Implement `test/support/app-queries.ts` and scenarios S01–S12 (section 9.6). Fix any library bug they reveal in `src/` (never by weakening the scenario). Add the multi-process probe-style checks for S10.

**DoD:** as above, plus every scenario passes on Node and Bun three runs in a row (to catch flakiness). If a scenario is flaky, find the cause; do not add retries to tests.

### Phase 8. Packaging, documentation and agent guide

1. `src/index.ts` exports exactly the public surface of spec section 5 (plus `WorkspaceOperationError`, `LibraryError`, the error-code union type). Add a unit test listing every expected export name.
2. `WORKSPACE_AGENT_GUIDE` (D38): plain text, about 120–200 lines, describing only the library: what a workspace and sandbox are; the methods and when to use each; one `execute` call is one atomic unit; `queryInstance` is read-only and one statement; what the guard refuses and the allowlist (import the constant, do not duplicate the list by hand); `saveWork` → `syncFromSource` → `previewMerge` → `mergeBack`; resolutions and `force`; what `retryable` means; every library error code with a one-line meaning; that ignored tables are never saved. No DoltLite SQL instructions. Add a unit test that every method name and error code mentioned in the guide exists in the public API, and every public method and error code is mentioned.
3. `README.md` covering spec section 11 (all items, including the "Also document" lists), with a quick start that attaches two databases, edits, saves, previews and merges back.
4. `npm run build`; `test/smoke/run-smoke.mjs` packs the library (`npm pack`), installs the tarball into two temporary consumer projects (CommonJS with `require()`, ESM with `import`), and runs a tiny script in each that attaches a fixture and calls `status()`. Run it on the minimum and the latest Node available, and on Bun (T17).

**DoD:** as above, plus `npm run test:smoke` passes.

### Phase 9. Hints module (`./hints`)

Build `src/hints/*` per spec section 8.

Tests: table-level and row-level overlap between two workspaces' sandboxes on one file; `source-moved` hints; uncommitted detail through a short-lived read-only connection only with `includeUncommitted` (T15, T21); in-process notifications on `saveWork`, `mergeBack`, attach and detach; `watch({ intervalMs })` detects a peer process's commit and `stop()` ends polling; the prefix compared with `substr` (a prefix containing `_` does not match unrelated branches); hints are JSON-serializable; tables the app ignores may appear in `source-moved` hints (D41, documented). Optional informational probe for `PRAGMA data_version` (T26).

**DoD:** as above.

---

## 11. Implementation notes per area

Short reminders that save time. The spec is authoritative.

- **Opening a connection** (one helper): build `<canonicalPath>@<branch>`; open with the adapter; set the native busy slice; set big-integer reading on internal statements; apply the committer; install the authorizer (guard inactive by default).
- **Reading DoltLite system tables** (`dolt_branches`, `dolt_status`, `dolt_conflicts`, …) is internal work: guard off, inside the queue.
- **`attachInstance` order:** validate path → canonicalize → open a connection on the source branch → check `doltlite_engine()` → resolve and check the source branch → check the sandbox exists or not (`SANDBOX_EXISTS` / `SANDBOX_MISSING`) → create it if needed with `dolt_branch(?, ?)` → `dolt_connect_branch(?)` to the sandbox → nonlocal check → register. On failure after creation, delete what was created.
- **Merge engine outline:**
  1. Lock all files (sorted).
  2. Pre-checks for every instance (`UNSAVED_WORK`, and `SOURCE_DIRTY` for mergeBack).
  3. Prepare instances one by one; collect a report per instance; stop preparing more on a hard failure.
  4. Decide: any conflict/violation/failure → roll back all, throw with reports.
  5. Preview → roll back all, return the preview.
  6. Commit instances one by one, `COMMIT` after each `dolt_commit`, continue after a failure, collect outcomes.
  7. Release locks in `finally`; close merge connections in `finally`.
- **Messages:** merge commits use `Merge <from> into <to>` (spec 14), bound as a parameter.
- **Errors:** wrap nothing. For single-instance calls, attach `instanceId` and `retryable` to the native error object and rethrow it.

---

## 12. Progress tracking and commits

`docs/PROGRESS.md` format:

```markdown
# Progress

## Current phase
Phase N: <name>. Status: in progress | done.

## Phase checklist
- [x] Phase 0: Setup, driver discovery and probes (commit <hash>)
- [ ] Phase 1: Foundations
...

## Handoff notes
- What is half-done, what to do next, open deviations.
```

Update it whenever you finish a task inside a phase, not only at the end. Commit messages: `phase N: <summary>` at the end of a phase; `phase N: <detail>` for intermediate commits.

---

## 13. Final checklist

Before you report completion, confirm every item:

- [ ] `npm run check` passes: typecheck, all tests with coverage thresholds on Node, all tests on Bun.
- [ ] `npm run test:smoke` passes for CommonJS and ESM consumers.
- [ ] Every spec test number 1–37 and every behavior-defining decision appears in `docs/TRACEABILITY.md` with at least one test.
- [ ] All probes pass and `docs/PROBE_RESULTS.md` is complete.
- [ ] `docs/DEVIATIONS.md` lists every difference from the spec or the DoltLite docs, with its handling.
- [ ] Scenarios S01–S12 pass three runs in a row on Node and Bun.
- [ ] No `console.*`, no top-level `await`, no string-built SQL with caller input, no runtime dependencies besides the peer dependency, all versions pinned.
- [ ] `README.md` covers spec section 11; `WORKSPACE_AGENT_GUIDE` passes its completeness test.
- [ ] Public names match the specification exactly.

Then give the user a short summary: what was built, test counts per layer, coverage numbers, and every deviation that might matter to them.