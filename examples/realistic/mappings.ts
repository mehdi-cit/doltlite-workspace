// How rows and the application's objects map to each other. Graph A uses callbacks (full control, classes, a Map container),
// graph B the declarative shorthand with converters (plus a many-to-many link table with Set containers), and the import maps
// plain objects that never came from a database. The mapper itself knows nothing of this domain.
import { boolean01, converter, defineMapping, field } from "doltlite-workspace/mapper";
import type { Mapping, Row } from "doltlite-workspace/mapper";
import { Category, Customer, Money, Order, OrderLine, Product, type PriceListItem, type Tier } from "./domain.ts";

export const T = {
  customers: { db: "crm", table: "customers" },
  addresses: { db: "crm", table: "addresses" },
  orders: { db: "orders", table: "orders" },
  orderLines: { db: "orders", table: "order_lines" },
  products: { db: "catalog", table: "products" },
  categories: { db: "catalog", table: "categories" },
  productCategories: { db: "catalog", table: "product_categories" }
} as const;

const money = converter<Money, number>((v) => Money.cents(Number(v)), (m) => m.cents);
export const productFromRow = (r: Row): Product => new Product(Number(r.id), String(r.sku), String(r.name), Money.cents(Number(r.price_cents)), Number(r.active) === 1);

/** Graph A: the sales view. Callback style. Products are read-only REFERENCES here: graph A never writes them. */
export const accountsMapping: Mapping = defineMapping({
  sources: { customerRegions: { key: ["customer_id"] } },
  entities: {
    product: { source: "products", key: ["id"], reference: true, fromRow: productFromRow },
    customer: {
      source: "activeCustomers",
      key: ["id"],
      fromRow: (r, ctx) => new Customer(String(r.id), String(r.display_name), r.tier as Tier, String(ctx.lookup("customerRegions", { customer_id: r.id })?.region ?? "unknown")),
      // only the columns this view knows. credit_limit_cents and internal_notes are not listed, so they are never written.
      // `active` is listed because closing a customer is a legitimate change made through this view.
      toRows: (c: Customer) => [
        { target: T.customers, key: { id: c.id }, row: { id: c.id, display_name: c.name, tier: c.tier, active: c.active ? 1 : 0 } },
        { target: T.addresses, key: { customer_id: c.id, kind: "default" }, row: { customer_id: c.id, kind: "default", region: c.region } }
      ],
      tables: [T.customers, T.addresses],
      keyOf: (c: Customer) => ({ id: c.id }),
      // the next free id, counting the ids of customers this view cannot see
      newKey: (_c, ctx) => {
        const used = ctx.existingKeys("crm", "customers").map((k) => Number(String(k.id).replace("cust-", ""))).filter((n) => Number.isFinite(n));
        return { id: `cust-${String(Math.max(0, ...used) + 1).padStart(4, "0")}` };
      },
      assignKey: (c: Customer, key) => { c.id = String(key.id); },
      validate: (c: Customer) => { if (c.name.trim() === "") throw new Error("a customer needs a name"); }
    },
    order: {
      source: "orders",
      key: ["id"],
      orphans: "skip", // orders of customers this view hides (inactive ones) are not part of the graph, and are never touched
      parent: { entity: "customer", foreignKey: { customer_id: "id" } },
      fromRow: (r) => new Order(Number(r.id), new Date(String(r.placed_at)), String(r.status)),
      attach: (customer: Customer, order: Order) => customer.addOrder(order),
      children: (customer: Customer) => customer.orders.values(),
      toRows: (o: Order) => [{ target: T.orders, key: { id: o.id }, row: { id: o.id, placed_at: o.placedAt.toISOString(), status: o.status } }],
      tables: [T.orders],
      keyOf: (o: Order) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("orders", "orders", "id") }),
      assignKey: (o: Order, key) => { o.id = Number(key.id); }
    },
    line: {
      source: "orderLines",
      key: ["order_id", "line_no"],
      orphans: "skip",
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r, ctx) => new OrderLine(Number(r.line_no), Number(r.qty), Money.cents(Number(r.unit_price_cents)), ctx.ref<Product>("product", { id: r.product_id }) as Product),
      attach: (order: Order, line: OrderLine) => { order.lines.push(line); },
      children: (order: Order) => order.lines,
      toRows: (l: OrderLine) => [{ target: T.orderLines, key: { order_id: undefined, line_no: l.lineNo }, row: { line_no: l.lineNo, product_id: l.product.id, qty: l.qty, unit_price_cents: l.unitPrice.cents } }],
      tables: [T.orderLines],
      keyOf: (l: OrderLine) => ({ order_id: 0, line_no: l.lineNo })
    }
  }
});

/** Graph B: the merchandising view. Declarative style with converters, and a many-to-many link table. It OWNS the products. */
export const catalogMapping: Mapping = defineMapping({
  entities: {
    product: {
      source: "products",
      key: ["id"],
      fields: { id: "id", sku: "sku", name: "name", price: field("price_cents", money), active: field("active", boolean01) },
      create: (p) => new Product(p.id as number, p.sku as string, p.name as string, p.price as Money, p.active as boolean),
      target: T.products,
      newKey: (_p, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
      assignKey: (p: Product, key) => { p.id = Number(key.id); }
    },
    category: {
      source: "categories",
      key: ["id"],
      fields: { id: "id", name: "name" },
      create: (p) => new Category(p.id as number, p.name as string),
      target: T.categories,
      newKey: (_c, ctx) => ({ id: ctx.nextInt("catalog", "categories", "id") }),
      assignKey: (c: Category, key) => { c.id = Number(key.id); }
    },
    productCategories: {
      source: "productCategories",
      key: ["product_id", "category_id"],
      target: T.productCategories,
      link: {
        left: { entity: "category", foreignKey: { category_id: "id" } },
        right: { entity: "product", foreignKey: { product_id: "id" } },
        attach: (category: Category, product: Product) => { category.products.add(product); },
        pairs: (category: Category) => category.products
      }
    }
  }
});

/**
 * The import: price-list items parsed from JSON, plain objects that never came from a database. An item whose sku is already in
 * the catalog becomes an update of its price only (the name and the rest are left alone); a new sku becomes a new product.
 */
export const importMapping: Mapping = defineMapping({
  entities: {
    priceItem: {
      source: "products",
      key: ["id"],
      fromRow: (r): PriceListItem => ({ sku: String(r.sku), name: String(r.name), price: Number(r.price_cents) / 100 }),
      toRows: (item: PriceListItem, ctx) => {
        const known = ctx.find("catalog", "products", { sku: item.sku });
        const cents = Math.round(item.price * 100);
        if (known !== undefined) return [{ target: T.products, key: { id: known.id }, row: { id: known.id, price_cents: cents } }];
        return [{ target: T.products, key: { id: undefined }, row: { id: undefined, sku: item.sku, name: item.name, price_cents: cents, active: 1 } }];
      },
      tables: [T.products],
      newKey: (_item, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
      validate: (item: PriceListItem) => {
        if (!/^sku-\d{6}$/.test(item.sku)) throw new Error(`bad sku in the price list: ${item.sku}`);
        if (!Number.isFinite(item.price) || item.price < 0) throw new Error(`bad price for ${item.sku}`);
      }
    }
  }
});
