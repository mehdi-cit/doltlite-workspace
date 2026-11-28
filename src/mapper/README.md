# Mapper: rows to arbitrary TypeScript objects, and back

A small, generic, two-way mapper. It knows nothing about DoltLite, workspaces or branches. Rows go in and objects come out (`compose`); edited objects go in and a neutral **change set** comes out (`diff`). The change set can be merged with others (`merge`), put in a safe order (`order`) and, optionally, turned into parameterized SQL (`toSql`). Everything lives in this folder and imports nothing outside it (a unit test enforces that), so the folder can become its own package.

Exported from the library as `doltlite-workspace/mapper`.

```ts
import { defineMapping, compose, diff, merge, order, toSql } from "doltlite-workspace/mapper";
```

## The idea in five lines

1. You describe how a **row** becomes an **object** and how an object becomes **rows** (`defineMapping`).
2. `compose(mapping, rows)` builds your objects (classes, `Map`, `Set`, value objects, cycles...) and takes a **snapshot** of the rows those objects stand for. Besides `roots` and `snapshot`, its result has `lookup(entity, key)` and `objectsOf(entity)` to reach any object it built, references nobody points at included.
3. Your code edits the objects freely.
4. `diff(mapping, snapshot, roots)` asks the mapping for the rows the objects stand for **now** and compares them with the snapshot. The result is a `ChangeSet`: inserts, updates (only the changed columns) and deletes.
5. You apply the change set however you like. With a DoltLite workspace: `toSql(order(...))`, then `executeInstance` for each statement, `saveWork`, `previewMerge`, `mergeBack`.

Change detection compares **rows**, never object internals. Getters, methods, computed fields and private state cannot leak into a database unless your mapping writes them, and a column the mapping never writes is never touched (that is how a read-only subset stays read-only).

## Two styles, freely mixed

**Callbacks** (full control, any construct):

```ts
customer: {
  source: "activeCustomers",                      // the name of a set of rows you pass to compose
  key: ["id"],
  fromRow: (row, ctx) => new Customer(String(row.id), String(row.display_name), row.tier as Tier,
                                      String(ctx.lookup("customerRegions", { customer_id: row.id })?.region)),
  toRows: (c) => [
    { target: { db: "crm", table: "customers" }, key: { id: c.id }, row: { id: c.id, display_name: c.name, tier: c.tier } },
    { target: { db: "crm", table: "addresses" }, key: { customer_id: c.id, kind: "default" }, row: { customer_id: c.id, kind: "default", region: c.region } }
  ],
  tables: [customers, addresses],                 // write order inside the entity
  keyOf: (c) => ({ id: c.id }),
  newKey: (c, ctx) => ({ id: nextId(ctx) }),      // for objects that have no key yet
  assignKey: (c, key) => { c.id = String(key.id); },
  validate: (c) => { if (c.name === "") throw new Error("a customer needs a name"); }
}
```

**Declarative** (for plain tables), with converters:

```ts
product: {
  source: "products", key: ["id"],
  fields: { id: "id", sku: "sku", price: field("price_cents", moneyConverter), active: field("active", boolean01) },
  create: (p) => new Product(p.id as number, p.sku as string, p.price as Money, p.active as boolean),
  target: { db: "catalog", table: "products" }
}
```

Converters: `converter(read, write)`, `field(column, converter?)`, `nullable`, `boolean01`, `isoDate`, `jsonText`, `enumOf([...])`, `exactInteger` (bigint-safe), `bytes`. Every converter satisfies `read(write(x)) == x`.

## Relations

- **Parent and child** (`parent: { entity, foreignKey }`, plus `attach(parent, child)` and `children(parent)`): the container is yours (array, `Map`, `Set`, anything). New children get their foreign key from the parent; removing a child from its parent deletes its rows.
- **Many-to-many** (`link: { left, right, attach, pairs }`): a link table whose rows come from relations between two entities. Add or remove from a `Set` and the link row appears or disappears.
- **References** (`reference: true`): rows you only read. The same row is one shared instance (identity map, `ctx.ref`), and the mapping never writes it.
- **Lookups** (`ctx.lookup(source, key)`): read a second source by key while building an object.
- **Orphans** (`orphans: "error" | "skip"`): a child whose parent was not read, for example hidden by a subset. `skip` leaves it out of the graph and out of the snapshot, so it can never be deleted.

## Objects that never came from a database (imports)

`diff(mapping, undefined, roots, { existing })`: every object without a known row is an insert. Pass the rows that already exist as `existing` and an object whose row is known becomes an update of the differing columns (inside `toRows`, `ctx.find(db, table, match)` can resolve a natural key such as a sku to its row). `scope: "complete"` also deletes existing rows the objects do not mention.

`known` (a second option) lists rows that exist but were not read, for example ids hidden by a subset. They are visible to `find`, `nextInt` and `existingKeys`, so a new id never collides with them, but they are never updated or deleted.

## Change sets

Plain JSON-friendly data:

```ts
{ version: 1, tables: [{ db, table, keyColumns, inserts: Row[], updates: [{ key, set }], deletes: Key[] }] }
```

- `merge([a, b, c])` combines change sets. Identical edits coalesce. Contradictions throw `ChangeSetConflictError` (with `db`, `table`, `key`): two values for one column, an insert of a row another set inserts differently, an update or insert of a row another set deletes. Nothing is resolved silently.
- `order(changeSet, [mappings], extraDependencies?)` gives steps: inserts parents first, then updates, then deletes children first. Dependencies come from the mappings (a child after its parent, a link after both ends, tables within an entity in the order given); add your own (for example across databases) as the third argument. A cycle is `DEPENDENCY_CYCLE`.
- `toSql(steps)` (the one part that knows SQL, and optional): quoted identifiers, every value a bound parameter, an INSERT with only the columns the row has, an UPDATE with only the changed columns.
- `serializeChangeSet` / `deserializeChangeSet`: survive `JSON.stringify` (bigint, bytes and dates are tagged).
- `rowsInserted(changeSet)`: the rows a change set creates, to give to another `diff` as `existing` or `known` so ids are not handed out twice.

## Errors

`MapperError` with a `code`: `INVALID_MAPPING`, `MISSING_SOURCE`, `MISSING_KEY`, `ORPHAN_ROW`, `DUPLICATE_ROW`, `DANGLING_REFERENCE`, `VALIDATION_FAILED`, `INVALID_VALUE`, `CHANGESET_CONFLICT` (`ChangeSetConflictError`), `DEPENDENCY_CYCLE`. Errors thrown by your own callbacks pass through unchanged.

## Rules to know

- A mapping declares entities in dependency order (a parent before its children, both ends of a link before the link).
- New keys come from the object (`keyOf`) or from your `newKey` callback. The mapper never invents keys on its own.
- Objects reachable from two parents, or two objects with the same key, must produce identical rows, otherwise `DUPLICATE_ROW`.
- Hidden ids: if some rows are invisible to a graph, tell `diff` about their keys with `known` before it hands out new ids.
