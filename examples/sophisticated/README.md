# A sophisticated example: concurrent changes, conflicts, resolution in objects

A server-side application on `doltlite-workspace` that reads three DoltLite databases into two in-memory object graphs, edits and imports, writes into a sandbox, **while a colleague commits conflicting work**, raises every conflict to the user, resolves them **in the objects**, and merges into `main` cleanly (the final `mergeBack` has no resolution plan and no `force`). It was built from `GUIDE.md` alone; the places where the guide was silent are in [GUIDE-GAPS.md](GUIDE-GAPS.md).

## Run it

```sh
npm run build                                            # the example imports the built package
node examples/sophisticated/main.ts                      # Node 24; prints the data folder it uses
node --experimental-strip-types examples/sophisticated/main.ts   # Node 22.12
npx vitest run test/examples/sophisticated.test.ts
npm run typecheck:examples
```

| Flag | Meaning |
|---|---|
| `--data <folder>` | Data folder (created if missing). Default: a new temporary folder (printed). Running twice on the same folder: the second run only reads. |
| `--decisions scripted` (default) | The decisions of the plan, so the run is deterministic. |
| `--decisions theirs` | Every question answered with the colleague's side. |
| `--decisions abort` | Rejected in the review step: nothing changes. |
| `--decisions agent` | A resolver that only gets `ws.agentView()` (no LLM; fixed rules). |
| `--interactive` | Asks on the console (`node:readline/promises`). Not used by the tests. |
| `--crash-after <state>` | Exit with code 3 right after the job reached `saved`, `constraints-fixed`, `conflicts-resolved`, `rules-fixed`, `merged` or `after-sync` (inside the conflict step). A simulated kill. |
| `--abandon-job` | Delete the job's sandbox (`deleteSandboxes(..., { force: true })`), compact, mark the job abandoned, stop. |

An unknown flag or value prints a usage line and exits with code 2.

## What the output means

`CONFLICT n of m ...` blocks (per column `base`, `yours`, `theirs`, the conflicting ones marked), `DECISION n: ...` lines (who decided what), `JSON <kind> {...}` lines (the same information as JSON, the shape you would hand to an LLM), `MERGE attempt n ...` lines (each refusal and that **no `main` branch moved**), `HINT ...` lines (advisory), and at the end `VERIFY` with `ok` / `FAIL` per independent check. The exit code is 1 if a check fails.

## The three databases

| File | Tables | Used how |
|---|---|---|
| `partners.db` | `suppliers`, `supplier_sites`, `audit_log` (5,000 rows) | Through a **subset**: Q1 `activeSuppliers` (rows and columns filtered) and Q2 `supplierRegions` (a join). Never read: `payment_terms_days`, `bank_ref`, inactive suppliers, `returns` sites, `audit_log`. The data the app sees is writable. |
| `inventory.db` | `items`, `warehouses`, `stock`, `tags`, `item_tags` | Read fully; feeds both graphs; written by graph B and the imports. A `staging` branch lives here. |
| `purchasing.db` | `purchase_orders`, `po_lines` | Orders of the hidden supplier `sup-0004` (ids 31, 32) are skipped (`orphans: "skip"`) but their ids are passed as `known`. |

No SQLite `FOREIGN KEY`: the rules of plan 4.4 are checked early in memory and again by `mergeBack({ validate })` ([rules.ts](rules.ts)). Seeds are plain SQL with recursive CTEs inside the `createDatabase` schema string ([databases.ts](databases.ts)).

## The two graphs and the imports

- **Graph A, `Procurement`** ([mappings.ts](mappings.ts), callback style): `Supplier` (from Q1 plus a lookup into Q2, written to two tables) → `PurchaseOrder` (child, `Map`) → `PoLine` (child) with an `Item` **reference**.
- **Graph B, `Stock`** (declarative `fields` with converters): `Item` (owned, with a `Set<Tag>` through a link), `Tag`, `Warehouse` with `StockLevel` children whose `item_id` comes from the referenced `Item` object.
- **Imports** (objects that never came from a database): a JSON price feed (parsed with an allowlist: [scenario.ts](scenario.ts)), a second feed that contradicts graph B (merge refuses it, nothing of it is written), and a complete warehouse list (`scope: "complete"`: inserts `wh-west`, deletes `wh-old`).
- Order of the diffs: graph B, the feed, graph A (A's new line points at B's new `Item` object, whose id exists after B's `diff`). `rowsInserted` is passed as `known`; the write order comes from `order(..., extraDependencies)` ([graphs.ts](graphs.ts)).

## The conflicts, one by one

The colleague is a standalone `DoltLiteInstance` committing on `main` ([peer.ts](peer.ts)); burst 2 is a second `Workspace` ([colleague.ts](colleague.ts)). The loop is in [save.ts](save.ts); the decisions are applied to fresh objects in [resolve.ts](resolve.ts).

| # | The colleague | DoltLite reports | Decision | How the objects change | Result |
|---|---|---|---|---|---|
| C1 | item 10: cost 1000 → 1100 **and** a new name | data conflict | **third value** 1075 | `item.unitCost = 1075`; the name is not touched | cost 1075 **and** the colleague's name (a whole-row plan would lose it: test 4) |
| C2 | item 11: 1100 → 1180 | data conflict | **theirs** | nothing: the sandbox already holds the source's row | 1180 |
| C3 | deletes line 2 of order 3 | modified vs removed | **mine** | a `PoLine` is re-created in its order from the conflict record | line back, qty 60, original item and cost |
| C4 | item 12: renamed | **nothing** (other column) | no question | none | renamed **and** inactive |
| C5 | inserts `sku-000900` as id 900 | **constraint violation** on `items` (UNIQUE sku), no rows, also blocks a sync | **adopt theirs** | drop item 41, add an exact copy of id 900, re-point the stock level, the tag link and order 33 line 1 (another database); the `items` delete runs first (GUIDE 8.D) | one `sku-000900`, nothing points at 41 |
| C6 | other stock / tag changes | clean | no question | none | the colleague's values |
| C8 | `stock` on_hand 45 vs the app's 40 | data conflict | **policy**, no question: stock counts from this app win, in the sync plan (`stock: "sandbox"`) | none (the plan keeps the row) | 40; printed as "RESOLVED BY POLICY" |
| C9 | renames `sup-0003` **without committing** | `SOURCE_DIRTY` before any conflict check | **wait and retry**: the colleague's `finish()` commits | none | the colleague's name |
| C7 | (burst 2) deactivates item 17 | merges cleanly, but **rule 3** fails: `mergeBack({ validate })` is refused with `problems` | **substitute** item 18 | line re-pointed, cost taken from item 18 (1800) | order 33 line 2 → item 18 |

Why the final merge is clean: after every step the sandbox is saved **after** a `syncFromSource` that brought in everything on `main`, so the sandbox contains the source plus the app's work plus the decisions; the last `mergeBack` has nothing left to disagree about. The `Resolver` ([resolver.ts](resolver.ts)) has one question type per kind: row conflict `mine | theirs | values`, duplicate `adopt-theirs | rename-mine`, broken rule `substitute | remove-line | restore` (each plus `abort`).

Review before the first merge attempt ([review.ts](review.ts)): `status`, `diff` (changed tables must equal the expected set, with `stat`; rows for `items`), `log`, an early `previewSync`, the hints, then `approve`.

## Milestone 2

- **Crash and resume** ([job.ts](job.ts), `main.ts`): `<data>/job.json` (fixed sandbox name `ws-soph-0001`) is written before the first attach and after every step, only after the `saveWork` that completes the step; it keeps the questions and decisions as JSON and the phase-1 change set. On start, housekeeping treats the job's sandbox as **live**, the workspace attaches with `resume: true` after `SANDBOX_EXISTS`, burst records say which colleague work is done (burst 2 runs on restart if it had not happened), stored decisions are reused, and a crash *inside* the conflict step (after the sync) is finished from the stored decisions. `--abandon-job` force-deletes the sandbox and compacts.
- **Hints** ([colleague.ts](colleague.ts)): `enableHints` for the whole session, `conflict-risk` events printed, `conflictHints()` in the review step and between the colleague's save and merge, `stop()` before `destroy`.
- **Migration and schema conflict** ([migrate.ts](migrate.ts)): v1 seeds, a migration workspace brings every database to v2 (one atomic string each, idempotent through `schema_version`); the second run migrates nothing. A colleague adding `po_lines.note INTEGER` makes the merge refuse with `schemaConflicts`; the app drops its `note`, merges, syncs, and adds `line_note` instead.
- **Value types**: `enumOf`, `isoDate`, `nullable(isoDate)`, `nullable(exactInteger)` (`erp_ref = 9007199254740993n` stays exact), `jsonText`, `nullable(bytes)`, `boolean01`, a custom money `converter`; all JSON output goes through `toJsonValue`.
- **Mapper extras**: `scope: "complete"`, `ChangeSetConflictError` (second feed), `ValidationError` from the line entity, `MapperError`, change sets persisted to `<data>/audit/job-0001.json` and read back with `deserializeChangeSet`, `countChanges`, `isEmpty`, `tableOf`, `dependenciesOf`.
- **Agent resolver** ([agent-resolver.ts](agent-resolver.ts)): receives only `ws.agentView()` and the length of `WORKSPACE_AGENT_GUIDE`; reads `main` with `dolt_at_<table>(?)`; reproduces the scripted decisions; tries `dolt_commit` once and logs `NOT_ALLOWED_IN_WORKSPACE`.
- **Staging** ([staging.ts](staging.ts)): `staging` branch in `inventory.db`; a proposal workspace with `attachInstance(..., { sourceBranch: "staging" })` and no `defaultSourceBranch` merges price proposals into staging only; the test promotes it like an administrator.
- **The rest**: `listInstances`/`describe` printed (no file paths), parallel reads (`Promise.all`), the read-only second run uses `getInstance` and `detachInstance`, `retrying` (unit-tested with fake errors), and a `partial` refusal stops the loop and keeps the sandboxes (reviewed, not provoked).

## Coverage matrix (plan section 15)

| Area | Where |
|---|---|
| Creating and housekeeping: `createDatabase` / `FILE_EXISTS`, `listSandboxes`, `deleteSandboxes` (+`force`), `compactDatabase` | [databases.ts](databases.ts), `abandon` in [main.ts](main.ts) |
| Workspace life cycle: `Workspace` options, `attachInstance` (`sourceBranch`, `resume`), `detachInstance`, `destroy` (`discard`), `getInstance` | [main.ts](main.ts), [staging.ts](staging.ts), [colleague.ts](colleague.ts) |
| Reading and writing: `queryInstance`, `executeInstance` (single and multi-statement), parallel calls, `dolt_at_<table>`, `pragma_table_info` | [sources.ts](sources.ts), [migrate.ts](migrate.ts), [save.ts](save.ts), [conflicts.ts](conflicts.ts) |
| Looking: `status`, `diff` (rows, `stat`), `log`, `describe`, `listInstances` | [review.ts](review.ts), [main.ts](main.ts) |
| Saving and merging: `saveWork`, `previewMerge`, `mergeBack` (`validate`), `previewSync`, `syncFromSource` (table policy), `force` and a row plan (test 4) | [save.ts](save.ts), [review.ts](review.ts), tests |
| Agents: `agentView`, `WORKSPACE_AGENT_GUIDE`, `WORKSPACE_ALLOWED_DOLT_FUNCTIONS`, guard refusal | [agent-resolver.ts](agent-resolver.ts), tests |
| Hints: `enableHints`, `conflict-risk`, `conflictHints`, `stop` | [colleague.ts](colleague.ts) |
| Errors: `LibraryError` codes, `WorkspaceOperationError` (`reports`, `problems`, `partial`, `outcomes`), `retryable` | [conflicts.ts](conflicts.ts), [save.ts](save.ts), tests |
| Values: `toJsonValue`, `bigint`, BLOB | [mappings.ts](mappings.ts), [verify.ts](verify.ts), [job.ts](job.ts) |
| Standalone: `DoltLiteInstance` (`query`, `execute`, `add`, `commit`, `branch`, `merge`, `status`, `close`) | [peer.ts](peer.ts), [staging.ts](staging.ts), [verify.ts](verify.ts) |
| Mapper: everything in plan 15 | [mappings.ts](mappings.ts), [graphs.ts](graphs.ts), tests |
| Schema: migration, `schemaConflicts` and its resolution | [migrate.ts](migrate.ts) |

## Integrity proof ([verify.ts](verify.ts))

After the final merge, plain SQL through standalone connections on `main` (never the mapper) is compared with an **expected end state computed independently** from the seed formulas, the app's edits, the colleague's bursts and the decisions: every table of the three databases, row for row (only `audit_log` by content hash), the exact `bigint` and BLOB bytes, the hidden data (`payment_terms_days`, `bank_ref`, inactive suppliers and their orders, `audit_log` hash recorded in the job before anything was written), the rules of 4.4, no row pointing at id 41, only `main` (and `staging` in `inventory.db`) left, the colleague's commits and the app's merge commit on `main`, and the staging proposal. Inside the loop, after **every refused** merge attempt, the heads of all three `main` branches are compared with their values before the attempt.

## What to copy into your own application

- the **`Resolver` interface** and its discriminated unions ([resolver.ts](resolver.ts)) as the single place where a person, a rule or an LLM decides;
- **`readConflicts`** and **`refusalOf`** ([conflicts.ts](conflicts.ts)), `retrying`, `primaryKeysOf`;
- the **loop** with a limit of attempts: classify every refusal, constraints first, then conflicts, then rules; sync with `default: "source"`, re-compose fresh objects, apply decisions in domain code, write the difference, save ([save.ts](save.ts), [resolve.ts](resolve.ts));
- the **job record** with a fixed sandbox name, written before the first attach and after every step ([job.ts](job.ts));
- the rule check that runs twice, early on the change set and at merge time on the merged data ([rules.ts](rules.ts)).
