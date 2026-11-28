import { describe, it, expect } from "../support/t.js";
import {
  MapperError, boolean01, bytes, compose, converter, defineMapping, enumOf, exactInteger, field, isoDate, jsonText, nullable
} from "../../src/mapper/index.js";
import type { EntityDef, MappingDef } from "../../src/mapper/index.js";
import { Category, Customer, Money, Order, Product, ProductRef, accountsMapping, catalogMapping, moneyConverter, sampleRows } from "../support/mapper-domain.js";

type Accounts = { customer: Customer[] };
type Catalog = { category: Category[]; product: Product[] };

const codeOf = (fn: () => unknown): string => { try { fn(); return "none"; } catch (e) { return e instanceof MapperError ? e.code : `other:${String(e)}`; } };

describe("compose: callbacks, classes and containers (read direction)", () => {
  it("builds class instances with methods, value objects and a Map container from rows", () => {
    const { roots } = compose<Accounts>(accountsMapping, sampleRows());
    expect(roots.customer).toHaveLength(2);
    const [one, two] = roots.customer as [Customer, Customer];
    expect(one instanceof Customer).toBe(true);
    expect(one.name).toBe("Customer One");
    expect(one.region).toBe("north"); // from a second source, looked up by key
    expect(two.region).toBe("south");
    expect(one.orders instanceof Map).toBe(true);
    const order = one.orders.get(10) as Order;
    expect(order instanceof Order).toBe(true);
    expect(order.placedAt instanceof Date).toBe(true);
    expect(order.lines.map((l) => [l.lineNo, l.qty, l.unitPrice.cents])).toEqual([[1, 2, 1000], [2, 1, 250]]);
    expect(order.total.cents).toBe(2250); // a computed getter
    one.upgrade("pro"); // the class's own behavior works on composed objects
    expect(one.tier).toBe("pro");
  });

  it("keeps the instance of a reference once: every line that points at the same product shares one object (identity map)", () => {
    const { roots } = compose<Accounts>(accountsMapping, sampleRows());
    const [one, two] = roots.customer as [Customer, Customer];
    const a = (one.orders.get(10) as Order).lines[0]?.product as ProductRef;
    const rows = sampleRows();
    rows.orderLines = [...(rows.orderLines ?? []), { order_id: 11, line_no: 2, product_id: 1, qty: 1, unit_price_cents: 1000 }];
    const again = compose<Accounts>(accountsMapping, rows).roots.customer as [Customer, Customer];
    const b = (again[1].orders.get(11) as Order).lines[1]?.product as ProductRef;
    const c = (again[0].orders.get(10) as Order).lines[0]?.product as ProductRef;
    expect(b).toBe(c);
    expect(a instanceof ProductRef).toBe(true);
    expect(two.orders.size).toBe(1);
  });

  it("skips rows whose parent a subset hides (orphans: skip), and never reads them", () => {
    const { roots, snapshot } = compose<Accounts>(accountsMapping, sampleRows());
    const orderIds = roots.customer.flatMap((c) => [...c.orders.keys()]);
    expect(orderIds.sort()).toEqual([10, 11]); // order 12 belongs to a customer the subset hides
    expect([...snapshot.rows.keys()].some((id) => id.includes("order_lines") && id.includes("[\"order_id\",12]"))).toBe(false);
  });

  it("refuses an orphan row when the mapping says error (the default)", () => {
    const strict = defineMapping({
      sources: { customerRegions: { key: ["customer_id"] } },
      entities: {
        ...accountsMapping.entities,
        order: { ...(accountsMapping.entities.order as EntityDef), orphans: "error" }
      }
    });
    expect(codeOf(() => compose(strict, sampleRows()))).toBe("ORPHAN_ROW");
  });

  it("supports arrays, Map, Set and custom containers through attach", () => {
    class Bag { items: string[] = []; put(s: string) { this.items.push(s); } }
    const mapping = defineMapping({
      entities: {
        group: { source: "groups", key: ["id"], fromRow: (r) => ({ id: r.id, asArray: [] as string[], asMap: new Map<string, string>(), asSet: new Set<string>(), bag: new Bag() }), toRows: (g: any) => [{ target: { db: "x", table: "groups" }, key: { id: g.id }, row: { id: g.id } }], tables: [{ db: "x", table: "groups" }] },
        member: {
          source: "members",
          key: ["id"],
          parent: { entity: "group", foreignKey: { group_id: "id" } },
          fromRow: (r) => String(r.name),
          attach: (g: any, m: string) => { g.asArray.push(m); g.asMap.set(m, m.toUpperCase()); g.asSet.add(m); g.bag.put(m); },
          children: (g: any) => g.asArray,
          toRows: (m) => [{ target: { db: "x", table: "members" }, key: { id: m }, row: { id: m } }]
        }
      }
    });
    const { roots } = compose<{ group: any[] }>(mapping, { groups: [{ id: 1 }], members: [{ id: 1, group_id: 1, name: "a" }, { id: 2, group_id: 1, name: "b" }] });
    const g = roots.group[0];
    expect(g.asArray).toEqual(["a", "b"]);
    expect([...g.asMap.entries()]).toEqual([["a", "A"], ["b", "B"]]);
    expect([...g.asSet]).toEqual(["a", "b"]);
    expect(g.bag.items).toEqual(["a", "b"]);
  });

  it("allows cycles and back references: an order knows its customer and the customer its orders", () => {
    const { roots } = compose<Accounts>(accountsMapping, sampleRows());
    const one = roots.customer[0] as Customer;
    const order = one.orders.get(10) as Order;
    expect(order.customer).toBe(one);
  });

  it("returns an empty list of roots and no rows for empty sources", () => {
    const rows = sampleRows();
    for (const k of Object.keys(rows)) rows[k] = [];
    const { roots, snapshot } = compose<Accounts>(accountsMapping, rows);
    expect(roots.customer).toEqual([]);
    expect(snapshot.rows.size).toBe(0);
  });
});

describe("compose: declarative fields, converters and many-to-many links", () => {
  it("reads declarative fields through converters (Money, boolean) and builds objects with create", () => {
    const { roots } = compose<Catalog>(catalogMapping, sampleRows());
    const [anvil, , lamp] = roots.product as [Product, Product, Product];
    expect(anvil.price instanceof Money).toBe(true);
    expect(anvil.price.cents).toBe(1000);
    expect(anvil.active).toBe(true);
    expect(lamp.active).toBe(false);
    expect(roots.category.map((c) => c.name)).toEqual(["Tools", "Lighting"]);
  });

  it("wires a many-to-many link table into Set containers on both sides' objects", () => {
    const { roots } = compose<Catalog>(catalogMapping, sampleRows());
    const [tools, lighting] = roots.category as [Category, Category];
    expect([...tools.products].map((p) => p.name)).toEqual(["Anvil", "Rope"]);
    expect([...lighting.products].map((p) => p.name)).toEqual(["Lamp"]);
    expect([...tools.products][0]).toBe((roots.product as Product[])[0]); // the same instance as in the product list
  });

  it("a declarative entity without create yields the converted properties as a plain object", () => {
    const m = defineMapping({ entities: { tag: { source: "tags", key: ["id"], fields: { id: "id", label: field("label", jsonText) }, target: { db: "d", table: "tags" } } } });
    const { roots } = compose<{ tag: { id: number; label: unknown }[] }>(m, { tags: [{ id: 1, label: '{"a":1}' }] });
    expect(roots.tag).toEqual([{ id: 1, label: { a: 1 } }]);
  });

  it("reports a declared column that the source does not have", () => {
    const m = defineMapping({ entities: { tag: { source: "tags", key: ["id"], fields: { id: "id", label: "label" }, target: { db: "d", table: "tags" } } } });
    expect(codeOf(() => compose(m, { tags: [{ id: 1 }] }))).toBe("INVALID_VALUE");
  });
});

describe("compose: errors", () => {
  it("a missing source is MISSING_SOURCE; a lookup of an undeclared source too", () => {
    expect(codeOf(() => compose(accountsMapping, {}))).toBe("MISSING_SOURCE");
    const m = defineMapping({ entities: { a: { source: "as", key: ["id"], fromRow: (_r, ctx) => ctx.lookup("nope", { id: 1 }), toRows: () => [] } } });
    expect(codeOf(() => compose(m, { as: [{ id: 1 }] }))).toBe("MISSING_SOURCE");
  });

  it("a row without a key, or two rows with the same key, are refused", () => {
    const m = defineMapping({ entities: { a: { source: "as", key: ["id"], fromRow: (r) => r, toRows: () => [] } } });
    expect(codeOf(() => compose(m, { as: [{ id: null }] }))).toBe("MISSING_KEY");
    expect(codeOf(() => compose(m, { as: [{ id: 1 }, { id: 1 }] }))).toBe("DUPLICATE_ROW");
  });

  it("a link row that points at an object that was not read is an orphan (or skipped)", () => {
    const rows = sampleRows();
    rows.productCategories = [...(rows.productCategories ?? []), { product_id: 99, category_id: 1 }];
    expect(codeOf(() => compose(catalogMapping, rows))).toBe("ORPHAN_ROW");
    const lenient = defineMapping({ entities: { ...catalogMapping.entities, productCategories: { ...(catalogMapping.entities.productCategories as EntityDef), orphans: "skip" } } });
    expect((compose<Catalog>(lenient, rows).roots.category[0] as Category).products.size).toBe(2);
  });
});

describe("defineMapping: validation", () => {
  const base = (e: Record<string, EntityDef>): MappingDef => ({ entities: e });
  const ok: EntityDef = { source: "s", key: ["id"], fromRow: (r) => r, toRows: () => [] };

  it("refuses incomplete or inconsistent definitions with INVALID_MAPPING", () => {
    expect(codeOf(() => defineMapping({ entities: {} }))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(undefined as never))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: { ...ok, source: "" } })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: { ...ok, key: [] } })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: { source: "s", key: ["id"], toRows: () => [] } })))).toBe("INVALID_MAPPING"); // cannot be read
    expect(codeOf(() => defineMapping(base({ a: { source: "s", key: ["id"], fromRow: (r) => r } })))).toBe("INVALID_MAPPING"); // cannot be written
    expect(codeOf(() => defineMapping(base({ a: { ...ok, reference: true, parent: { entity: "x", foreignKey: { a: "id" } } } })))).toBe("INVALID_MAPPING");
  });

  it("a reference needs no way to be written", () => {
    expect(defineMapping(base({ a: { source: "s", key: ["id"], fromRow: (r) => r, reference: true } })).rootNames).toEqual([]);
  });

  it("parents, link ends and references must be declared before use, and foreign keys must cover the parent's key", () => {
    const child = (parent: string, fk: Record<string, string>): EntityDef => ({ ...ok, parent: { entity: parent, foreignKey: fk }, attach: () => undefined, children: () => [] });
    expect(codeOf(() => defineMapping(base({ c: child("p", { pid: "id" }), p: ok })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ p: ok, c: child("p", { pid: "wrong" }) })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ p: ok, c: child("p", {}) })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ p: ok, c: { ...child("p", { pid: "id" }), attach: undefined as never } })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ p: ok, c: { ...child("p", { pid: "id" }), children: undefined as never } })))).toBe("INVALID_MAPPING");
    const m = defineMapping(base({ p: ok, c: child("p", { pid: "id" }) }));
    expect(m.rootNames).toEqual(["p"]);
    expect(m.childrenOf.p).toEqual(["c"]);
  });

  it("validates link entities", () => {
    const link = (over: Partial<EntityDef> = {}): EntityDef => ({
      source: "l", key: ["a_id", "b_id"], target: { db: "d", table: "l" },
      link: { left: { entity: "a", foreignKey: { a_id: "id" } }, right: { entity: "b", foreignKey: { b_id: "id" } }, attach: () => undefined, pairs: () => [] },
      ...over
    });
    expect(codeOf(() => defineMapping(base({ a: ok, l: link() })))).toBe("INVALID_MAPPING"); // b missing
    expect(codeOf(() => defineMapping(base({ a: ok, b: ok, l: link({ target: undefined as never }) })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: ok, b: { ...ok, reference: true }, l: link() })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: ok, b: ok, l: { ...link(), reference: true } })))).toBe("INVALID_MAPPING");
    expect(codeOf(() => defineMapping(base({ a: ok, b: ok, l: link({ link: { left: { entity: "a", foreignKey: { a_id: "id" } }, right: { entity: "b", foreignKey: { b_id: "id" } } } as never }) })))).toBe("INVALID_MAPPING");
    expect(defineMapping(base({ a: ok, b: ok, l: link() })).linkNames).toEqual(["l"]);
  });

  it("validates lookup-only sources", () => {
    expect(codeOf(() => defineMapping({ entities: { a: ok }, sources: { x: { key: [] } } }))).toBe("INVALID_MAPPING");
  });
});

describe("converters: round trip read(write(x)) equals x", () => {
  it("boolean01, isoDate, jsonText, enumOf, exactInteger, bytes, nullable and custom converters", () => {
    for (const b of [true, false]) expect(boolean01.read(boolean01.write(b))).toBe(b);
    expect(boolean01.read(1n)).toBe(true);
    expect(boolean01.read(0n)).toBe(false);
    const d = new Date("2025-03-01T10:00:00.000Z");
    expect(isoDate.read(isoDate.write(d)).getTime()).toBe(d.getTime());
    expect(isoDate.write(d)).toBe("2025-03-01T10:00:00.000Z");
    const doc = { a: [1, 2, { b: "x" }], c: null };
    expect(jsonText.read(jsonText.write(doc))).toEqual(doc);
    const colors = enumOf(["red", "green"] as const);
    expect(colors.read(colors.write("green"))).toBe("green");
    for (const n of [0n, 5n, -7n, 9007199254740993n, -9007199254740993n]) expect(exactInteger.read(exactInteger.write(n))).toBe(n);
    expect(typeof exactInteger.write(5n)).toBe("number");
    expect(typeof exactInteger.write(9007199254740993n)).toBe("bigint");
    expect(exactInteger.read(7)).toBe(7n);
    const blob = new Uint8Array([0, 1, 254, 255]);
    const back = bytes.read(bytes.write(blob));
    expect(Array.from(back)).toEqual([0, 1, 254, 255]);
    expect(back).not.toBe(blob); // a private copy
    const maybe = nullable(isoDate);
    expect(maybe.read(null)).toBe(null);
    expect(maybe.write(null)).toBe(null);
    expect(maybe.read(maybe.write(d))?.getTime()).toBe(d.getTime());
    expect(moneyConverter.read(moneyConverter.write(Money.cents(1999))).cents).toBe(1999);
    const upper = converter<string, string>((v) => String(v).toLowerCase(), (s) => s.toUpperCase());
    expect(upper.write(upper.read("ABC"))).toBe("ABC");
    expect(field("c")).toEqual({ column: "c" });
    expect(field("c", upper).converter).toBe(upper);
  });

  it("rejects values a converter cannot represent with INVALID_VALUE", () => {
    expect(codeOf(() => boolean01.read(2))).toBe("INVALID_VALUE");
    expect(codeOf(() => isoDate.read("not a date"))).toBe("INVALID_VALUE");
    expect(codeOf(() => jsonText.read("{broken"))).toBe("INVALID_VALUE");
    expect(codeOf(() => enumOf(["a"] as const).read("b"))).toBe("INVALID_VALUE");
    expect(codeOf(() => exactInteger.read(1.5))).toBe("INVALID_VALUE");
    expect(codeOf(() => exactInteger.read("5"))).toBe("INVALID_VALUE");
    expect(codeOf(() => bytes.read("text"))).toBe("INVALID_VALUE");
  });
});
