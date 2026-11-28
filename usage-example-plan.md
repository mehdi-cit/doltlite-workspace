# Plan: a realistic usage example and a generic two-way row/object mapper

Source of the requirements: `example.txt`. Decisions taken with the owner are marked **(decided)**. Points I chose myself are listed in section 11 for confirmation before work starts.

## 1. Goal

A realistic TypeScript example application that:

1. at startup creates its DoltLite databases from scratch when they do not exist (`createDatabase`), with seed data;
2. reads from **three** databases, one of which exposes only a **subset** of its data through **two queries**;
3. composes the rows into **two independent in-memory object graphs** of arbitrary TypeScript constructs (classes, value objects, maps), with callbacks for full flexibility in **both directions**;
4. manipulates both graphs (create, update, delete), and also imports objects that never came from a database;
5. converts the edited objects back into a **neutral change set** and saves it through a `Workspace`: sandbox, `saveWork`, `previewMerge`, `mergeBack`;
6. proves that no data was corrupted and that every database received exactly its own legitimate changes.

The code that turns rows into objects and objects back into rows is a **generic, reusable mapper**, independent of `doltlite-workspace`'s core and of the example.

## 2. Decisions

| Topic | Decision |
|---|---|
| Subset rule | **(decided, wording corrected)** A subset limits what the app *reads*, not what it can change. Data seen through the queries is fully writable: update, insert, delete and even change a column the query filters on (the row then leaves the subset). Writes go to the underlying tables and carry only the changed columns. Guaranteed untouched: columns and rows the app never reads, and tables it never uses. |
| Composition | **(decided)** **One database feeds both graphs.** Shared data must be written back once and consistently. |
| Write-back format | **(decided)** The mapper produces a **neutral change set**: per target table, inserts, updates (key plus changed columns only) and deletes. Turning it into SQL is a separate, optional step. |
| Location | **(decided)** The mapper lives in its own folder **and is exported by `doltlite-workspace`** as a subpath. It stays independent: no imports from the rest of the library, no dependency on DoltLite or SQL in its core. The example lives in its own folder. |
| Flexibility | **(decided)** Mapping works **both ways for arbitrary TypeScript constructs**, using callbacks and functions where a declarative description is not enough (section 6). |

## 3. Layout

```
src/mapper/                     generic mapper, exported as "doltlite-workspace/mapper"
  index.ts                      public exports of the subpath
  types.ts                      Mapping, EntityMapping, RowTarget, ChangeSet, errors, ...
  compose.ts                    read direction: rows -> objects (fromRow, attach, identity map, lookups, links)
  diff.ts                       write direction: objects -> rows (toRows, children) -> ChangeSet against the snapshot
  convert.ts                    value converters (money, ISO dates, booleans, JSON, enums) and the field() shorthand
  merge.ts                      combine change sets of several graphs and imports; detect conflicting edits
  order.ts                      parents inserted before children, children deleted before parents, links last
  sql.ts                        OPTIONAL helper: ordered ChangeSet -> parameterized SQLite statements
  README.md                     the mapper's own documentation, written to be extracted later
examples/realistic/             the example application (TypeScript only)
  main.ts                       entry point: node examples/realistic/main.ts [--data <folder>]
  databases.ts                  schemas, seed data, "create if missing"
  sources.ts                    the queries, including the two subset queries
  domain.ts                     the classes and value objects of both graphs (Customer, Order, Money, Product, ...)
  mappings.ts                   the two mappings (callback style and declarative style) and the import mapping
  scenario.ts                   the manipulations (create, update, delete, import)
  save.ts                       change set -> workspace sandbox -> save, preview, merge back
  verify.ts                     integrity checks after the merge
  README.md                     what the example shows and how to run it
test/unit/mapper-*.test.ts      unit tests of the mapper (pure, no database)
test/examples/realistic.test.ts end-to-end run of the example on real files with integrity assertions
```

`package.json` gets the `./mapper` export (and its `typesVersions` entry). A unit test enforces independence: no file in `src/mapper/` imports anything outside `src/mapper/` (no `node:` modules either, so it runs anywhere).

## 4. The databases (synthetic data only)

| Database | Tables | How the app uses it |
|---|---|---|
| `crm.db` | `customers(id TEXT PK, display_name, tier, active, credit_limit_cents DEFAULT 0, internal_notes DEFAULT '')`, `addresses(customer_id, kind, region, ...)`, `interactions(...)` (5,000 rows) | **Subset**, through two queries: **Q1 `activeCustomers`**: `id, display_name, tier` of customers with `active = 1` (filters rows and columns). **Q2 `customerRegions`**: the default address region of those customers (a join). Never read: `credit_limit_cents`, `internal_notes`, inactive customers, `interactions`. |
| `catalog.db` | `categories`, `products(id, sku, name, price_cents, active)`, `product_categories` | Read fully. **Feeds both graphs** (decided shared source). |
| `orders.db` | `orders(id, customer_id, placed_at, status)`, `order_lines(order_id, line_no, product_id, qty, unit_price_cents)` | Read fully. Cross-database references: `customer_id` points into `crm.db`, `product_id` into `catalog.db`. |

Hidden columns have defaults, so inserting a customer without knowing them is valid, which the subset rule requires (hidden columns are never written). Seeds are made of synthetic values such as `cust-0001` and `sku-000123`, never personal data.

## 5. The two independent object graphs, and objects from outside

**Graph A: `CustomerAccount[]`** (sales view, built with **callbacks and classes**: `Customer` and `Order` classes with methods, `Money` value objects, orders kept in a `Map`).
`Customer { id, name, tier, region, orders: Map<number, Order>, upgrade(), ... }`, `Order { id, placedAt: Date, status, lines: OrderLine[], total (computed) }`, `OrderLine { lineNo, qty, unitPrice: Money, product: Product }`.
Sources: Q1 and Q2 (crm, subset) + orders.db + catalog.db (product references).

**Graph B: `Catalog`** (merchandising view, built with the **declarative shorthand** plus converters; categories and products linked many-to-many through `product_categories`).
`Catalog { categories: Category[] }`, `Category { id, name, products: Product[] }`, `Product { id, sku, name, price: Money, active: boolean }`.
Sources: catalog.db.

**Shared database:** catalog.db feeds both. Graph A holds products as **references** (read-only in A: the mapping marks them as references, so A never writes products). Graph B **owns** products and may change them. If two graphs or imports ever change the same row, the merge step (6.4) applies identical edits once and refuses different ones with a clear error. Nothing is silently overwritten.

**Objects that never came from a database:** a small price-list import (an array of objects parsed from a JSON string) is mapped straight to rows of `catalog.products` and merged with graph B's changes, to show the objects-to-database direction for arbitrary input.

## 6. The generic mapper (`doltlite-workspace/mapper`): both directions, any TypeScript construct

### 6.1 Principle

The mapper never inspects your objects directly. Each entity mapping gives it **one function per direction**, so the objects can be anything TypeScript can express: plain objects, class instances with methods and private fields, value objects (`Money`, `Sku`, `Date`), enums, `Map` and `Set`, computed getters, back references and cycles.

- **Rows to objects (read):** `fromRow(row, ctx)` builds one object from one row (a class instance, a value object, anything). Relations are wired by callbacks (`attach(parent, child)`), so a collection can be an array, a `Map`, a `Set` or a custom container.
- **Objects to rows (write):** `toRows(object, ctx)` returns the row, or several rows for several tables, that the object stands for. `children(parent)` returns an object's children from whatever container holds them.

Change detection then works **on rows, not on objects**: the rows produced by `toRows` are compared with the rows that were read. This is what makes arbitrary constructs safe. Getters, methods and computed fields never reach the database unless `toRows` writes them, and private object state does not matter.

A **declarative shorthand** (`fields: { name: "display_name", price: field("price_cents", money) }`) generates `fromRow` and `toRows` for simple cases. Both styles can be mixed in one mapping, entity by entity.

### 6.2 What a mapping can express

| Need | How |
|---|---|
| Build any object | `fromRow(row, ctx) => T`, for example `new Customer(row.id, Money.cents(row.price_cents))`. `ctx` gives the source name, lookups into other sources and the identity map. |
| Write any object | `toRows(obj, ctx) => RowTarget[]`, where each item is `{ target: { db, table }, key, row }`. One object may write **several tables** (a `Customer` writes `customers` and its default `addresses` row). |
| Value conversion | Per-field `read`/`write` converter pairs: cents to `Money`, ISO text to `Date`, `0/1` to `boolean`, JSON text to objects, text to enums; `bigint` and `Uint8Array` kept exact. Custom converters are plain function pairs. A unit test checks the round trip `read(write(x))` equals `x` for every converter shipped. |
| One-to-many | `parent` plus `attach(parent, child)`, and `children(parent)` for the way back. Foreign keys of new children are filled from the parent automatically, or by the callback. |
| Many-to-one reference | `reference: true` plus an **identity map**: the same row becomes the same instance everywhere (each order line points at the one `Product` object). References never produce writes. |
| Many-to-many | A link table mapped as a `link` entity (`product_categories`): read pairs become object references; on write, link rows are derived from the object relations (`category.products`), so adding a product to a category inserts a link row and removing it deletes one. |
| One-to-one, or a field from a second source | `ctx.lookup(source, key)` reads from another source by key (the customer's region comes from Q2). Its write target is declared in `toRows`, or the field is read-only. |
| Computed and derived fields | Ignored on write unless `toRows` writes them (for example an order total). |
| Cycles and back references | Allowed (`order.customer` and `customer.orders`), because writing follows `children`, not the whole object graph. |
| Objects that were never read | `diff` of objects against **no snapshot** yields inserts only. Objects built from a JSON payload, an API or a CSV (any TypeScript construct that has a mapping) become new rows. |
| "These objects are the whole set" | Scope option: `diff(..., { scope: "complete" })` turns rows missing from the objects into deletes. The default scope only deletes what the app removed from a collection it read. |
| Keys of new objects | `keyOf(obj)` reads the key; an optional `newKey(obj, ctx)` callback assigns one (for example the next integer from the snapshot, or `cust-` plus a counter). Without both, a missing key is a typed error. |
| Moves between parents | A child moved to another parent becomes an update of its foreign key, not a delete plus insert. |
| Validation | Optional `validate(obj, ctx)` per entity, run before a change set is produced; errors are typed and name the entity and key. |
| Partial updates | An update carries **only the changed columns**, which keeps columns the app never read unchanged (section 2, subset rule). |

### 6.3 API sketch

```ts
import { compose, defineMapping, diff, merge, order, toSql, field, money, isoDate } from "doltlite-workspace/mapper";

class Customer {                                   // any class, with behavior
  orders = new Map<number, Order>();              // any container
  constructor(readonly id: string, public name: string, public tier: Tier, public region: string) {}
  upgrade(to: Tier) { this.tier = to; }
}

const accounts = defineMapping({
  root: "customer",
  entities: {
    customer: {
      source: "activeCustomers",
      key: ["id"],
      fromRow: (r, ctx) => new Customer(String(r.id), String(r.display_name), toTier(r.tier), ctx.lookup("customerRegions", { customer_id: r.id })?.region ?? "unknown"),
      toRows: (c) => [
        { target: { db: "crm", table: "customers" }, key: { id: c.id }, row: { id: c.id, display_name: c.name, tier: c.tier } },
        { target: { db: "crm", table: "addresses" }, key: { customer_id: c.id, kind: "default" }, row: { customer_id: c.id, kind: "default", region: c.region } }
      ],
      keyOf: (c) => ({ id: c.id })
    },
    order: {
      source: "orders",
      key: ["id"],
      parent: { entity: "customer", foreignKey: { customer_id: "id" } },
      attach: (customer, order) => customer.orders.set(order.id, order),
      children: (customer) => customer.orders.values(),
      target: { db: "orders", table: "orders" },
      fields: { id: "id", placedAt: field("placed_at", isoDate), status: "status" }   // declarative shorthand
    },
    product: { source: "products", key: ["id"], reference: true, fromRow: (r) => new Product(/* ... */) }
  }
});

const { roots, snapshot } = compose(accounts, rowsBySource);           // rows -> objects
roots[0].upgrade("pro");                                               // edit with your own methods
const imported = diff(priceListMapping, undefined, objectsFromJson);   // objects never read -> inserts
const changes = merge([diff(accounts, snapshot, roots), diff(catalog, catalogSnapshot, catalogRoots), imported]);
const statements = toSql(order(changes, [accounts, catalog, priceListMapping]));   // optional
```

The exact names are settled while implementing; the capabilities in 6.2 are the contract.

### 6.4 Other parts of the mapper

- **merge**: combines change sets from several graphs or imports. Identical edits coalesce; different values for the same row and column throw `ChangeSetConflictError`; an update of a row that another change set deletes is a conflict too.
- **order**: inserts parents before children, deletes children before parents, and link rows after both ends exist; per target database.
- **sql** (optional): parameterized statements per step, identifiers quoted, values always bound. An `INSERT` lists only the columns the row has, so hidden columns keep their defaults.
- **ChangeSet** is plain JSON-serializable data (`bigint` and `Uint8Array` encoded as in the library), so it can be logged, reviewed by a person or an agent, or stored before it is applied.
- Errors are typed with a `code`. No I/O, no logging, no dependencies, no import from the rest of the library (enforced by a test).

## 7. Data flow of the example

1. **Startup:** `createDatabase` for each database, with schema and seed; `FILE_EXISTS` means "already there" (create if missing).
2. **Attach** the three databases to one `Workspace` (sandbox branch).
3. **Read** all sources through `queryInstance` (Q1 and Q2 on crm; full reads on catalog and orders).
4. **Compose** graph A (callback style) and graph B (declarative style) with the mapper.
5. **Manipulate** (deterministic, so the expected end state is known):
   - A: add a customer with an order of two lines, upgrade a tier through the class method, add a line to an existing order, delete a cancelled order with its lines, change a region (written to `addresses`).
   - B: add a category and two products, rename a product, change two prices, deactivate a product, remove a product from a category (a link-row delete), add a product to a second category (a link-row insert).
   - Import: apply the price-list payload (new products as inserts; a price for an existing product that graph B did not touch).
   - A conflict guard: the import must not change a product that graph B also changed; the merge step refuses it if it would (shown in a test).
6. **Validate** before saving: cross-database rules (every order line points to an existing product; every order belongs to a customer that exists or is being created; no deleted product is still referenced by an order line).
7. **Convert:** `diff` both graphs and the import, `merge`, `order`, `toSql`.
8. **Save:** apply the statements to the sandbox with `executeInstance`, `saveWork`, `previewMerge`, then `mergeBack`. The sandbox is the safety net: if any step fails, `destroy({ discard: true })` and the sources are untouched.
9. **Verify** (section 8), then `destroy()`.

## 8. Integrity guarantees and how they are proven

Checked by `verify.ts` (also in the test) with a reader that does not use the mapper:

- **Each database got exactly its own changes:** the tables changed per database, between the head before and after, equal the expected set (crm: `customers`, `addresses`; orders: `orders`, `order_lines`; catalog: `categories`, `products`, `product_categories`).
- **Exact end state:** the rows of every changed table equal the expected rows (computed independently from the scenario).
- **Hidden data untouched:** `dolt_hashof_table` of `interactions` unchanged; inactive customers unchanged; `credit_limit_cents` and `internal_notes` of every pre-existing customer unchanged (only changed columns are written).
- **Shared database written consistently:** catalog changes come only from graph B and the import; graph A's references produced no writes.
- **Referential integrity across databases** after the merge (the same rules as in step 6, re-checked on the merged data).
- **All or nothing:** a test variant injects a failing statement, and a second variant makes a peer conflict on the source. In both, no source branch moves (`branchHead` unchanged on all three files).

## 9. Tests

- **Mapper unit tests** (pure, no database), both directions:
  - read: class instances and value objects via `fromRow`; arrays, `Map`, `Set` and custom containers via `attach`; the identity map for references (one instance per key); lookups from a second source; many-to-many links; cycles; converters (`Money`, `Date`, booleans, JSON, enums, `bigint`, `Uint8Array`) with round-trip tests;
  - write: `toRows` to one and to several tables; only changed columns in updates; inserts with foreign keys filled; deletes with cascade; moves between parents; link rows from relations; computed fields ignored; objects never read (no snapshot) giving inserts; `scope: "complete"`; `newKey`; validation errors; no-op edits giving an empty change set;
  - merge (coalesce, conflicts, update against delete), order (parents first, links last), sql (quoting, binding, column lists); JSON-serializable change sets; the independence test (imports).
- **Example end-to-end** (`test/examples/realistic.test.ts`): runs the example in a temp folder on Node 24 and Node 22.12, asserts section 8, and runs it twice on the same folder to show "create if missing" is idempotent.
- Coverage thresholds keep applying (`src/mapper/**` is included).

## 10. Documentation

- `src/mapper/README.md` (written so the folder could become its own package): both directions, the callback and declarative styles, converters, relations, change sets, merge and ordering, with short examples.
- `examples/realistic/README.md`: run command, the three databases and their two subset queries, the two graphs, the import, the integrity proof.
- Root `README.md`: a short "Mapper" section and a row in the Examples table. `docs/DEVIATIONS.md`: the new subpath export (additive).

## 11. Assumptions to confirm (tell me if any is wrong)

| # | Assumption |
|---|---|
| A1 | **Domain:** the sales and catalog domain above (crm, catalog, orders). |
| A2 | **Subpath name:** `doltlite-workspace/mapper`. |
| A3 | **Data folder:** by default each run uses a fresh temp folder (repeatable output); `--data <folder>` uses a persistent folder, where a second run finds the databases "already there". |
| A4 | **Keys of new objects** come from the object (`keyOf`) or from an app-supplied `newKey` callback (text ids such as `cust-1001`, or the next integer). The mapper never invents keys on its own. |
| A5 | **The optional SQL helper is included** in the mapper (`sql.ts`), clearly separate from the SQL-free core. |
| A6 | **TypeScript only** for this example (no `.mjs` twin), Node 24 and Node 22.12 (with `--experimental-strip-types`). |
| A7 | **No conflicts with a peer in the happy path**; the conflict and failure variants exist only in the tests. |

## 12. Work order

1. Mapper types and the read direction (`fromRow`, declarative fields, converters, `attach`, identity map, lookups, links), with tests.
2. The write direction (`toRows`, `children`, `diff` with and without a snapshot, scopes, `newKey`, validation), then merge, order and sql, all with tests; then the independence test and the `./mapper` export (with a smoke check).
3. Example: databases and seeds, sources with the subset queries, domain classes and the mappings.
4. Example: scenario, import, validation, save, verify.
5. End-to-end test (both Node versions), documentation, commit.
