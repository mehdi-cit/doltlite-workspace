// Applying decisions to fresh objects: pure domain code, no SQL (plan section 7, "resolve.ts").
import { Item, Money, PoLine } from "./domain.ts";
import type { Graphs } from "./graphs.ts";
import type { RowConflict } from "./conflicts.ts";
import { sameValue } from "./conflicts.ts";
import type { ActiveItem, Duplicate, DuplicateDecision, RowDecision, RuleDecision } from "./resolver.ts";
import type { RuleProblem } from "./rules.ts";

function setItemColumn(item: Item, column: string, value: unknown): void {
  if (column === "name") item.name = String(value);
  else if (column === "sku") item.sku = String(value);
  else if (column === "unit_cost_cents") item.unitCost = Money.cents(Number(value));
  else if (column === "active") item.active = Number(value) === 1;
  else throw new Error(`no domain code for items.${column}`);
}

function setLineColumn(g: Graphs, line: PoLine, column: string, value: unknown): void {
  if (column === "qty") line.qty = Number(value);
  else if (column === "unit_cost_cents") line.unitCost = Money.cents(Number(value));
  else if (column === "item_id") line.item = need(g.items.get(Number(value)), `item ${String(value)}`);
  else throw new Error(`no domain code for po_lines.${column}`);
}

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what} not found`);
  return v;
}

/** The columns the app itself changed (they differ from the common ancestor). */
const mineColumns = (c: RowConflict) => c.columns.filter((col) => !sameValue(col.sandbox, col.base));

/**
 * `g` holds the SOURCE's version of every conflicting row (after syncFromSource with default "source"), plus all
 * non-conflicting work of the app. "theirs" therefore needs no code at all.
 */
export function applyRowDecision(g: Graphs, c: RowConflict, d: RowDecision): void {
  if (d.take === "theirs" || d.take === "abort") return;
  if (c.table === "items") {
    const id = Number(c.key.id);
    let item = g.items.get(id);
    if (d.take === "mine" && c.sandbox === null) {                    // you deleted it: delete it again
      if (item !== undefined) { g.b.roots.item.splice(g.b.roots.item.indexOf(item), 1); g.items.delete(id); }
      return;
    }
    if (item === undefined) {                                         // the source deleted it: bring your version back
      const from = (c.sandbox ?? c.base) as Record<string, unknown>;
      item = new Item(id, String(from.sku), String(from.name), Money.cents(Number(from.unit_cost_cents)), Number(from.active) === 1);
      g.b.roots.item.push(item);
      g.items.set(id, item);
    }
    if (d.take === "mine") for (const col of mineColumns(c)) setItemColumn(item, col.column, col.sandbox);
    else for (const [column, value] of Object.entries(d.values)) setItemColumn(item, column, value);
    return;
  }
  if (c.table === "po_lines") {
    const order = need(g.orders.get(Number(c.key.po_id)), `order ${String(c.key.po_id)}`);
    const lineNo = Number(c.key.line_no);
    let line = order.lines.find((l) => l.lineNo === lineNo);
    if (d.take === "mine" && c.sandbox === null) {
      if (line !== undefined) order.lines.splice(order.lines.indexOf(line), 1);
      return;
    }
    if (line === undefined) {                                         // the peer deleted it, you changed it: restore it
      const from = (c.sandbox ?? c.base) as Record<string, unknown>;
      line = new PoLine(lineNo, Number(from.qty), Money.cents(Number(from.unit_cost_cents)), need(g.items.get(Number(from.item_id)), `item ${String(from.item_id)}`));
      order.lines.push(line);
      order.lines.sort((x, y) => x.lineNo - y.lineNo);
    }
    if (d.take === "mine") for (const col of mineColumns(c)) setLineColumn(g, line, col.column, col.sandbox);
    else for (const [column, value] of Object.entries(d.values)) setLineColumn(g, line, column, value);
    return;
  }
  throw new Error(`no decision code for ${c.instanceId}.${c.table}`);
}

/** C5: two items break UNIQUE(sku). Adopt the peer's row (an exact copy, so the identical insert merges cleanly) or rename mine. */
export function applyDuplicateDecision(g: Graphs, dup: Duplicate, d: DuplicateDecision): void {
  if (d.take === "abort") return;
  const mine = need(g.items.get(Number(dup.mine.id)), `item ${String(dup.mine.id)}`);
  if (d.take === "rename-mine") { mine.sku = d.newValue; return; }
  const adopted = new Item(Number(dup.theirs.id), String(dup.theirs.sku), String(dup.theirs.name), Money.cents(Number(dup.theirs.unit_cost_cents)), Number(dup.theirs.active) === 1,
    JSON.parse(String(dup.theirs.attributes ?? "{}")) as unknown, dup.theirs.thumbnail == null ? null : new Uint8Array(dup.theirs.thumbnail as Uint8Array));   // an exact copy: every column
  adopted.tags = new Set(mine.tags);                                                            // my tag links follow
  g.b.roots.item.splice(g.b.roots.item.indexOf(mine), 1);
  g.b.roots.item.push(adopted);
  g.items.delete(Number(dup.mine.id));
  g.items.set(Number(dup.theirs.id), adopted);
  for (const w of g.warehouses.values()) for (const l of w.levels) if (l.item === mine) l.item = adopted;                    // stock levels
  for (const o of g.orders.values()) for (const l of o.lines) if (l.item.id === mine.id) l.item = adopted;                   // order lines (another database)
}

export function applyRuleDecision(g: Graphs, p: RuleProblem, d: RuleDecision, active: readonly ActiveItem[]): void {
  if (d.take === "abort") return;
  const order = p.orderId === undefined ? undefined : g.orders.get(p.orderId);
  const line = order?.lines.find((l) => l.lineNo === p.lineNo);
  if (d.take === "restore") { need(p.itemId === undefined ? undefined : g.items.get(p.itemId), `item ${String(p.itemId)}`).active = true; return; }
  if (order === undefined || line === undefined) throw new Error(`rule problem without a line: ${p.text}`);
  if (d.take === "remove-line") { order.lines.splice(order.lines.indexOf(line), 1); return; }
  const target = need(active.find((i) => i.id === d.itemId), `active item ${d.itemId}`);
  line.item = need(g.items.get(target.id), `item ${target.id}`);
  line.unitCost = Money.cents(target.unitCostCents);                                              // take its current cost
}
