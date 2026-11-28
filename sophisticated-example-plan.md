# Plan: a sophisticated example with concurrent changes, conflicts and resolution in objects

You implement a TypeScript example application on top of `doltlite-workspace`. **Your only documentation is `GUIDE.md`** (in the repository root). Do not open the library's source (`src/`), its other examples, tests, `README.md` or `docs/`: the point of this exercise is to prove that `GUIDE.md` alone is enough. If something you need is missing from the guide, do not go looking for it: write it down in `examples/sophisticated/GUIDE-GAPS.md` (what you needed, which section you expected it in, what you assumed) and continue with your best assumption.

## 1. Goal

A realistic server-side application that:

1. at startup creates its three DoltLite databases when they do not exist (`createDatabase`, with seed data), then runs housekeeping (on a folder where the scenario already ran, it stops after reading and checking: section 10, test 6);
2. reads from **three** databases, one of which exposes only a **subset** of its data through **two queries**;
3. composes the rows into **two independent in-memory object graphs** of real TypeScript classes (with methods, value objects, `Map` and `Set` containers), using the mapper of `doltlite-workspace/mapper` (GUIDE section 8), callback style for one graph and declarative style for the other;
4. manipulates both graphs (create, update, delete, re-parent, re-point references) and imports objects that never came from a database (a JSON price feed);
5. turns the edited objects into a neutral change set (`diff`, `merge`, `order`, `toSql`) and writes it into a workspace sandbox;
6. **while it works, a colleague (a simulated peer process) commits conflicting and non-conflicting changes to the same databases;**
7. **raises every conflict to the user** (console output that a person or an LLM can read and answer), including a broken rule between databases that DoltLite itself does not see as a conflict;
8. **resolves the conflicts in the in-memory objects first** (column by column, with a third value, by restoring, by adopting the peer's record, by re-pointing a reference), applies a **policy** where a table has a fixed rule, and only then **merges back into `main` cleanly**: the final `mergeBack` has no resolution plan and no `force`;
9. proves that no data was lost or corrupted: every database holds exactly the user's decisions, the peer's non-conflicting work, and the app's own non-conflicting work.

The example must exercise **as much of the library as possible**: section 14 lists the features of milestone 2 and section 15 a coverage matrix of every public call. Everything that is not specific to conflicts follows the patterns of GUIDE sections 7, 8, 9 and 10.

### Milestones

Build it in two milestones, in this order, each fully working and tested before the next:

- **Milestone 1** (sections 4 to 12): the databases, both graphs, the import, the colleague's two bursts with conflicts C1 to C9, review before merge, the resolution loop, verification.
- **Milestone 2** (section 14): crash and resume during resolution, a second in-process workspace with conflict hints, a schema migration and a schema conflict, every converter and value type, more of the mapper (`scope: "complete"`, `ChangeSetConflictError`, `ValidationError`, persisted change sets), an agent-style resolver, a staging branch, and the remaining calls.

## 2. Ground rules

| Topic | Rule |
|---|---|
| Documentation | `GUIDE.md` only (see the introduction). Gaps go to `GUIDE-GAPS.md`. |
| Location | `examples/sophisticated/` for the application, `test/examples/sophisticated.test.ts` for its test. Change no other existing file except adding `"sophisticated"` to the `include` array of `examples/tsconfig.json`. |
| Imports | The package by name, as a consumer would: `import { Workspace } from "doltlite-workspace"` and `import { compose } from "doltlite-workspace/mapper"`. Local files with their `.ts` extension: `import { Item } from "./domain.ts"`. |
| TypeScript | Only *erasable* syntax (GUIDE section 2): no `enum`, no constructor parameter properties, no `namespace`. Use plain fields and union types. `strict` mode. |
| Dependencies | None new. Node built-ins (`node:fs`, `node:path`, `node:os`, `node:readline/promises`, `node:util`) are fine. |
| Data | Synthetic only (`sup-0001`, `sku-000123`, `wh-north`). No personal data anywhere: not in seeds, logs, commit messages or errors. Fields that would hold sensitive data in real life (`bank_ref`) get obvious placeholders (`REF-0001`). |
| SQL | Values always as parameters; identifiers only from code. |
| Peer | The colleague is simulated with a standalone `DoltLiteInstance` that commits on `main` (GUIDE sections 4 and 11) and, in milestone 2, also with a second in-process workspace. Standalone connections write only for the colleague, the staging branch creation and the administrator's promotion (14.7); the application itself writes only through workspaces. |
| Determinism | The default run is fully deterministic: same output and same final data on every run in a fresh folder. The seeds, edits, peer changes and decisions below are exact; ids of new rows are fixed by diffing graph B first, then the import, then graph A. |
| Command line | `--data <folder>` (created if missing; default: a new temporary folder whose path is printed), `--decisions scripted\|theirs\|abort\|agent` (default `scripted`; `agent` from milestone 2), `--interactive` (overrides `--decisions`), and from milestone 2 `--crash-after <state>` and `--abandon-job`. An unknown flag or value prints a usage line and exits with code 2. |
| Performance | Seed with recursive CTEs inside the `createDatabase` schema string (GUIDE section 12). A full run must take well under 10 s, so each test stays under the 20 s limit. |
| Repository facts | Verified for you: `npm run build`, `npm run typecheck:examples` and `npm test` exist; `examples/tsconfig.json` exists (with an `include` array); the vitest configuration maps the package names to the library. |

## 3. Layout

```
examples/sophisticated/
  main.ts           entry point: node examples/sophisticated/main.ts [--data <folder>] [--interactive] [--decisions scripted|theirs|abort|agent]
                    [--crash-after <state>] [--abandon-job]
  databases.ts      schemas, seed data, create if missing, housekeeping
  sources.ts        the queries (including the two subset queries), all read through the workspace
  domain.ts         classes and value objects of both graphs
  mappings.ts       the two mappings and the import mapping
  scenario.ts       the app's own edits (deterministic)
  peer.ts           the simulated colleague: burst 1 and burst 2 (section 7)
  conflicts.ts      readConflicts (GUIDE 7.9), constraint-violation detection, rule problems, printing
  resolver.ts       the Resolver interface and its implementations (scripted, theirs-everywhere, interactive console)
  resolve.ts        applying decisions to the objects (domain code)
  save.ts           change set -> sandbox, cross-database rules (early and as the mergeBack validate hook), the merge loop
  verify.ts         independent integrity checks after the final merge
  migrate.ts        (milestone 2) schema v2 through a migration workspace
  job.ts            (milestone 2) the job record, crash and resume
  colleague.ts      (milestone 2) the in-process colleague session and hints
  agent-resolver.ts (milestone 2) the resolver that only gets an agent view
  staging.ts        (milestone 2) the staging branch and the proposal workspace
  README.md         what the example shows, how to run it, what the output means
  GUIDE-GAPS.md     only if the guide was missing something
test/examples/sophisticated.test.ts
```

## 4. The databases (synthetic data only)

No SQLite `FOREIGN KEY` clauses: references inside and between databases are application rules, checked early and again by the `mergeBack` validate hook (GUIDE section 10).

### 4.1 `partners.db`: read through a subset

| Table | Columns |
|---|---|
| `suppliers` | `id TEXT PRIMARY KEY`, `display_name TEXT NOT NULL`, `rating TEXT NOT NULL CHECK (rating IN ('A','B','C'))`, `active INTEGER NOT NULL DEFAULT 1`, `payment_terms_days INTEGER NOT NULL DEFAULT 30`, `bank_ref TEXT NOT NULL DEFAULT ''` |
| `supplier_sites` | `supplier_id TEXT NOT NULL`, `kind TEXT NOT NULL`, `region TEXT NOT NULL`, `PRIMARY KEY (supplier_id, kind)` |
| `audit_log` | `id INTEGER PRIMARY KEY`, `supplier_id TEXT NOT NULL`, `at TEXT NOT NULL`, `note TEXT NOT NULL` (seed 5,000 rows) |

Seed (exact; `n` = 1 … 12, `pad4(n)` = `0001`…):

- `suppliers`: `id = 'sup-' || pad4(n)`, `display_name = 'Supplier ' || pad2(n)`, `rating = ['A','B','C'][(n-1) % 3]`, `active = 0` for n = 4 and 9 else 1, `payment_terms_days = 30 + (n % 3) * 15`, `bank_ref = 'REF-' || pad4(n)`.
- `supplier_sites`: a `main` site for every supplier with `region = ['north','south','east','west'][(n-1) % 4]`; a `returns` site (`region = 'central'`) for even n.
- `audit_log`: 5,000 rows, `id = i`, `supplier_id = 'sup-' || pad4((i % 12) + 1)`, `at = '2026-01-01'`, `note = 'event ' || i`. Generate them with a recursive CTE in the `createDatabase` schema string (GUIDE section 12), not with 5,000 calls.

New suppliers created by the app get the defaults for the hidden columns (`payment_terms_days = 30`, `bank_ref = ''`).

The app reads it **only** through:

- **Q1 `activeSuppliers`**: `SELECT id, display_name, rating FROM suppliers WHERE active = 1` (filters rows and columns);
- **Q2 `supplierRegions`**: `SELECT s.supplier_id, s.region FROM supplier_sites s JOIN suppliers p ON p.id = s.supplier_id WHERE s.kind = 'main' AND p.active = 1` (a join).

Never read: `payment_terms_days`, `bank_ref`, inactive suppliers, `returns` sites, `audit_log`. Everything the app sees is writable (GUIDE section 9): renaming a supplier, changing its rating, changing its main region, creating a supplier (hidden columns take their defaults), and deactivating one (it then leaves Q1).

### 4.2 `inventory.db`: shared, feeds both graphs

| Table | Columns |
|---|---|
| `items` | `id INTEGER PRIMARY KEY`, `sku TEXT NOT NULL UNIQUE`, `name TEXT NOT NULL`, `unit_cost_cents INTEGER NOT NULL`, `active INTEGER NOT NULL DEFAULT 1` |
| `warehouses` | `id TEXT PRIMARY KEY`, `name TEXT NOT NULL` |
| `stock` | `warehouse_id TEXT NOT NULL`, `item_id INTEGER NOT NULL`, `on_hand INTEGER NOT NULL`, `reorder_level INTEGER NOT NULL DEFAULT 0`, `PRIMARY KEY (warehouse_id, item_id)` |
| `tags` | `id INTEGER PRIMARY KEY`, `label TEXT NOT NULL UNIQUE` |
| `item_tags` | `item_id INTEGER NOT NULL`, `tag_id INTEGER NOT NULL`, `PRIMARY KEY (item_id, tag_id)` |

Seed (exact; `i` = 1 … 40, warehouse index `k` = 0, 1, 2):

- `items`: `id = i`, `sku = 'sku-' || pad6(i)`, `name = 'Item ' || pad2(i)`, `unit_cost_cents = 100 * i`, `active = 1`.
- `warehouses`: `wh-north` "North" (k = 0), `wh-south` "South" (k = 1), `wh-east` "East" (k = 2).
- `stock`: a row for item i in warehouse k when `(i + k) % 4 != 0`, with `on_hand = (i * 7 + k * 13) % 50 + 1`, `reorder_level = 5`.
- `tags`: ids 1 … 5, `label = 'tag-' || id`.
- `item_tags`: `(i, ((i - 1) % 5) + 1)` for every item, plus `(i, (i % 5) + 1)` when `i % 3 = 0`.

Read fully.

### 4.3 `purchasing.db`

| Table | Columns |
|---|---|
| `purchase_orders` | `id INTEGER PRIMARY KEY`, `supplier_id TEXT NOT NULL`, `status TEXT NOT NULL CHECK (status IN ('draft','sent','received','cancelled'))`, `ordered_at TEXT NOT NULL` (ISO timestamp) |
| `po_lines` | `po_id INTEGER NOT NULL`, `line_no INTEGER NOT NULL`, `item_id INTEGER NOT NULL`, `qty INTEGER NOT NULL CHECK (qty > 0)`, `unit_cost_cents INTEGER NOT NULL`, `PRIMARY KEY (po_id, line_no)` |

Seed (exact; `n` = 1 … 30, active suppliers in order `S = [1, 2, 3, 5, 6, 7, 8, 10, 11, 12]`):

- `purchase_orders`: `id = n`, `supplier_id = 'sup-' || pad4(S[(n-1) % 10])`, `status` = `cancelled` if `n % 7 = 0`, else `received` if `n % 5 = 0`, else `sent` if `n % 3 = 0`, else `draft`; `ordered_at = '2026-01-' || pad2(n) || 'T00:00:00.000Z'` (the form `isoDate` writes, so stored dates stay uniform).
- `po_lines`: `(n % 4) + 1` lines per order; line `k` (1-based) has `item_id = ((n * 3 + k * 5) % 40) + 1`, except that item 12 becomes 13 and item 17 becomes 18 (no seeded line references items 12 or 17), `qty = (n + k) % 9 + 1`, `unit_cost_cents = 100 * item_id`.
- Two more orders of the **inactive** supplier `sup-0004`: ids 31 and 32, `draft`, `ordered_at = '2026-02-01T00:00:00.000Z'`, one line each (item 1, qty 1, 100). They are hidden by the subset: the graph skips them (`orphans: "skip"`), they must stay untouched, and **their ids must still be passed as `known`** so the app's new order does not take id 31.

Named orders used below: **P-1** = order 1 (`draft`, `sup-0001`, 2 lines), **P-2** = order 2 (`draft`, line 1 references item 13), **P-B** = order 3 (`sent`, 4 lines; line 2 has qty 6), **P-7** = order 7 (`cancelled`). Read fully. `supplier_id` points into `partners.db`, `item_id` into `inventory.db`.

### 4.4 Rules between databases (checked early in memory, and again by `mergeBack({ validate })`)

The rule checks may read **key columns only** of rows the graphs hide (`SELECT id FROM suppliers`, which includes the inactive `sup-0004` that orders 31 and 32 point at). That is not reading hidden content, and it is how the hidden orders stay valid.

1. Every purchase order's `supplier_id` exists in `partners.suppliers`.
2. Every PO line's `item_id` exists in `inventory.items`.
3. A line of a `draft` or `sent` order must reference an **active** item.
4. Every `stock` row and every `item_tags` row references an existing item (and tag).

## 5. The two graphs and the import

**Graph A, `Procurement`** (callback style: `fromRow` / `toRows`, classes with methods):
`Supplier { id, name, rating, region, orders: Map<number, PurchaseOrder>, rename(), rate(), moveTo(region) }` built from Q1 plus a lookup into Q2, written to `suppliers` (only `id`, `display_name`, `rating`, `active`) and to the `main` row of `supplier_sites`;
`PurchaseOrder { id, status, orderedAt: Date, lines: PoLine[], total (computed, never written), send(), cancel() }` as a child of `Supplier`;
`PoLine { lineNo, qty, unitCost: Money, item: Item }` as a child of `PurchaseOrder`, where `item` is a **reference** (`reference: true`): graph A never writes items.

**Graph B, `Stock`** (declarative `fields` with converters, mixing callbacks only where needed):
`Item { id, sku, name, unitCost: Money, active: boolean, tags: Set<Tag> }` (root, **owns** items), `Tag { id, label }` (root), `item_tags` as a link between `Item` and `Tag`, `Warehouse { id, name, levels: StockLevel[] }` (root) with `StockLevel { item: Item, onHand, reorderLevel }` as a child (its `item_id` comes from the referenced `Item` object, so re-pointing a level or a line at another item is a matter of assigning another object).

**Import:** a JSON price feed (a string in the code, parsed and checked with an allowlist before any object exists) of `{ sku, name, unitCost }` items: a known `sku` becomes an update of `unit_cost_cents` only; an unknown one a new item (GUIDE section 8.C, imports). The import's changes are merged with graph B's (`merge`), and a contradiction would throw `ChangeSetConflictError`.

**Shared database:** `inventory.db` feeds both graphs; only graph B and the import write it.

**Modelling details (all in GUIDE section 8.C):**

- New supplier ids are text: `newKey` reads `ctx.existingKeys("partners", "suppliers")`, parses the numbers and pads (`sup-0013`); pass the ids of hidden suppliers as `known` (`{ target, key: { id }, row: { id } }`).
- Hidden orders 31 and 32 and their lines are skipped with `orphans: "skip"` on **both** the order and the line entity; pass the ids of hidden orders as `known` too (that is what makes the new order id 33).
- In graph B declare `item` (and `tag`) **before** `warehouse` and its `level` children, so a new item has its id when a level that points at it is written.
- Graph A's lines point at graph A's own reference `Item` objects, except order 33's line 1, which holds graph B's new `Item` object (its id exists after graph B's `diff`). An existing item that no line uses yet (item 25 for P-1's new line, item 30 for P-2's re-point) is reached with the compose result's `lookup("item", { id: 25 })` (GUIDE 8.C).

## 6. The app's own edits (phase 1, deterministic)

Graph A:

- create supplier `sup-0013` "Supplier 13", rating `B`, region `east` (its id from `newKey`, counting the hidden suppliers' ids too), with a new `draft` order dated `2026-03-01T00:00:00.000Z` that gets **id 33** (31 and 32 are hidden but `known`) and two lines: line 1 for graph B's new item `sku-000900` (qty 10, 4000), line 2 for item `sku-000017` (qty 5, 1700);
- upgrade `sup-0002` from `B` to `A` with a method; move `sup-0005` from `north` to `south`;
- P-1: add line 3 (item 25, qty 2, 2500);
- P-B: change line 2's qty from 6 to 60;
- P-7: delete it with its lines;
- P-2: re-point line 1 from item 13 to item 30 (assign the other `Item` object).

Graph B:

- create item `sku-000900` "Gadget", cost 4000 (gets **id 41**), with stock 25 in `wh-north` and tag 4;
- rename item 5 to "Item 05 deluxe";
- **item X** = item 10: cost 1000 → 1050; **item Y** = item 11: cost 1100 → 1150; **item W** = item 12: deactivate (no line references item 12);
- stock: `(wh-north, 1)` on_hand → 40, `(wh-south, 2)` on_hand → 0;
- tags: remove tag 1 from item 1, add tag 3 to item 2.

Import (JSON, in this order): `sku-000020` cost 21.00 (an update of the cost only; graph B does not touch item 20), new `sku-000801` "Feed item A" 8.01 (**id 42**), new `sku-000802` "Feed item B" 8.02 (**id 43**).

Validate early (section 4.4 rules on the rows read plus the change set), then `diff` both graphs and the import, `merge`, `order` (declare the cross-database dependencies), `toSql`, apply in the sandbox (through `ws.agentView()`, GUIDE 7.7), `saveWork`.

Two things to get right (both are covered by GUIDE section 8): graph B and the import both create items, so new ids must not be handed out twice (`rowsInserted` passed as `known`); and graph A's new line points at graph B's new `Item` object, whose id exists only after graph B's `diff` assigned it, so diff graph B (and the import) before graph A.

## 7. The colleague (simulated peer) and the conflicts it causes

`peer.ts` exposes two bursts. Each opens a standalone `DoltLiteInstance` per file on `main` with its own committer (`Peer`, `peer@example.invalid`), applies its statements and commits (GUIDE section 11). `main.ts` calls **burst 1 after the app's `saveWork`, then runs the review (below; `ws.diff()` lists only the sandbox's own changes, so the colleague's commits do not disturb it), then the first merge attempt**, and **burst 2 after the conflicts of burst 1 are resolved and saved, before the next merge attempt** (a hook, so the test can drive it too).

### Burst 1

| # | The peer, on `main` | Versus the app | What DoltLite reports | Scripted decision | Expected final state |
|---|---|---|---|---|---|
| C1 | item X: cost 1000 → 1100 **and** renames it to "Item 10 zinc" | app: 1000 → 1050 | data conflict on that row (cost changed on both sides) | a **third value**: 1075 (the negotiated price) | cost 1075, **the peer's name "Item 10 zinc" kept** (a whole-row plan would lose it: GUIDE section 6) |
| C2 | item Y: 1100 → 1180 | app: 1100 → 1150 | data conflict | **theirs** | cost 1180 |
| C3 | deletes line 2 of P-B | app changed its qty to 60 | data conflict (modified vs removed) | **mine**: restore the line | the line exists with qty 60 and its original item and cost |
| C4 | item W: renames it to "Item 12 v2" | app deactivated it | **nothing**: different columns of the same row merge | (no question asked) | "Item 12 v2" **and** inactive |
| C5 | inserts item id 900, `sku-000900`, "Peer gadget", cost 4200 | app created `sku-000900` with id 41 | **constraint violation** on `items` (UNIQUE `sku`), no rows; it also blocks `syncFromSource` | **adopt theirs**: drop item 41, add an exact copy of the peer's row (id 900), re-point the app's stock level `(wh-north, 41)`, its tag link `(41, 4)` and line 1 of order 33 (in `purchasing.db`) to 900 (the line keeps its qty 10 and unit cost 4000). Apply the `items` deletes before the inserts (GUIDE 8.D, "a unique value moving"); only `items` needs it | one item `sku-000900` (id 900, the peer's values); stock `(wh-north, 900)` = 25, link `(900, 4)`, order 33 line 1 → 900; no row anywhere refers to 41 |
| C6 | sets on_hand of `(wh-south, 30)` to 99 and adds tag 1 to item 20 | nothing | clean | (no question) | the peer's values |
| C8 | sets on_hand of `(wh-north, 1)` to 45 | app set it to 40 | data conflict on `stock` | **policy, no question**: stock counts from this app (the warehouse scanners) win. Applied in the sync plan (`{ inventory: { default: "source", tables: { stock: "sandbox" } } }`, GUIDE 7.9), left out of the questions, printed as "resolved by policy" | on_hand 40 |
| C9 | renames `sup-0003` on `partners.db` **without committing** (its process "is still working"), and commits it only when the app's hook asks it to | nothing on that row | the first merge attempt throws `LibraryError` `SOURCE_DIRTY` (before any conflict check; `previewMerge` throws it too) | **wait and retry**: print who must act, call the colleague's `finish()` hook (it commits), try again | the peer's name for `sup-0003` |

### Burst 2 (after the resolution of burst 1 was saved)

| # | The peer | Versus the app | What happens | Scripted decision | Expected final state |
|---|---|---|---|---|---|
| C7 | deactivates item 17 | line 2 of the app's new order 33 references it (no seeded line does) | every file merges cleanly, but **rule 3** fails: `mergeBack({ validate })` is refused with `problems` | **substitute**: re-point the line at item 18 and take its current cost (1800); the resolver is offered the active items | order 33 line 2 → item 18, cost 1800, qty 5; item 17 stays inactive |

A **merge attempt** is one call of `mergeBack`. The loop allows 6 attempts by default (burst 1: source dirty, then constraints, then data conflicts; burst 2: rules; then success, plus one spare) and takes the limit as an option. Classify every refusal first (GUIDE 7.9, `refusalOf`, plus `LibraryError` codes such as `SOURCE_DIRTY`).

### Review before the first merge attempt (GUIDE 7.2)

After `saveWork` and before merging, print what is about to be published and check it:

- `ws.status()`: per database `unmergedCommits`, `behindSource`, `sourceDirty`;
- `ws.diff()`: changed tables per database with their `stat` counts; the set must equal `partners: suppliers, supplier_sites`, `inventory: items, item_tags, stock`, `purchasing: po_lines, purchase_orders` (otherwise stop: the app changed something it should not have);
- `ws.log()`: the sandbox commit messages;
- an `approve(summary)` step (scripted: approve; `--decisions abort`: reject, which discards and changes nothing).

### The resolution flow (`save.ts`)

Follow GUIDE 7.9; in short, a loop with a limit of attempts:

0. **Source dirty** (C9): `SOURCE_DIRTY` is thrown before anything else; report it, call the colleague's `finish()` hook, retry. Never work around it.
1. **Constraint violations first** (C5): `previewMerge()` shows `constraintViolations`. Find the clash by reading `dolt_at_items(<source branch>)` from inside the sandbox, ask the resolver, apply the decision **in the objects of graph B and graph A**, write the change set, `saveWork`.
2. **Data conflicts** (C1 to C3, and C8 by policy): `previewMerge({ includeRows: true })` → `readConflicts` (primary keys from `pragma_table_info`, GUIDE 7.9) → split into "by policy" (table `stock`) and questions → present → ask the resolver → `syncFromSource({ resolutions: { partners: { default: "source" }, purchasing: { default: "source" }, inventory: { default: "source", tables: { stock: "sandbox" } } } })` → re-read every source and **re-compose both graphs** (fresh snapshots) → apply each decision to the fresh objects (C1 sets the cost and nothing else, so the peer's name survives; C3 re-creates the `PoLine` in its order) → `diff` → `merge` → `order` → `toSql` → apply → `saveWork`.
3. **Merge** with `mergeBack({ validate })`. If refused with `problems` (C7, after burst 2): present the problems, ask the resolver, `syncFromSource()` (clean), re-read and re-compose, apply in the objects (re-point the line), write, `saveWork`, merge again.
4. On a partial merge, never discard (GUIDE section 6). On a refusal the user chose not to resolve (`abort`), `destroy({ discard: true })`: nothing changed.

The final `mergeBack` must succeed **without** `resolutions` and **without** `force`.

## 8. Raising conflicts to the user

- Print a clear, stable report for every round: the kind (both changed / one deleted / both created / constraint / rule between databases), database, table, key, a business label (the item's sku and name, the order id and supplier), and per column `base`, `yours`, `theirs` with the conflicting columns marked. Example:

  ```
  CONFLICT 1 of 3  inventory.items {id: 10}  sku-000010 "Item 10"
    both changed the same cell
    name             base="Item 10"  yours="Item 10"   theirs="Item 10 zinc"   (only theirs changed)
    unit_cost_cents  base=1000       yours=1050        theirs=1100             <- both changed
    options: [m]ine  [t]heirs  [v]alue
  DECISION 1: value unit_cost_cents=1075 (scripted)
  ```

- Also make the same information available as JSON (the `RowConflict` records plus problems and violations), the shape you would hand to an LLM, and log the decisions with them (they are the audit trail). Mention the decisions in the `saveWork` message.
- One question type per kind, each with its own answers (a discriminated union, so the interactive prompt shows the right options):
  - row conflict: `mine | theirs | values` (plus `abort`);
  - duplicate under a unique constraint: `adopt-theirs | rename-mine` (plus `abort`);
  - broken rule between databases: `substitute <item> | remove-line | restore` (plus `abort`).
- A `Resolver` interface decides; implementations: **scripted** (default: the decisions of section 7, so the run is deterministic), **theirs everywhere** (`--decisions theirs`: every question answered with the peer's side; C3 the line stays deleted; C5 adopt theirs; C7 accept the peer's deactivation by removing the offending line from the draft order), and **interactive** (`--interactive`: asks on the console with `node:readline/promises`; not used by the tests).

## 9. Integrity guarantees and how they are proven (`verify.ts`)

Checked with an independent reader (plain SQL through standalone read-only connections on `main`, never the mapper), after the final merge:

- **Exact end state** of every changed table equals the expected rows, computed independently from the seeds, the app's edits, the peer's bursts and the decisions.
- **Decisions honored:** C1 cost 1075 and the peer's name; C2 1180; C3 line restored with qty 60; C4 both changes; C5 exactly one `sku-000900`, id 900, the peer's values, and every app reference re-pointed (no row anywhere points at id 41); C6 the peer's values; C7 the line points at item 18 with cost 1800; C8 on_hand 40; C9 the peer's name for `sup-0003`.
- **Hidden data untouched:** `dolt_hashof_table('audit_log')` unchanged; inactive suppliers and their orders unchanged; `payment_terms_days` and `bank_ref` of every pre-existing supplier unchanged.
- **Rules of section 4.4** hold on the merged data.
- **History:** `main` of each file contains the peer's commits and the app's merge commit(s), recognized by the job's sandbox name (`Merge ws-soph-…`: from milestone 2 the migration workspace leaves its own `Merge ws-… into main` commit on every `main`, so "no app change landed" checks must name the job's sandbox, not any `ws-` merge); no `ws-` branch is left (`SELECT name FROM dolt_branches`): only `main`, plus `staging` in `inventory.db` from milestone 2.
- **Refusals changed nothing:** right after each refused merge attempt, the heads of all three `main` branches equal what the peer left.

## 10. Tests (`test/examples/sophisticated.test.ts`)

Use `import { describe, it, expect } from "vitest"`. The repository's vitest configuration already maps `doltlite-workspace` and `doltlite-workspace/mapper` to the library, and runs every `test/**/*.test.ts` (20 s per test; keep each test well below). Create a temporary folder per test with `fs.mkdtempSync(path.join(os.tmpdir(), "dlw-soph-"))` and remove it at the end (`fs.rmSync(dir, { recursive: true, force: true })`), after every workspace and connection is closed.

1. **Happy path with scripted decisions**: the full run; every check of section 9 passes; the console output contains each conflict report and decision.
2. **Theirs everywhere**: the final state equals the peer's version for every row that was asked about, while the app's non-conflicting work is merged and C8 still follows the policy (on_hand 40).
3. **Abort**, twice: `--decisions abort` rejects in the review step (before any merge attempt), and a resolver that answers `abort` to the first conflict question; in both cases every `main` head afterwards equals what it was before the merge attempt (the colleague's head where burst 1 already ran), no `ws-` branch is left, no app change landed.
4. **The whole-row trap**: a reduced scenario (the app's item X cost edit and the colleague's C1 change only, no other burst) resolved with `rows: [{ pk: { id: 10 }, take: "sandbox" }]` loses the colleague's rename, which is why the example resolves in objects; a second variant uses `force: true` with the same result.
5. **The peer moves again during resolution** (burst 2): the loop goes round again and still ends clean; with `attempts` too low it stops and leaves the real data untouched.
6. **Idempotent startup**: running twice on the same `--data` folder: the second run finds the databases "already there", housekeeping finds no leftover sandboxes, and since the scenario was already applied (marker: an item with `sku-000900` exists in `inventory.db`, which is read fully) it only reads, composes both graphs, checks the rules of section 4.4 and prints a summary, without a peer and without writing (its heads stay unchanged).
7. **Library refusals**: `previewMerge` before `saveWork` throws `UNSAVED_WORK` (the app always saves first); C9's `SOURCE_DIRTY` is reported and retried; a statement such as `SELECT dolt_commit('-Am', 'x')` sent through the agent view throws `NOT_ALLOWED_IN_WORKSPACE`; the review step rejects a sandbox whose changed tables differ from the expected set.
8. **Spawned run** of `node examples/sophisticated/main.ts` (with `process.execPath`; on Node 22 add `--experimental-strip-types`): exit code 0 and the key lines of the output. The spawned process imports the package by name, which resolves to the built `dist/` folder: run `npm run build` once before (if `dist/` is missing, the spawned test must fail with a clear message, not hang).

## 11. How to run and check

```sh
npm run build                                  # once: the example imports the built package
node examples/sophisticated/main.ts            # Node 24
node --experimental-strip-types examples/sophisticated/main.ts   # Node 22.12
npx vitest run test/examples/sophisticated.test.ts
npm run typecheck:examples                     # after adding "sophisticated" to examples/tsconfig.json
```

All existing tests must keep passing (`npm test`).

## 12. Documentation (`examples/sophisticated/README.md`)

What the example shows, how to run it (flags), the three databases and the two subset queries, the two graphs and the import, a walk through each conflict (C1 to C9): what the peer did, what DoltLite reported (or did not), what the user decided (or which policy applied), how the objects were changed, and why the final merge is clean. Then one subsection per milestone-2 feature (resume, hints, migration and schema conflict, value types, mapper extras, agent resolver, staging) and the coverage matrix of section 15 with links to the code. End with "what to copy into your own application" (the resolver interface, `readConflicts`, `refusalOf`, the loop, the job record) and the integrity proof.

## 13. Work order

1. Databases, seeds, create if missing, housekeeping; sources and the subset queries.
2. Domain classes; both mappings and the import mapping; compose and a no-op diff (an unedited graph must give an empty change set).
3. The app's edits, early validation, write-back into the sandbox, `saveWork`; a merge without the peer must succeed (keep this as a test helper).
4. The peer's bursts; conflict reading and printing; the resolver; constraint violations; the data-conflict loop; the validate loop.
5. Review before merge, policies (C8), source dirty (C9), verification, tests, README: **milestone 1 done**.
6. Milestone 2 in the order of section 14 (14.3 and 14.4 first, since later items rely on the v2 columns), each with its tests; update the README and the expected changed tables (14.5 adds `warehouses` to `inventory`).
7. `GUIDE-GAPS.md` if needed, then the full suite (`npm test`) and `npm run typecheck:examples`.

## 14. Milestone 2: the rest of the library

Each item below extends the same application and has its own test(s) in `test/examples/sophisticated.test.ts`. Milestone 1's results (final data of the scripted run) must not change unless an item says so.

### 14.1 Crash and resume in the middle of conflict resolution (GUIDE 7.4, 7.8)

- A **job record** `<data>/job.json`: `{ id, sandboxBranchName, sourceBranch: "main", files, state, peer: { burst1: "pending" | "uncommitted" | "done", burst2: "pending" | "done" }, questions: [...], decisions: [...], changeSet }`, written before the first attach and after every step. `sandboxBranchName` is fixed per job (for example `ws-soph-` plus a short id from the job id), so a restart can find it. `state` goes `started` → `saved` → `constraints-fixed` → `conflicts-resolved` → `rules-fixed` → `merged` → `done`, and is written only **after** the `saveWork` that completes a step. Burst 2 (C7) runs after `conflicts-resolved`.
- Every question (its conflict records, as JSON) and its decision are stored in the job as soon as the decision is taken; `changeSet` holds the app's phase-1 change set (`serializeChangeSet`).
- `--crash-after <state>` makes the process exit with code 3 right after the job reached that state (a simulated kill: no `destroy`, no cleanup). It also accepts `after-sync`, a checkpoint **inside** the conflict step (after `syncFromSource`, before its `saveWork`), so the in-step recovery below can be tested.
- On start, if `job.json` exists and is not `done`: housekeeping treats its sandbox as **live** (GUIDE 7.8: filter `listSandboxes` with your own records), the workspace attaches with `resume: true` after `SANDBOX_EXISTS`, the colleague's bursts that are `done` are not repeated (if burst 1 is `uncommitted` and the source is dirty, call the colleague's idempotent `finish()`: uncommitted edits survive a killed process, GUIDE 4), stored decisions are reused (the resolver is **not** asked again for anything already answered), and the loop continues from the next merge attempt.
- A crash **inside** a step (after `syncFromSource` but before its `saveWork`) leaves synced data plus unsaved writes in the sandbox. On resume, if decisions for that step are stored but the step's state is not, re-compose from the sandbox, re-apply the stored decisions (they set absolute values, so applying them twice is harmless), write the difference and save; if the sync had not happened (`behindSource > 0`), redo the step from the sync.
- `--abandon-job` instead deletes the job's sandbox with `deleteSandboxes(file, [name], { force: true })`, compacts the files, marks the job `abandoned` and exits: nothing of the job reaches `main`.
- Tests: crash after `conflicts-resolved` (a spawned process, exit code 3), restart (same folder) finishes with exactly milestone 1's final data, and a counting resolver is asked only C7 (burst 2 had not happened yet); crash after `rules-fixed`, restart: 0 questions; crash after `saved`, then `--abandon-job`: every `main` head equals the colleague's, no `ws-` branch is left.

### 14.2 The colleague as a second workspace in the same process, with hints (GUIDE 7.6, 13)

- Burst 2 (C7) is performed by a **second `Workspace`** in the same process ("colleague session", committer `Colleague`, `colleague@example.invalid`): it attaches `inventory.db`, deactivates item 17, saves, and merges. Burst 1 stays a standalone connection (another process).
- The app's workspace runs `enableHints(ws)` from `doltlite-workspace/hints` for the whole session and prints every `conflict-risk` event (`HINT inventory.items: sandbox-overlap (table) with ws-…`, then `source-moved`). `await hints.conflictHints()` is printed in the review step too. Stop hints before `destroy`.
- Tests: the run records at least one `sandbox-overlap` and one `source-moved` hint for `inventory` (events arrive asynchronously and carry the whole list: poll `await hints.conflictHints()` briefly instead of expecting an event at a fixed moment); the colleague session's merge lands before the app's final merge (two workspaces on the same files, merges serialized).

### 14.3 Schema migration and a schema conflict (GUIDE 12)

- The seeds are schema **v1**, with a `schema_version(v INTEGER PRIMARY KEY, note TEXT NOT NULL DEFAULT '')` table holding `(1, 'v1')` in each database. At startup, before the main session, a **migration workspace** brings every database to **v2** in one atomic multi-statement string per database, idempotent through `schema_version` (GUIDE 12 snippet):
  - `purchasing`: `purchase_orders.expected_at TEXT` (nullable), `purchase_orders.erp_ref INTEGER` (nullable), `po_lines.note TEXT NOT NULL DEFAULT ''`;
  - `inventory`: `items.attributes TEXT NOT NULL DEFAULT '{}'` (JSON), `items.thumbnail BLOB` (nullable);
  - `partners`: no column change, `schema_version` only.
  The second run (test 6 of section 10) finds v2 and migrates nothing (no `saveWork`, no merge: heads unchanged). Order at startup: create if missing, housekeeping (it compacts, so nothing else may have the files open), migration, staging branch, then the main session.
- A test variant: while the migration workspace is open, the colleague adds `po_lines.note INTEGER` (nullable, no default) on `main`. The migration's merge is refused with `schemaConflicts` (the description says "different definitions"); the app undoes its column (`ALTER TABLE po_lines DROP COLUMN note`), saves, merges (the colleague's definition wins), syncs, and adds its column as `line_note TEXT NOT NULL DEFAULT ''` instead. Row 2 of `schema_version` was already inserted by the migration string, so record the deviation with `UPDATE schema_version SET note = 'note taken by another definition; using line_note' WHERE v = 2` (an insert would violate the primary key). The test checks the final columns.

### 14.4 Every converter and value type (GUIDE 5, 8.C)

With the v2 columns, the mappings use: `enumOf` for `purchase_orders.status` and `suppliers.rating`, `isoDate` for `ordered_at`, `nullable(isoDate)` for `expected_at`, `nullable(exactInteger)` for `erp_ref`, `jsonText` for `items.attributes`, `nullable(bytes)` for `items.thumbnail`, `boolean01` for `active`, and a custom `converter` for money. Phase-1 edits add: order 33 `expected_at = 2026-03-15T00:00:00.000Z` and `erp_ref = 9007199254740993n` (above 2^53: must stay exact end to end); item 5 `attributes = { "color": "red", "sizes": [1, 2] }` and `thumbnail = Uint8Array [0x89, 0x50, 0x4e, 0x47]`. Every JSON output (conflict reports, the job record, the audit file) uses `toJsonValue` for rows, so `bigint` and BLOBs are encoded (`"9007199254740993"`, `{ "$base64": … }`). Verification reads `erp_ref` back as the exact `bigint` and the BLOB bytes unchanged.

### 14.5 More of the mapper (GUIDE 8.C, 8.D)

- **A complete list:** the seed gets a fourth warehouse `wh-old` "Old" with no stock. A warehouse master list (JSON: `wh-north`, `wh-south`, `wh-east` and the new `wh-west` "West") is imported with `diff(…, undefined, …, { existing: <current warehouses rows>, scope: "complete" })`: it inserts `wh-west` and deletes `wh-old`.
- **Contradicting sources:** a second price feed that also changes item 10's cost (which graph B changed differently) makes `merge` throw `ChangeSetConflictError`; the app prints the database, table and key (`error.db`, `error.table`, `error.key`), refuses that feed (nothing of it is written) and continues with the rest. Test it with a flag or a test seam.
- **Validation:** the line entity's `validate` throws `ValidationError` (`new ValidationError(message, <the entity's name in the mapping>, key)`) for `qty <= 0`; a test edits a line to qty 0 and expects the error before any SQL runs.
- **Persisted change sets:** the merged phase-1 change set and the decisions go to `<data>/audit/<job id>.json` (the app creates the `audit` and job folders; the library never creates folders) (`serializeChangeSet`; read back with `deserializeChangeSet` in a test and compared), with `countChanges` printed; `isEmpty` checks the no-op diff of step 2 of the work order; `tableOf` and `dependenciesOf` are used where they fit (verification, printing the write order).

### 14.6 An agent-style resolver (GUIDE 7.7, 13)

`--decisions agent` selects a resolver that receives only `ws.agentView()` (never the `Workspace`) and the text of `WORKSPACE_AGENT_GUIDE` (as its "instructions"; print its length, do not call any LLM). It inspects with the view only (`describe`, `diff`, `queryInstance` with `dolt_at_<table>(?)` to read `main`) and decides by fixed rules written to reproduce the scripted decisions: a cost conflict on a row where the colleague **also changed another column** (a reworked item: C1) takes the midpoint of yours and theirs, rounded down to the cent (1075); a cost conflict where only the cost differs (C2) takes theirs; a deleted row you modified is restored; a cost change only the colleague made is taken; a duplicate under a unique key is adopted; a broken "inactive item" rule is fixed with the next active item by id. It also tries `SELECT dolt_commit('-Am', 'x')` once and logs the `NOT_ALLOWED_IN_WORKSPACE` refusal. Tests: the agent's decisions equal the scripted ones, the final data equals milestone 1's, and the view has no `mergeBack`/`destroy` (`"mergeBack" in view === false`).

### 14.7 A staging branch (GUIDE 4)

At startup create a `staging` branch in `inventory.db` if missing (standalone `branch("staging")`). After the main session, a short **proposal workspace** attaches `inventory.db` with `attachInstance(…, { sourceBranch: "staging" })` (the workspace has no `defaultSourceBranch`), applies a proposed price list (items 21 and 22 +10 %), saves and merges into `staging` only. Verification: `staging` has the proposed prices, `main` does not. A test then promotes it like an administrator would (standalone connection on `main`, `merge("staging")`) and checks `main`.

### 14.8 The remaining calls

- `listInstances()` and `describe()` printed at startup (ids, branches; never print file paths in logs meant for an agent).
- The sources are read in parallel (`Promise.all` over `queryInstance`), as GUIDE 5 allows.
- The read-only second run uses `ws.getInstance("inventory").query(...)` for one read and `detachInstance("partners")` once it no longer needs partners (nothing to merge there).
- A `retrying` helper (GUIDE 6) wraps each merge attempt: it retries only errors with `retryable === true` (busy databases). A busy database is hard to provoke reliably, so a unit test feeds it fake errors (`{ retryable: true }` once, then success; a non-retryable error is not retried).
- On a `partial: true` refusal the loop stops, keeps the sandboxes and tells the user to run again (it cannot be provoked through the public API; review the code path).

## 15. Coverage matrix

Every public call must appear in the example (E) or its test (T):

| Area | Calls and features | Where |
|---|---|---|
| Creating and housekeeping | `createDatabase` (`FILE_EXISTS`), `listSandboxes`, `deleteSandboxes` (also `force`), `compactDatabase` | 4, 14.1 (E, T) |
| Workspace life cycle | `new Workspace` (`defaultSourceBranch`, `sandboxBranchName`, `committer`), `attachInstance` (`sourceBranch`, `resume`), `detachInstance`, `destroy` (`discard`), `getInstance` | 6, 14.1, 14.7, 14.8 |
| Reading and writing | `queryInstance`, `executeInstance` (single, multi-statement string), parallel calls, `dolt_at_<table>`, `pragma_table_info` | 6, 7, 14.3, 14.8 |
| Looking | `status`, `diff` (rows and `stat`), `log`, `describe`, `listInstances` | 7 (review), 14.8 |
| Saving and merging | `saveWork`, `previewMerge` (`includeRows`, `rowLimit`), `mergeBack` (`validate`), `previewSync`, `syncFromSource` (`resolutions` with table policy), `force` (only in a test), row-level plan (test 4) | 7, 10 |
| Agents | `agentView`, `WORKSPACE_AGENT_GUIDE`, guard refusal | 6, 14.6 |
| Hints | `enableHints`, `conflict-risk`, `conflictHints`, `stop` | 14.2 |
| Errors | `LibraryError` (`SOURCE_DIRTY`, `UNSAVED_WORK`, `SANDBOX_EXISTS`, `NOT_ALLOWED_IN_WORKSPACE`, `FILE_EXISTS`), `WorkspaceOperationError` (`reports`, `problems`, `partial`, `outcomes`), `retryable` | 7, 10, 14.8 |
| Values | `toJsonValue`, `bigint`, BLOB | 14.4 |
| Standalone | `DoltLiteInstance` (`query`, `execute`, `add`, `commit`, `branch`, `merge`, `status`, `close`) | 7 (peer), 9, 14.7 |
| Mapper | `defineMapping`, `compose`, `diff` (snapshot, `existing`, `known`, `scope: "complete"`), `merge`, `order` (extra dependencies), `toSql`, `rowsInserted`, `serializeChangeSet` / `deserializeChangeSet`, `isEmpty`, `countChanges`, `tableOf`, `dependenciesOf`, all converters, `MapperError`, `ChangeSetConflictError`, `ValidationError`, references, children, links, `orphans: "skip"`, `newKey` / `assignKey` | 5, 6, 14.4, 14.5 |
| Schema | migration through a workspace, `schemaConflicts` and its resolution | 14.3 |

Not covered on purpose: in-memory and plain SQLite files (refused by design), remotes, `dolt_ignore`, Bun.
