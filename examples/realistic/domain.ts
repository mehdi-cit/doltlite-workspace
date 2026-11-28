// The application's own classes. Nothing here knows about databases, rows or the mapper.
// (Plain fields instead of constructor parameter properties: Node's built-in type stripping runs only erasable TypeScript.)
export class Money {
  readonly cents: number;
  private constructor(cents: number) { this.cents = cents; }
  static cents(cents: number): Money { return new Money(cents); }
  plus(other: Money): Money { return new Money(this.cents + other.cents); }
  times(n: number): Money { return new Money(this.cents * n); }
  toString(): string { return (this.cents / 100).toFixed(2); }
}

export class Product {
  id: number | undefined;
  sku: string;
  name: string;
  price: Money;
  active: boolean;
  constructor(id: number | undefined, sku: string, name: string, price: Money, active: boolean) {
    this.id = id;
    this.sku = sku;
    this.name = name;
    this.price = price;
    this.active = active;
  }
}

export class Category {
  id: number | undefined;
  name: string;
  products = new Set<Product>();
  constructor(id: number | undefined, name: string) {
    this.id = id;
    this.name = name;
  }
}

export class OrderLine {
  lineNo: number;
  qty: number;
  unitPrice: Money;
  product: Product;
  constructor(lineNo: number, qty: number, unitPrice: Money, product: Product) {
    this.lineNo = lineNo;
    this.qty = qty;
    this.unitPrice = unitPrice;
    this.product = product;
  }
}

export type Tier = "free" | "pro" | "enterprise";

export class Order {
  id: number | undefined;
  placedAt: Date;
  status: string;
  lines: OrderLine[] = [];
  constructor(id: number | undefined, placedAt: Date, status: string) {
    this.id = id;
    this.placedAt = placedAt;
    this.status = status;
  }
  get total(): Money { return this.lines.reduce((sum, l) => sum.plus(l.unitPrice.times(l.qty)), Money.cents(0)); }
  addLine(product: Product, qty: number): OrderLine {
    const line = new OrderLine(this.lines.reduce((n, l) => Math.max(n, l.lineNo), 0) + 1, qty, product.price, product);
    this.lines.push(line);
    return line;
  }
}

export class Customer {
  id: string | undefined;
  name: string;
  tier: Tier;
  region: string;
  /** The subset only shows active customers, so a customer you read is active until you close it. */
  active = true;
  orders = new Map<number, Order>();
  private pending = 0;
  constructor(id: string | undefined, name: string, tier: Tier, region: string) {
    this.id = id;
    this.name = name;
    this.tier = tier;
    this.region = region;
  }
  upgrade(to: Tier): void { this.tier = to; }
  /** Closing writes active = 0: the customer drops out of the subset on the next read. */
  close(): void { this.active = false; }
  /** An order without an id yet is kept under a temporary negative key until the mapping gives it one. */
  addOrder(order: Order): void { this.orders.set(order.id ?? --this.pending, order); }
}

/** An item of a price list that arrives as JSON from outside: it never came from a database. */
export interface PriceListItem { sku: string; name: string; price: number }
