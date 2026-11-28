// The two mappings (graph A in callback style, graph B declarative) and the import mapping.
import {
  boolean01, bytes, converter, defineMapping, enumOf, exactInteger, field, isoDate, jsonText, nullable, ValidationError, type Mapping, type Row
} from "doltlite-workspace/mapper";
import { Item, Money, PoLine, PurchaseOrder, StockLevel, Supplier, Tag, Warehouse } from "./domain.ts";
import type { PoStatus, Rating } from "./domain.ts";
import { T } from "./tables.ts";

export const money = converter<Money, number>((v) => Money.cents(Number(v)), (m) => m.cents);
export const statusOf = enumOf(["draft", "sent", "received", "cancelled"] as const);
export const ratingOf = enumOf(["A", "B", "C"] as const);
export const optionalDate = nullable(isoDate);          // expected_at (nullable TEXT)
export const optionalBigint = nullable(exactInteger);   // erp_ref (nullable INTEGER, may exceed 2^53)
export const optionalBytes = nullable(bytes);           // thumbnail (nullable BLOB)



/** New supplier ids are text: sup-0013 comes from the largest number among every id the mapper knows (hidden ones included). */
function nextSupplierKey(existing: readonly { id?: unknown }[]): string {
  let max = 0;
  for (const k of existing) {
    const m = /^sup-(\d{4})$/.exec(String(k.id));
    if (m !== null) max = Math.max(max, Number(m[1]));
  }
  return `sup-${String(max + 1).padStart(4, "0")}`;
}

// ---------------------------------------------------------------- graph A: Procurement (callback style)

export const procurementMapping: Mapping = defineMapping({
  sources: { supplierRegions: { key: ["supplier_id"] } },   // read only through ctx.lookup
  entities: {
    // a REFERENCE: lines point at it, one shared instance per id, never written by graph A
    item: {
      source: "items", key: ["id"], reference: true,
      fromRow: (r: Row) => new Item(Number(r.id), String(r.sku), String(r.name), money.read(r.unit_cost_cents), boolean01.read(r.active))
    },
    // a ROOT built from Q1 plus a lookup into Q2; written to two tables
    supplier: {
      source: "activeSuppliers", key: ["id"],
      fromRow: (r: Row, ctx) =>
        new Supplier(String(r.id), String(r.display_name), ratingOf.read(r.rating) as Rating,
          String(ctx.lookup("supplierRegions", { supplier_id: r.id })?.region)),
      toRows: (s: Supplier) => [
        { target: T.suppliers, key: { id: s.id }, row: { id: s.id, display_name: s.name, rating: ratingOf.write(s.rating), active: s.active ? 1 : 0 } },
        { target: T.sites, key: { supplier_id: s.id, kind: "main" }, row: { supplier_id: s.id, kind: "main", region: s.region } }
      ],
      tables: [T.suppliers, T.sites],
      keyOf: (s: Supplier) => ({ id: s.id }),
      newKey: (_s, ctx) => ({ id: nextSupplierKey(ctx.existingKeys("partners", "suppliers")) }),
      assignKey: (s: Supplier, key) => { s.id = String(key.id); },
      validate: (s: Supplier) => { if (s.name.trim() === "") throw new Error("a supplier needs a name"); }
    },
    // a CHILD of supplier; orders of hidden (inactive) suppliers are skipped, never touched
    order: {
      source: "orders", key: ["id"], orphans: "skip",
      parent: { entity: "supplier", foreignKey: { supplier_id: "id" } },
      fromRow: (r: Row) =>
        new PurchaseOrder(Number(r.id), statusOf.read(r.status) as PoStatus, isoDate.read(r.ordered_at) as Date,
          optionalDate.read(r.expected_at) as Date | null, optionalBigint.read(r.erp_ref) as bigint | null),
      attach: (s: Supplier, o: PurchaseOrder) => { s.orders.set(o.id ?? Math.min(0, ...s.orders.keys()) - 1, o); },
      children: (s: Supplier) => s.orders.values(),
      toRows: (o: PurchaseOrder) => [
        { target: T.orders, key: { id: o.id },
          row: { id: o.id, status: statusOf.write(o.status), ordered_at: isoDate.write(o.orderedAt), expected_at: optionalDate.write(o.expectedAt), erp_ref: optionalBigint.write(o.erpRef) } }
      ],
      tables: [T.orders],
      keyOf: (o: PurchaseOrder) => ({ id: o.id }),
      newKey: (_o, ctx) => ({ id: ctx.nextInt("purchasing", "purchase_orders", "id") }),
      assignKey: (o: PurchaseOrder, key) => { o.id = Number(key.id); }
    },
    // a CHILD of order with a composite key; po_id comes from the parent; `item` is a reference
    line: {
      source: "lines", key: ["po_id", "line_no"], orphans: "skip",
      parent: { entity: "order", foreignKey: { po_id: "id" } },
      fromRow: (r: Row, ctx) => {
        const item = ctx.ref<Item>("item", { id: r.item_id });
        if (item === undefined) throw new Error(`line ${String(r.po_id)}/${String(r.line_no)} refers to the missing item ${String(r.item_id)}`);
        return new PoLine(Number(r.line_no), Number(r.qty), money.read(r.unit_cost_cents), item);
      },
      attach: (o: PurchaseOrder, l: PoLine) => { o.lines.push(l); },
      children: (o: PurchaseOrder) => o.lines,
      toRows: (l: PoLine) => [
        { target: T.lines, key: { po_id: undefined, line_no: l.lineNo },
          row: { line_no: l.lineNo, item_id: l.item.id, qty: l.qty, unit_cost_cents: money.write(l.unitCost) } }
      ],
      tables: [T.lines],
      validate: (l: PoLine, ctx) => {
        if (!(l.qty > 0)) throw new ValidationError(`a line needs a quantity above zero (line ${l.lineNo})`, "line", ctx.parentKey);
      }
    }
  }
});

// ---------------------------------------------------------------- graph B: Stock (declarative, callbacks where needed)

export const stockMapping: Mapping = defineMapping({
  entities: {
    item: {
      source: "items", key: ["id"],
      fields: {
        id: "id", sku: "sku", name: "name", unitCost: field("unit_cost_cents", money), active: field("active", boolean01),
        attributes: field("attributes", jsonText), thumbnail: field("thumbnail", optionalBytes)
      },
      create: (p) => new Item(p.id as number | undefined, p.sku as string, p.name as string, p.unitCost as Money, p.active as boolean, p.attributes, p.thumbnail as Uint8Array | null),
      target: T.items,
      newKey: (_i, ctx) => ({ id: ctx.nextInt("inventory", "items", "id") }),
      assignKey: (i: Item, key) => { i.id = Number(key.id); }
    },
    tag: {
      source: "tags", key: ["id"],
      fields: { id: "id", label: "label" },
      create: (p) => new Tag(p.id as number | undefined, p.label as string),
      target: T.tags,
      newKey: (_t, ctx) => ({ id: ctx.nextInt("inventory", "tags", "id") }),
      assignKey: (t: Tag, key) => { t.id = Number(key.id); }
    },
    itemTag: {
      source: "itemTags", key: ["item_id", "tag_id"],
      target: T.itemTags,
      link: {
        left: { entity: "item", foreignKey: { item_id: "id" } },
        right: { entity: "tag", foreignKey: { tag_id: "id" } },
        attach: (i: Item, t: Tag) => { i.tags.add(t); },
        pairs: (i: Item) => i.tags
      }
    },
    warehouse: {
      source: "warehouses", key: ["id"],
      fields: { id: "id", name: "name" },
      create: (p) => new Warehouse(p.id as string, p.name as string),
      target: T.warehouses
    },
    level: {
      source: "stock", key: ["warehouse_id", "item_id"],
      parent: { entity: "warehouse", foreignKey: { warehouse_id: "id" } },
      fromRow: (r: Row, ctx) => {
        const item = ctx.ref<Item>("item", { id: r.item_id });
        if (item === undefined) throw new Error(`stock ${String(r.warehouse_id)}/${String(r.item_id)} refers to the missing item`);
        return new StockLevel(item, Number(r.on_hand), Number(r.reorder_level));
      },
      attach: (w: Warehouse, l: StockLevel) => { w.levels.push(l); },
      children: (w: Warehouse) => w.levels,
      // the item id comes from the referenced Item object: re-pointing a level is assigning another object
      toRows: (l: StockLevel) => [
        { target: T.stock, key: { warehouse_id: undefined, item_id: l.item.id },
          row: { item_id: l.item.id, on_hand: l.onHand, reorder_level: l.reorderLevel } }
      ],
      tables: [T.stock]
    }
  }
});

// ---------------------------------------------------------------- the import (objects that never came from a database)

export interface PriceItem { sku: string; name: string; unitCostCents: number }

export const importMapping: Mapping = defineMapping({
  entities: {
    priceItem: {
      source: "items", key: ["id"],
      fromRow: (r: Row): PriceItem => ({ sku: String(r.sku), name: String(r.name), unitCostCents: Number(r.unit_cost_cents) }),
      toRows: (item: PriceItem, ctx) => {
        const known = ctx.find("inventory", "items", { sku: item.sku });   // natural key -> existing row
        if (known !== undefined)                                         // existing: update the cost only
          return [{ target: T.items, key: { id: known.id }, row: { id: known.id, unit_cost_cents: item.unitCostCents } }];
        return [{ target: T.items, key: { id: undefined }, row: { id: undefined, sku: item.sku, name: item.name, unit_cost_cents: item.unitCostCents, active: 1 } }];
      },
      tables: [T.items],
      newKey: (_item, ctx) => ({ id: ctx.nextInt("inventory", "items", "id") }),
      validate: (item: PriceItem) => { if (!(item.unitCostCents >= 0)) throw new Error(`bad price for ${item.sku}`); }
    }
  }
});

// A complete master list of warehouses: with scope "complete" it inserts the new ones and deletes the ones it does not mention.
export interface WarehouseEntry { id: string; name: string }

export const warehouseListMapping: Mapping = defineMapping({
  entities: {
    entry: { source: "warehouses", key: ["id"], fields: { id: "id", name: "name" }, target: T.warehouses }
  }
});

export const MAPPINGS = [procurementMapping, stockMapping, importMapping, warehouseListMapping] as const;
