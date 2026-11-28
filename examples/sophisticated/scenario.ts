// The application's own edits (phase 1), exact and deterministic (plan section 6).
import { Item, Money, PurchaseOrder, StockLevel, Supplier } from "./domain.ts";
import type { Graphs } from "./graphs.ts";
import type { PriceItem, WarehouseEntry } from "./mappings.ts";

/** A JSON price feed: untrusted text, parsed and checked with an allowlist before any object exists. */
export const PRICE_FEED_JSON = JSON.stringify([
  { sku: "sku-000020", name: "Item 20", unitCost: 21.0 },
  { sku: "sku-000801", name: "Feed item A", unitCost: 8.01 },
  { sku: "sku-000802", name: "Feed item B", unitCost: 8.02 }
]);

/** A second feed that also prices item 10 (graph B priced it differently): merge refuses it. */
export const SECOND_FEED_JSON = JSON.stringify([{ sku: "sku-000010", name: "Item 10", unitCost: 10.6 }]);

/** A complete master list of warehouses: wh-west is new, wh-old is not mentioned (so it is deleted). */
export const WAREHOUSE_LIST: WarehouseEntry[] = [
  { id: "wh-north", name: "North" }, { id: "wh-south", name: "South" }, { id: "wh-east", name: "East" }, { id: "wh-west", name: "West" }
];

export function parsePriceFeed(text: string): PriceItem[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error("the price feed must be a JSON array");
  if (parsed.length > 1000) throw new Error("the price feed is too long");
  const seen = new Set<string>();
  return parsed.map((raw, i): PriceItem => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`feed entry ${i} is not an object`);
    const entry = raw as Record<string, unknown>;
    for (const k of Object.keys(entry)) if (k !== "sku" && k !== "name" && k !== "unitCost") throw new Error(`feed entry ${i} has the unexpected field ${k}`);
    const { sku, name, unitCost } = entry;
    if (typeof sku !== "string" || !/^sku-\d{6}$/.test(sku)) throw new Error(`feed entry ${i} has a bad sku`);
    if (typeof name !== "string" || name.length === 0 || name.length > 80) throw new Error(`feed entry ${i} has a bad name`);
    if (typeof unitCost !== "number" || !Number.isFinite(unitCost) || unitCost < 0 || unitCost > 1_000_000) throw new Error(`feed entry ${i} has a bad unitCost`);
    if (seen.has(sku)) throw new Error(`feed entry ${i} repeats the sku ${sku}`);
    seen.add(sku);
    return { sku, name, unitCostCents: Math.round(unitCost * 100) };
  });
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`scenario: ${what} not found`);
  return value;
}

/** Graph B edits. Returns the new item (graph A's new line points at it). */
export function editStock(g: Graphs): Item {
  const gadget = new Item(undefined, "sku-000900", "Gadget", Money.cents(4000), true);
  g.b.roots.item.push(gadget);
  need(g.warehouses.get("wh-north"), "wh-north").levels.push(new StockLevel(gadget, 25, 5));
  gadget.tags.add(need(g.tags.get(4), "tag 4"));

  const item5 = need(g.items.get(5), "item 5");
  item5.name = "Item 05 deluxe";
  item5.attributes = { color: "red", sizes: [1, 2] };            // jsonText
  item5.thumbnail = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);     // nullable(bytes)
  need(g.items.get(10), "item X").reprice(Money.cents(1050));
  need(g.items.get(11), "item Y").reprice(Money.cents(1150));
  need(g.items.get(12), "item W").deactivate();

  const northOne = need(need(g.warehouses.get("wh-north"), "wh-north").levelOf(need(g.items.get(1), "item 1")), "stock (wh-north, 1)");
  northOne.onHand = 40;
  need(need(g.warehouses.get("wh-south"), "wh-south").levelOf(need(g.items.get(2), "item 2")), "stock (wh-south, 2)").onHand = 0;

  need(g.items.get(1), "item 1").tags.delete(need(g.tags.get(1), "tag 1"));
  need(g.items.get(2), "item 2").tags.add(need(g.tags.get(3), "tag 3"));
  return gadget;
}

/** Graph A edits; `gadget` is graph B's new Item object (its id exists once graph B was diffed). */
export function editProcurement(g: Graphs, gadget: Item): void {
  const item17 = need(g.items.get(17), "item 17");
  const supplier = new Supplier(undefined, "Supplier 13", "B", "east");
  const order = new PurchaseOrder(undefined, "draft", new Date("2026-03-01T00:00:00.000Z"));
  order.expectedAt = new Date("2026-03-15T00:00:00.000Z");   // nullable(isoDate)
  order.erpRef = 9007199254740993n;                            // nullable(exactInteger): above 2^53, must stay exact
  order.addLine(gadget, 10, Money.cents(4000));
  order.addLine(item17, 5, Money.cents(1700));
  supplier.addOrder(order);
  g.a.roots.supplier.push(supplier);

  need(g.suppliers.get("sup-0002"), "sup-0002").rate("A");
  need(g.suppliers.get("sup-0005"), "sup-0005").moveTo("south");

  need(g.orders.get(1), "P-1").addLine(need(g.a.lookup<Item>("item", { id: 25 }), "item 25"), 2, Money.cents(2500));
  const pb = need(g.orders.get(3), "P-B");
  need(pb.lines.find((l) => l.lineNo === 2), "P-B line 2").qty = 60;

  const p7 = need(g.orders.get(7), "P-7");
  for (const s of g.a.roots.supplier) for (const [k, o] of s.orders) if (o === p7) s.orders.delete(k);   // delete it with its lines

  need(need(g.orders.get(2), "P-2").lines.find((l) => l.lineNo === 1), "P-2 line 1").item = need(g.a.lookup<Item>("item", { id: 30 }), "item 30");
}
