// A small domain with real classes, used by the mapper's unit tests. Graph A uses callbacks; graph B the declarative shorthand.
import { boolean01, converter, defineMapping, field } from "../../src/mapper/index.js";
import type { Mapping, RowsBySource } from "../../src/mapper/index.js";

export class Money {
  private constructor(readonly cents: number) {}
  static cents(cents: number): Money { return new Money(cents); }
  plus(other: Money): Money { return new Money(this.cents + other.cents); }
  times(n: number): Money { return new Money(this.cents * n); }
}
export const moneyConverter = converter<Money, number>((v) => Money.cents(Number(v)), (m) => m.cents);

export type Tier = "free" | "pro" | "enterprise";

export class ProductRef { constructor(readonly id: number, readonly sku: string) {} }
export class OrderLine { constructor(public lineNo: number, public qty: number, public unitPrice: Money, public product: ProductRef) {} }
export class Order {
  lines: OrderLine[] = [];
  customer: Customer | undefined; // a back reference: a cycle
  constructor(public id: number | undefined, public placedAt: Date, public status: string) {}
  get total(): Money { return this.lines.reduce((sum, l) => sum.plus(l.unitPrice.times(l.qty)), Money.cents(0)); } // computed: never written
}
export class Customer {
  orders = new Map<number, Order>();
  #secret = "never written"; // private state
  constructor(public id: string | undefined, public name: string, public tier: Tier, public region: string) {}
  upgrade(to: Tier): void { this.tier = to; }
  addOrder(order: Order): void { order.customer = this; if (order.id !== undefined) this.orders.set(order.id, order); else this.orders.set(-this.orders.size - 1, order); }
  get secretLength(): number { return this.#secret.length; }
}

export const crm = { db: "crm", table: "customers" } as const;
export const addresses = { db: "crm", table: "addresses" } as const;
export const ordersTable = { db: "orders", table: "orders" } as const;
export const linesTable = { db: "orders", table: "order_lines" } as const;

/** Graph A: callbacks, classes, Map containers, a second source (region) looked up by key, products as read-only references. */
export const accountsMapping: Mapping = defineMapping({
  sources: { customerRegions: { key: ["customer_id"] } },
  entities: {
    product: { source: "products", key: ["id"], reference: true, fromRow: (r) => new ProductRef(Number(r.id), String(r.sku)) },
    customer: {
      source: "activeCustomers",
      key: ["id"],
      fromRow: (r, ctx) => new Customer(String(r.id), String(r.display_name), r.tier as Tier, String(ctx.lookup("customerRegions", { customer_id: r.id })?.region ?? "unknown")),
      toRows: (c) => [
        { target: crm, key: { id: c.id }, row: { id: c.id, display_name: c.name, tier: c.tier } },
        { target: addresses, key: { customer_id: c.id, kind: "default" }, row: { customer_id: c.id, kind: "default", region: c.region } }
      ],
      tables: [crm, addresses],
      keyOf: (c) => ({ id: c.id }),
      newKey: (_c, ctx) => ({ id: `cust-${String(ctx.existingKeys("crm", "customers").length + 1).padStart(4, "0")}` }),
      assignKey: (c, key) => { c.id = String(key.id); },
      validate: (c) => { if (c.name.trim() === "") throw new Error("a customer needs a name"); }
    },
    order: {
      source: "orders",
      key: ["id"],
      orphans: "skip",
      parent: { entity: "customer", foreignKey: { customer_id: "id" } },
      fromRow: (r) => new Order(Number(r.id), new Date(String(r.placed_at)), String(r.status)),
      attach: (customer: Customer, order: Order) => customer.addOrder(order),
      children: (customer: Customer) => customer.orders.values(),
      toRows: (o) => [{ target: ordersTable, key: { id: o.id }, row: { id: o.id, placed_at: o.placedAt.toISOString(), status: o.status } }],
      tables: [ordersTable],
      keyOf: (o) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("orders", "orders", "id") }),
      assignKey: (o, key) => { o.id = Number(key.id); }
    },
    line: {
      source: "orderLines",
      key: ["order_id", "line_no"],
      orphans: "skip",
      parent: { entity: "order", foreignKey: { order_id: "id" } },
      fromRow: (r, ctx) => new OrderLine(Number(r.line_no), Number(r.qty), Money.cents(Number(r.unit_price_cents)), ctx.ref<ProductRef>("product", { id: r.product_id }) as ProductRef),
      attach: (order: Order, line: OrderLine) => { order.lines.push(line); },
      children: (order: Order) => order.lines,
      toRows: (l) => [{ target: linesTable, key: { order_id: undefined, line_no: l.lineNo }, row: { line_no: l.lineNo, product_id: l.product.id, qty: l.qty, unit_price_cents: l.unitPrice.cents } }],
      tables: [linesTable],
      keyOf: (l) => ({ order_id: 0, line_no: l.lineNo })
    }
  }
});

export class Product { constructor(public id: number | undefined, public sku: string, public name: string, public price: Money, public active: boolean) {} }
export class Category { products = new Set<Product>(); constructor(public id: number, public name: string) {} }

export const catalogProducts = { db: "catalog", table: "products" } as const;
export const catalogCategories = { db: "catalog", table: "categories" } as const;
export const catalogLinks = { db: "catalog", table: "product_categories" } as const;

/** Graph B: the declarative shorthand with converters, and a many-to-many link table with Set containers. */
export const catalogMapping: Mapping = defineMapping({
  entities: {
    product: {
      source: "products",
      key: ["id"],
      fields: { id: "id", sku: "sku", name: "name", price: field("price_cents", moneyConverter), active: field("active", boolean01) },
      create: (p) => new Product(p.id as number, p.sku as string, p.name as string, p.price as Money, p.active as boolean),
      target: catalogProducts,
      newKey: (_p, ctx) => ({ id: ctx.nextInt("catalog", "products", "id") }),
      assignKey: (p, key) => { p.id = Number(key.id); }
    },
    category: {
      source: "categories",
      key: ["id"],
      fields: { id: "id", name: "name" },
      create: (p) => new Category(p.id as number, p.name as string),
      target: catalogCategories
    },
    productCategories: {
      source: "productCategories",
      key: ["product_id", "category_id"],
      target: catalogLinks,
      link: {
        left: { entity: "category", foreignKey: { category_id: "id" } },
        right: { entity: "product", foreignKey: { product_id: "id" } },
        attach: (category: Category, product: Product) => { category.products.add(product); },
        pairs: (category: Category) => category.products
      }
    }
  }
});

export function sampleRows(): RowsBySource {
  return {
    activeCustomers: [
      { id: "cust-0001", display_name: "Customer One", tier: "free" },
      { id: "cust-0002", display_name: "Customer Two", tier: "pro" }
    ],
    customerRegions: [
      { customer_id: "cust-0001", region: "north" },
      { customer_id: "cust-0002", region: "south" }
    ],
    products: [
      { id: 1, sku: "sku-000001", name: "Anvil", price_cents: 1000, active: 1 },
      { id: 2, sku: "sku-000002", name: "Rope", price_cents: 250, active: 1 },
      { id: 3, sku: "sku-000003", name: "Lamp", price_cents: 1800, active: 0 }
    ],
    orders: [
      { id: 10, customer_id: "cust-0001", placed_at: "2025-03-01T10:00:00.000Z", status: "new" },
      { id: 11, customer_id: "cust-0002", placed_at: "2025-03-02T11:00:00.000Z", status: "shipped" },
      { id: 12, customer_id: "cust-0099", placed_at: "2025-03-03T12:00:00.000Z", status: "new" } // its customer is hidden by the subset
    ],
    orderLines: [
      { order_id: 10, line_no: 1, product_id: 1, qty: 2, unit_price_cents: 1000 },
      { order_id: 10, line_no: 2, product_id: 2, qty: 1, unit_price_cents: 250 },
      { order_id: 11, line_no: 1, product_id: 3, qty: 1, unit_price_cents: 1800 },
      { order_id: 12, line_no: 1, product_id: 1, qty: 1, unit_price_cents: 1000 }
    ],
    categories: [
      { id: 1, name: "Tools" },
      { id: 2, name: "Lighting" }
    ],
    productCategories: [
      { product_id: 1, category_id: 1 },
      { product_id: 2, category_id: 1 },
      { product_id: 3, category_id: 2 }
    ]
  };
}
