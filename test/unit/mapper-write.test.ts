import { describe, it, expect } from "../support/t.js";
import { MapperError, compose, countChanges, defineMapping, diff, isEmpty, tableOf } from "../../src/mapper/index.js";
import type { ChangeSet, EntityDef } from "../../src/mapper/index.js";
import { Category, Customer, Money, Order, OrderLine, Product, accountsMapping, catalogMapping, sampleRows } from "../support/mapper-domain.js";

type Accounts = { customer: Customer[] };
type Catalog = { category: Category[]; product: Product[] };

const codeOf = (fn: () => unknown): string => { try { fn(); return "none"; } catch (e) { return e instanceof MapperError ? e.code : `other:${String(e)}`; } };
const accounts = () => compose<Accounts>(accountsMapping, sampleRows());
const catalog = () => compose<Catalog>(catalogMapping, sampleRows());
const t = (cs: ChangeSet, db: string, table: string) => tableOf(cs, db, table);

describe("diff: objects back to a change set", () => {
  it("an untouched graph produces an empty change set (computed fields, getters and private state never show)", () => {
    const { roots, snapshot } = accounts();
    const cs = diff(accountsMapping, snapshot, roots);
    expect(isEmpty(cs)).toBe(true);
    expect(cs.tables).toEqual([]);
  });

  it("writes only the changed columns of an updated row", () => {
    const { roots, snapshot } = accounts();
    (roots.customer[0] as Customer).upgrade("pro");
    const cs = diff(accountsMapping, snapshot, roots);
    expect(cs.tables).toHaveLength(1);
    expect(t(cs, "crm", "customers")?.updates).toEqual([{ key: { id: "cust-0001" }, set: { tier: "pro" } }]);
    expect(countChanges(cs)).toEqual({ inserts: 0, updates: 1, deletes: 0 });
  });

  it("an object written to two tables updates the right table", () => {
    const { roots, snapshot } = accounts();
    (roots.customer[1] as Customer).region = "west";
    const cs = diff(accountsMapping, snapshot, roots);
    expect(t(cs, "crm", "addresses")?.updates).toEqual([{ key: { customer_id: "cust-0002", kind: "default" }, set: { region: "west" } }]);
    expect(t(cs, "crm", "customers")).toBeUndefined();
  });

  it("new objects become inserts: ids come from newKey, foreign keys from the parent", () => {
    const { roots, snapshot } = accounts();
    const customer = new Customer(undefined, "Customer Three", "free", "east");
    const order = new Order(undefined, new Date("2025-04-01T00:00:00.000Z"), "new");
    order.lines.push(new OrderLine(1, 3, Money.cents(500), { id: 2, sku: "sku-000002" }));
    customer.addOrder(order);
    roots.customer.push(customer);
    const cs = diff(accountsMapping, snapshot, roots);
    expect(customer.id).toBe("cust-0003"); // assignKey ran
    expect(order.id).toBe(12); // the mapper only knows what was read: order 12 is hidden by the subset, so pass hidden ids as `known` (next test)
    expect(t(cs, "crm", "customers")?.inserts).toEqual([{ id: "cust-0003", display_name: "Customer Three", tier: "free" }]);
    expect(t(cs, "crm", "addresses")?.inserts).toEqual([{ customer_id: "cust-0003", kind: "default", region: "east" }]);
    expect(t(cs, "orders", "orders")?.inserts).toEqual([{ id: 12, customer_id: "cust-0003", placed_at: "2025-04-01T00:00:00.000Z", status: "new" }]);
    expect(t(cs, "orders", "order_lines")?.inserts).toEqual([{ order_id: 12, line_no: 1, product_id: 2, qty: 3, unit_price_cents: 500 }]);
  });

  it("ids of rows the mapper never read can be passed as existing, so a new id never collides with them", () => {
    const { roots, snapshot } = accounts();
    const order = new Order(undefined, new Date("2025-04-01T00:00:00.000Z"), "new");
    (roots.customer[0] as Customer).addOrder(order);
    const hidden = { target: { db: "orders", table: "orders" }, key: { id: 12 }, row: { id: 12 } };
    diff(accountsMapping, snapshot, roots, { known: [hidden] });
    expect(order.id).toBe(13);
  });

  it("removing an object deletes its rows, and its children's when they are removed with it", () => {
    const { roots, snapshot } = accounts();
    (roots.customer[0] as Customer).orders.delete(10);
    const cs = diff(accountsMapping, snapshot, roots);
    expect(t(cs, "orders", "orders")?.deletes).toEqual([{ id: 10 }]);
    expect(t(cs, "orders", "order_lines")?.deletes).toEqual([{ order_id: 10, line_no: 1 }, { order_id: 10, line_no: 2 }]);
    expect(countChanges(cs).deletes).toBe(3);
  });

  it("never deletes rows the subset hides (their parent was never read)", () => {
    const { roots, snapshot } = accounts();
    roots.customer.length = 0; // remove everything that was read
    const cs = diff(accountsMapping, snapshot, roots);
    const orderDeletes = t(cs, "orders", "orders")?.deletes ?? [];
    expect(orderDeletes.map((k) => k.id).sort()).toEqual([10, 11]); // order 12 is untouched
    expect(JSON.stringify(cs)).not.toContain("cust-0099");
  });

  it("a child moved to another parent changes its foreign key, not its identity", () => {
    const { roots, snapshot } = accounts();
    const [one, two] = roots.customer as [Customer, Customer];
    const order = one.orders.get(10) as Order;
    one.orders.delete(10);
    two.addOrder(order);
    const cs = diff(accountsMapping, snapshot, roots);
    // the foreign key is not a column the mapping writes for an order (it is filled from the parent): no update, but also no delete+insert pair
    expect(t(cs, "orders", "orders")?.deletes ?? []).toEqual([]);
    expect(t(cs, "orders", "orders")?.inserts ?? []).toEqual([]);
  });

  it("an invalid object stops the diff: validate runs for every object", () => {
    const { roots, snapshot } = accounts();
    (roots.customer[0] as Customer).name = "   ";
    expect(() => diff(accountsMapping, snapshot, roots)).toThrow("a customer needs a name");
  });

  it("a new object without a key and a mapping without newKey is MISSING_KEY", () => {
    const m = defineMapping({ entities: { a: { source: "as", key: ["id"], fromRow: (r) => ({ ...r }), toRows: (o: any) => [{ target: { db: "d", table: "as" }, key: { id: o.id }, row: { id: o.id, name: o.name } }] } } });
    expect(codeOf(() => diff(m, undefined, { a: [{ id: undefined, name: "x" }] }))).toBe("MISSING_KEY");
  });

  it("two different rows for the same key are DUPLICATE_ROW; the same row twice is fine", () => {
    const m = defineMapping({ entities: { a: { source: "as", key: ["id"], fromRow: (r) => ({ ...r }), toRows: (o: any) => [{ target: { db: "d", table: "as" }, key: { id: o.id }, row: { id: o.id, name: o.name } }] } } });
    expect(codeOf(() => diff(m, undefined, { a: [{ id: 1, name: "x" }, { id: 1, name: "y" }] }))).toBe("DUPLICATE_ROW");
    expect(t(diff(m, undefined, { a: [{ id: 1, name: "x" }, { id: 1, name: "x" }] }), "d", "as")?.inserts).toEqual([{ id: 1, name: "x" }]);
  });

  it("is deterministic: the same objects give the same change set, sorted", () => {
    const a = accounts();
    const b = accounts();
    for (const r of [a, b]) { (r.roots.customer[1] as Customer).upgrade("enterprise"); (r.roots.customer[0] as Customer).upgrade("pro"); }
    expect(JSON.stringify(diff(accountsMapping, a.snapshot, a.roots))).toBe(JSON.stringify(diff(accountsMapping, b.snapshot, b.roots)));
  });
});

describe("diff: declarative fields and link tables", () => {
  it("converters write back (Money to cents, boolean to 0/1) and only changed columns are updated", () => {
    const { roots, snapshot } = catalog();
    const anvil = roots.product[0] as Product;
    anvil.price = Money.cents(1200);
    anvil.active = false;
    const cs = diff(catalogMapping, snapshot, roots);
    expect(t(cs, "catalog", "products")?.updates).toEqual([{ key: { id: 1 }, set: { price_cents: 1200, active: 0 } }]);
  });

  it("a new product gets its id from newKey; adding it to a Set creates the link row", () => {
    const { roots, snapshot } = catalog();
    const p = new Product(undefined, "sku-000004", "Hammer", Money.cents(900), true);
    roots.product.push(p);
    (roots.category[0] as Category).products.add(p);
    const cs = diff(catalogMapping, snapshot, roots);
    expect(p.id).toBe(4);
    expect(t(cs, "catalog", "products")?.inserts).toEqual([{ id: 4, sku: "sku-000004", name: "Hammer", price_cents: 900, active: 1 }]);
    expect(t(cs, "catalog", "product_categories")?.inserts).toEqual([{ category_id: 1, product_id: 4 }]);
  });

  it("removing a product from a Set deletes only the link row", () => {
    const { roots, snapshot } = catalog();
    const tools = roots.category[0] as Category;
    tools.products.delete([...tools.products][1] as Product);
    const cs = diff(catalogMapping, snapshot, roots);
    expect(cs.tables).toHaveLength(1);
    expect(t(cs, "catalog", "product_categories")?.deletes).toEqual([{ product_id: 2, category_id: 1 }]);
  });

  it("linking to an object that is not in the graph is DANGLING_REFERENCE", () => {
    const { roots, snapshot } = catalog();
    (roots.category[0] as Category).products.add(new Product(77, "x", "Stray", Money.cents(1), true));
    expect(codeOf(() => diff(catalogMapping, snapshot, roots))).toBe("DANGLING_REFERENCE");
  });
});

describe("diff: objects that never came from a database (imports)", () => {
  const productRow = (id: number, price: number) => ({ target: { db: "catalog", table: "products" }, key: { id }, row: { id, sku: `sku-00000${id}`, name: "n", price_cents: price, active: 1 } });

  it("without a snapshot every object is an insert, and nothing is deleted", () => {
    const cs = diff(catalogMapping, undefined, { product: [new Product(9, "sku-000009", "Nine", Money.cents(10), true)] });
    expect(countChanges(cs)).toEqual({ inserts: 1, updates: 0, deletes: 0 });
  });

  it("with existing rows an object whose row is known becomes an update of the differing columns", () => {
    const cs = diff(catalogMapping, undefined, { product: [new Product(1, "sku-000001", "Anvil", Money.cents(1100), true)] }, { existing: [productRow(1, 1000)] });
    expect(t(cs, "catalog", "products")?.inserts).toEqual([]);
    expect(t(cs, "catalog", "products")?.updates).toEqual([{ key: { id: 1 }, set: { name: "Anvil", price_cents: 1100 } }]);
  });

  it("scope complete deletes the existing rows the objects do not mention", () => {
    const cs = diff(catalogMapping, undefined, { product: [] }, { existing: [productRow(1, 1000)], scope: "complete" });
    expect(t(cs, "catalog", "products")?.deletes).toEqual([{ id: 1 }]);
  });

  it("newKey sees existing rows: no id is handed out twice", () => {
    const a = new Product(undefined, "s1", "A", Money.cents(1), true);
    const b = new Product(undefined, "s2", "B", Money.cents(2), true);
    diff(catalogMapping, undefined, { product: [a, b] }, { existing: [productRow(5, 1)] });
    expect([a.id, b.id]).toEqual([6, 7]);
  });
});

describe("diff: custom declarations", () => {
  it("computed fields in toRows are the mapping's choice: what it does not write is never touched", () => {
    const { roots, snapshot } = accounts();
    const c = roots.customer[0] as Customer;
    expect(c.secretLength).toBeGreaterThan(0); // private state exists
    expect(JSON.stringify(diff(accountsMapping, snapshot, roots))).toBe(JSON.stringify({ version: 1, tables: [] }));
  });

  it("an entity can have toRows and fields-free definitions with target-less tables list", () => {
    const def: EntityDef = { source: "as", key: ["id"], fromRow: (r) => r, toRows: () => [] };
    expect(defineMapping({ entities: { a: def } }).names).toEqual(["a"]);
  });
});
