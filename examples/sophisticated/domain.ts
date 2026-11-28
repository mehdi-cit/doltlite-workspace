// Real classes with methods, value objects and Map / Set containers. Plain fields only (erasable TypeScript).

export class Money {
  readonly cents: number;
  private constructor(cents: number) {
    this.cents = cents;
  }
  static cents(cents: number): Money {
    return new Money(cents);
  }
  times(qty: number): Money {
    return new Money(this.cents * qty);
  }
  plus(other: Money): Money {
    return new Money(this.cents + other.cents);
  }
  toString(): string {
    return `${Math.trunc(this.cents / 100)}.${String(Math.abs(this.cents) % 100).padStart(2, "0")}`;
  }
}

export type Rating = "A" | "B" | "C";
export type PoStatus = "draft" | "sent" | "received" | "cancelled";

export class Tag {
  id: number | undefined;
  label: string;
  constructor(id: number | undefined, label: string) {
    this.id = id;
    this.label = label;
  }
}

export class Item {
  id: number | undefined;
  sku: string;
  name: string;
  unitCost: Money;
  active: boolean;
  attributes: unknown;
  thumbnail: Uint8Array | null;
  tags: Set<Tag> = new Set();
  constructor(id: number | undefined, sku: string, name: string, unitCost: Money, active: boolean, attributes: unknown = {}, thumbnail: Uint8Array | null = null) {
    this.id = id;
    this.sku = sku;
    this.name = name;
    this.unitCost = unitCost;
    this.active = active;
    this.attributes = attributes;
    this.thumbnail = thumbnail;
  }
  deactivate(): void {
    this.active = false;
  }
  reprice(cost: Money): void {
    this.unitCost = cost;
  }
}

export class StockLevel {
  item: Item;
  onHand: number;
  reorderLevel: number;
  constructor(item: Item, onHand: number, reorderLevel: number) {
    this.item = item;
    this.onHand = onHand;
    this.reorderLevel = reorderLevel;
  }
}

export class Warehouse {
  id: string;
  name: string;
  levels: StockLevel[] = [];
  constructor(id: string, name: string) {
    this.id = id;
    this.name = name;
  }
  levelOf(item: Item): StockLevel | undefined {
    return this.levels.find((l) => l.item === item || (item.id !== undefined && l.item.id === item.id));
  }
}

export class PoLine {
  lineNo: number;
  qty: number;
  unitCost: Money;
  item: Item;
  constructor(lineNo: number, qty: number, unitCost: Money, item: Item) {
    this.lineNo = lineNo;
    this.qty = qty;
    this.unitCost = unitCost;
    this.item = item;
  }
  get total(): Money {
    return this.unitCost.times(this.qty);
  }
}

export class PurchaseOrder {
  id: number | undefined;
  status: PoStatus;
  orderedAt: Date;
  expectedAt: Date | null;
  erpRef: bigint | null;
  lines: PoLine[] = [];
  constructor(id: number | undefined, status: PoStatus, orderedAt: Date, expectedAt: Date | null = null, erpRef: bigint | null = null) {
    this.id = id;
    this.status = status;
    this.orderedAt = orderedAt;
    this.expectedAt = expectedAt;
    this.erpRef = erpRef;
  }
  /** Computed, never written. */
  get total(): Money {
    return this.lines.reduce((sum, l) => sum.plus(l.total), Money.cents(0));
  }
  nextLineNo(): number {
    return this.lines.reduce((m, l) => Math.max(m, l.lineNo), 0) + 1;
  }
  addLine(item: Item, qty: number, unitCost: Money): PoLine {
    const line = new PoLine(this.nextLineNo(), qty, unitCost, item);
    this.lines.push(line);
    return line;
  }
  send(): void {
    if (this.status !== "draft") throw new Error(`only a draft order can be sent (order ${this.id} is ${this.status})`);
    this.status = "sent";
  }
  cancel(): void {
    this.status = "cancelled";
  }
}

export class Supplier {
  id: string | undefined;
  name: string;
  rating: Rating;
  region: string;
  active: boolean;
  orders: Map<number, PurchaseOrder> = new Map();
  constructor(id: string | undefined, name: string, rating: Rating, region: string, active = true) {
    this.id = id;
    this.name = name;
    this.rating = rating;
    this.region = region;
    this.active = active;
  }
  rename(name: string): void {
    this.name = name;
  }
  rate(rating: Rating): void {
    this.rating = rating;
  }
  moveTo(region: string): void {
    this.region = region;
  }
  addOrder(order: PurchaseOrder): void {
    // A new order has no id until the mapper assigns one: park it under a negative placeholder key.
    const placeholder = Math.min(0, ...this.orders.keys()) - 1;
    this.orders.set(order.id ?? placeholder, order);
  }
}
