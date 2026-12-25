# HANDOVER: doltlite-workspace

Read this first in a new session. It is enough to continue the work. It points to the other documents and says when to read them; you do not need to read them all up front.

State on 2026-11-29: commit `48a1212` plus this handover commit, on `main`, pushed to `origin` (`https://github.com/mehdi-cit/doltlite-workspace.git`). Working tree clean. No work in progress.

---

## 1. What the library is

`doltlite-workspace` (v0.1.0, ESM, TypeScript, Node `>=22.12.0` only) lets an application work on several local **DoltLite** database files at once (DoltLite = SQLite with Dolt-style branches, commits and merges as SQL functions, npm `@dolthub/doltlite`, a peer dependency, verified with `0.51.15`).

- A `Workspace` gives each attached file a private **sandbox branch**. Code (or an agent the host controls) reads and writes the sandboxes, then runs group operations across all files: `saveWork` (commit), `syncFromSource`, `mergeBack` (all files or none, with previews, a resolution plan and a `validate` hook), `status`, `diff`, `log`, `destroy`.
- An **execution guard** stops caller SQL from touching version control, other branches, ATTACH, transaction control, TEMP objects and most pragmas. It inspects `EXPLAIN` bytecode (the driver has no `setAuthorizer`), with a self-test of the installed driver at first use.
- `agentView()` is a reduced surface for agents; `WORKSPACE_AGENT_GUIDE` is the text to give an agent.
- Optional modules: `doltlite-workspace/hints` (overlap notifications between workspaces) and `doltlite-workspace/mapper` (rows to objects and back, object diffs and merges).
- Extras: `createDatabase`, `DoltLiteInstance` (standalone use), sandbox housekeeping (`src/maintenance.ts`).
- Pure code API: no network, no LLM calls, no runtime dependencies besides the peer.

## 2. Where things stand

- Built in 10 phases (0 to 9) from `PROMPT.md`, then extended (examples, mapper, createDatabase, GUIDE, agentView, validate hook, housekeeping), then hardened by an adversarial round: `docs/TESTING-PLAN.md` executed, 40 issues found, **all resolved** (33 fixed in code, D-6 partly fixed with the rest documented, 6 documented as inherent: D-2, L-4, C-2, M-4, A-4, G-6). See `docs/ISSUES-FOUND.md`.
- Last verified results (Windows 11, Node 22.12):
  - `npm run check`: 620/620 tests; coverage stmts 95.04, branches 87.77, funcs 98.22, lines 97.4 (thresholds pass).
  - `npm run test:adversarial`: 101/101 (twice).
  - `npm run typecheck:examples`: clean. Smoke test: 4/4.
- Verdict given to the owner: **solid beta, not production grade.** Usable for own projects, prototypes, internal tools and agent sandboxes.

### Open items (none started; do only what the owner asks)
1. Independent code review of the hardening fixes (`/code-review` or a human).
2. Run the suites on Linux and macOS (only Windows so far).
3. CI pipeline (none exists). Org rule: Snyk for SCA/SAST, not yet run.
4. Soak, load and performance tests; plan items A5 and A7 in `docs/TESTING-PLAN.md` were not executed.
5. Raise branch coverage back above 90 (it was 90.17 before hardening).
6. G-6 follow-up suggested in ISSUES-FOUND: force `trusted_schema = 0` in `Conn.restoreSettings` as defence in depth (today it restores the opening value, 1; harmless because DoltLite refuses `dolt_*` in triggers/views).
7. DoltLite is pre-1.0: on a driver upgrade run `npm run test:probes` and `npm run test:adversarial`.
8. Publishing: `license` is `UNLICENSED`, nothing is on npm. The owner asked earlier whether to advertise it; the answer was a niche library, worth publishing only after the items above.

## 3. Document map (read on demand)

| Need | Read |
|---|---|
| Public behavior, how to use every API | `GUIDE.md` (self-contained, shipped in the package, tested by `test/examples/guide.test.ts`) |
| Overview, caveats, install, dev commands | `README.md` |
| The contract and its reasons | `design/doltlite-workspace Specification v3.md`, `design/doltlite-workspace Decision Log.md` (D1 to D41; never edit `design/`) |
| Where the code departs from the spec | `docs/DEVIATIONS.md` (37 items; 37 is the hardening) |
| Guard internals | `docs/GUARD_DESIGN.md`, `src/internal/guard.ts` |
| What DoltLite really does | `docs/PROBE_RESULTS.md`, `docs/DRIVER_API.md`, `test/probes/` |
| Spec test -> test file | `docs/TRACEABILITY.md` |
| Adversarial plan and findings | `docs/TESTING-PLAN.md`, `docs/ISSUES-FOUND.md` |
| Build history, phase notes, conventions | `docs/PROGRESS.md` |
| Original build instructions and rules | `PROMPT.md` (sections 3 and 4 still apply) |
| Mapper internals | `src/mapper/README.md` |
| Examples | `examples/*.mjs` and `examples/ts` (basics), `examples/realistic`, `examples/sophisticated` (+ its `GUIDE-GAPS.md`); plans in `usage-example-plan.md`, `sophisticated-example-plan.md`, `sophisticated-example-prompt.md` |
| History only | `docs/STOP_REPORT.md` (P02 gate, resolved), `docs/BUN_CRASH.md` (why Bun is not supported) |

Local-only (gitignored, absent in a fresh clone): `design/doltlite-docs/` (DoltLite doc pages), `prompt.txt`, `.serena/`, `.mcp.json`.

## 4. Code map

- `src/index.ts`: the exact public surface (checked by `test/unit/public-api.test.ts`; every method and error code must also appear in `src/agent-guide.ts` and the docs, a test enforces it).
- `src/workspace.ts` (Workspace, agentView), `src/instance.ts` (DoltLiteInstance), `src/types.ts`, `src/errors.ts` (`LibraryError`, `WorkspaceOperationError`, `LIBRARY_ERROR_CODES`), `src/create-database.ts`, `src/maintenance.ts`, `src/agent-guide.ts`.
- `src/ops/`: `attach`, `teardown`, `query` (runQuery/runExecute, `checkParams`, `checkParameterCount`), `save`, `readonly` (status), `diff` (diff/log, default limit 100), `merge-engine` (shared by merge-back and sync), `merge-back`, `sync`, `resolve` (resolution plans), `report`, `vc`.
- `src/internal/`: `connection.ts` (`Conn`: queue, `prepareCaller` = guarded entry, `restoreSettings`), `guard.ts`, `registry.ts` (per-file mutex, AsyncLocalStorage re-entry check, notifications), `mutex`, `queue`, `busy`, `sql` (`quoteIdent`, busy-timeout limits), `paths`, `naming`, `json`, `test-hooks`.
- `src/adapter/`: thin wrapper over the driver. `src/hints/`, `src/mapper/`: optional modules.

## 5. Commands

```
npm run check                 # typecheck + all default tests with coverage thresholds (the gate)
npm run test:adversarial      # builds dist/, runs test/adversarial (excluded from npm test)
npm run test:probes           # DoltLite assumptions; run after any driver change
npm run test:smoke            # npm pack + CommonJS/ESM consumers (needs a build)
npm run typecheck:examples
npm run build
```

- Do **not** run `test:adversarial` in parallel with the example tests: both rebuild `dist/` (gave stale builds and 156 s timeouts).
- Test runs rewrite `docs/probe-observations/`; discard with `git checkout -- docs/probe-observations/` before committing unless intended.
- Node 22.12 binary on this machine: `/c/Users/mehtaout/AppData/Roaming/nvm/v22.12.0/node.exe` (the default node may be 24). Shell: Windows, PowerShell and Git Bash.

## 6. Rules and conventions (keep them)

- Org security baseline applies: never weaken a safety mechanism or a test to get green (fix the root cause); SQL always parameterized, identifiers only through `quoteIdent`; no `eval`; allowlists at trust boundaries; no new dependencies without a justification in `docs/DEVIATIONS.md`; exact version pins; synthetic test data only; say "personal data", never "PII"; never rewrite raw DoltLite error messages; no top-level `await` in `src/`.
- Caller SQL goes only through `conn.prepareCaller` (guarded); library SQL through `conn.all/get/scalar/run/exec` inside `conn.enqueue`; writers take `mutexFor(file)` first; reads go through `readOnlyJob`.
- New public behavior: update `GUIDE.md`, `README.md`, `src/agent-guide.ts` and, if it departs from the spec, `docs/DEVIATIONS.md`. Doc tests fail otherwise.
- Adversarial tests: names `FIXED <ID> …`, `DOCUMENTED <ID> …`, `held: …`. A test that can poison the process (heap limits, deadlocks) goes in its own file and uses `unmanagedDb()` from `test/adversarial/support-unmanaged.ts`. Kill -9 probes run `dist/` via `support-worker.mjs` and call `assertFreshBuild()`.
- Unit tests use the scripted fake driver `test/support/fake-driver.ts` (it emits `EXPLAIN` rows; extend it when the guard learns a new opcode rule).
- Long Python/text edits: write a script in the session scratchpad instead of a heredoc; use raw strings (escapes like `\b`, `\u0000` were eaten before).

## 7. DoltLite facts that shaped the design (verified by probes)

- No `setAuthorizer` -> guard on `EXPLAIN` bytecode. Pragma assignments apply at prepare time -> pragmas are checked lexically before prepare, against allowlists.
- TEMP objects show as `SetCookie` with `p1 = 1`; `ALTER TABLE` on a real table bumps only database 0.
- `dolt_*` calls inside triggers or views are refused by DoltLite ("unsafe use of …"). Writes to `dolt_branches`, `dolt_tags`, `dolt_remotes` are refused.
- Heap-limit pragmas are process-wide (one call broke every connection: issue G-1).
- An empty file is silently initialized as a database (refused by the library: A-2). The driver creates missing files (the library never does, except `createDatabase`).
- A conflicting merge raises `Merge has N conflict(s)` with the transaction open; the engine always uses ROLLBACK, never `--abort`. Dropped column vs edit raises "cannot merge: column … was dropped" (reported as a schema conflict). Keyless tables merge as bags.
- One writer per file, not per branch: a peer's write lock on `main` also blocks sandbox writes on that file.
- Windows: branch-in-use detection is absent (P09, P13).
- Bun is not supported (the driver crashes it at random, `docs/BUN_CRASH.md`): Node only.

## 8. Working with the owner

- Commit **only when asked**; push only when asked. Commit messages end with the attribution line the session provides.
- Replies: brief, direct, bullets when asked for; honest assessments.
- The owner treats the library as theirs to decide on: ask before scope changes (CI, publishing, new features); otherwise follow this file and `PROMPT.md`.

## 9. First steps in a new session

1. `git pull`, `npm ci`, `npm run check` and `npm run test:adversarial` (run them one after the other) to confirm the baseline above.
2. Ask the owner which open item (section 2) to take, unless the request already says.
