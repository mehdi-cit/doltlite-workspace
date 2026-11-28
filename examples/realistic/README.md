# Realistic example: three databases, two object graphs, one safe write-back

A small sales application built on `doltlite-workspace` and its [mapper](../../src/mapper/README.md). All data is synthetic.

```sh
npm run build
node examples/realistic/main.ts                    # Node 24 and newer, a fresh temporary folder
node --experimental-strip-types examples/realistic/main.ts      # Node 22.12
node examples/realistic/main.ts --data ./my-data   # a folder that already exists; a second run finds the databases already there
npm run typecheck:examples
```

## What it shows

1. **Create if missing** (`databases.ts`): `createDatabase` makes `crm.db`, `catalog.db` and `orders.db` with schema and seed data. A database that is already there is left alone (`FILE_EXISTS`).
2. **A read-only subset** (`sources.ts`): `crm.db` is seen only through two queries. **Q1** `activeCustomers` selects `id, display_name, tier` of active customers; **Q2** `customerRegions` joins the default address region. The app never reads inactive customers, `credit_limit_cents`, `internal_notes` or the 5,000-row `interactions` table, and it must not change them.
3. **Two independent object graphs** (`mappings.ts`, `domain.ts`):
   - **Graph A**, customers with their orders (callback style, classes with methods, `Money` value objects, orders in a `Map`). Products are read-only references.
   - **Graph B**, the catalog (declarative style with converters, categories and products linked many-to-many through `product_categories`, `Set` containers). It owns the products.
   - `catalog.db` feeds both.
4. **Objects that never came from a database**: a price list arrives as JSON text, is checked, and is mapped straight to rows (an existing sku becomes a price update, a new sku a new product).
5. **Manipulation** (`scenario.ts`): plain TypeScript, no rows and no SQL. A creates a customer with an order, upgrades a tier through a method, adds a line, deletes a cancelled order, changes a region. B adds a category and two products, renames, re-prices, deactivates, removes and adds category links.
6. **Neutral change set to ordered SQL** (`save.ts`): `diff` each graph and the import, `merge` (contradictions are refused), check cross-database rules on the data as it will be, `order` (customers before orders, products before lines, children deleted first), `toSql`.
7. **Applied in a sandbox, merged back**: statements run in the workspace's sandbox branches, `saveWork`, `previewMerge`, `mergeBack`. Any failure or conflict throws before a source changes; the sandboxes are discarded.
8. **Integrity proof** (`verify.ts`): with plain SQL on the real `main` branches (no mapper), compared with a hand-written list of expected changes.

## What is checked afterwards

- each database changed only its own tables (crm: customers, addresses; orders: orders, order_lines; catalog: categories, products, product_categories);
- every table's rows equal the expected rows exactly;
- `interactions` has the same table hash and row count; `active`, `credit_limit_cents` and `internal_notes` of every existing customer are unchanged (updates write only the changed columns); inactive customers and their orders are unchanged;
- orders still point to existing customers, lines to existing orders and products (across databases, which SQL cannot enforce).

`test/examples/realistic.test.ts` also proves the failure cases: a failing statement, a peer changing the same product on a source, an import contradicting graph B, and a hostile price list each leave every source branch where it was.

## Two details worth noticing

- **Hidden ids.** A graph cannot see the rows a subset hides, so a new customer id or order id could collide with one. The example passes the ids in use as `known` rows (only ids, never the hidden content).
- **Conflicts between sources of change.** If the import and graph B changed the same product differently, `merge` throws before anything is written.
