// The manipulations: plain TypeScript on plain objects. This file is what an application's own logic looks like: no rows, no SQL.
import type { ComposeResult } from "doltlite-workspace/mapper";
import { Category, Customer, Money, Order, Product, type PriceListItem } from "./domain.ts";

export type AccountsGraph = { customer: Customer[] };
export type CatalogGraph = { category: Category[]; product: Product[] };

/** Fetch one composed object by key (roots, children and references alike), or fail loudly. */
function pick<T>(composed: ComposeResult<Record<string, unknown[]>>, entity: string, key: Record<string, unknown>): T {
  const obj = composed.lookup<T>(entity, key);
  if (obj === undefined) throw new Error(`no ${entity} ${JSON.stringify(key)}`);
  return obj;
}

/**
 * Graph A: a new customer with an order of two lines, a tier upgrade through the class's own method, one more line, a cancelled order
 * removed, a region change, a customer closed (active = 0: it leaves the subset) and a customer deleted outright.
 * Products are references in this graph: `lookup` returns the one shared instance per key (the identity map), including products
 * no order line used before, so new lines point at the same `Product` objects as the existing ones.
 */
export function editAccounts(composed: ComposeResult<AccountsGraph>): void {
  const graph = composed.roots;
  const product = (id: number): Product => pick<Product>(composed, "product", { id });
  const byId = (id: string): Customer => pick<Customer>(composed, "customer", { id });

  const nine = new Customer(undefined, "Customer Nine", "free", "east");
  const first = new Order(undefined, new Date("2025-04-01T09:00:00.000Z"), "new");
  first.addLine(product(2), 2);
  first.addLine(product(4), 1);
  nine.addOrder(first);
  graph.customer.push(nine);

  byId("cust-0002").upgrade("enterprise");
  (byId("cust-0001").orders.get(100) as Order).addLine(product(5), 1);
  byId("cust-0001").orders.delete(101); // the cancelled order goes, with its lines
  byId("cust-0003").region = "south";
  byId("cust-0004").close(); // written as active = 0, a column the view filters on
  graph.customer.splice(graph.customer.indexOf(byId("cust-0005")), 1); // deleted: its customer and address rows go
}

/** Graph B: a new category with two new products, a rename, two price changes, a deactivation, one link removed and one added. */
export function editCatalog(composed: ComposeResult<CatalogGraph>): void {
  const graph = composed.roots;
  const product = (id: number): Product => pick<Product>(composed, "product", { id });
  const category = (id: number): Category => pick<Category>(composed, "category", { id });

  const garden = new Category(undefined, "Garden");
  const spade = new Product(undefined, "sku-000007", "Spade", Money.cents(1200), true);
  const rake = new Product(undefined, "sku-000008", "Rake", Money.cents(1100), true);
  graph.product.push(spade, rake);
  graph.category.push(garden);
  garden.products.add(spade);
  garden.products.add(rake);

  product(4).name = "Claw Hammer";
  product(1).price = Money.cents(1100);
  product(3).price = Money.cents(1700);
  product(6).active = false;
  category(1).products.delete(product(2)); // removes one link row
  category(3).products.add(product(5)); // adds one link row
}

/** A price list as it arrives from outside: JSON text. Product 2 exists (and graph B did not touch its price); the other two are new. */
export const PRICE_LIST_JSON = JSON.stringify([
  { sku: "sku-000002", name: "Rope", price: 2.75 },
  { sku: "sku-000009", name: "Shovel", price: 15 },
  { sku: "sku-000010", name: "Gloves", price: 3.2 }
]);

/** Parse and check untrusted JSON before it becomes objects (an allowlist of shape, not a trust in the sender). */
export function parsePriceList(json: string): PriceListItem[] {
  const data: unknown = JSON.parse(json);
  if (!Array.isArray(data)) throw new Error("the price list must be a JSON array");
  return data.map((item, i): PriceListItem => {
    const o = item as Record<string, unknown>;
    if (typeof o !== "object" || o === null || typeof o.sku !== "string" || typeof o.name !== "string" || typeof o.price !== "number") {
      throw new Error(`price list item ${i} must be { sku: string, name: string, price: number }`);
    }
    return { sku: o.sku, name: o.name, price: o.price };
  });
}
