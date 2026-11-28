// Independent integrity checks after the final merge (plan section 9): plain SQL through standalone connections
// on main, compared with an expected end state computed from the seed formulas, the edits, the peer and the decisions.
// Never the mapper, never the app's own reading code.
import { DoltLiteInstance, doltliteAdapter } from "doltlite-workspace";
import type { Out } from "./conflicts.ts";
import { ACTIVE_SUPPLIER_NUMBERS, DB_IDS, type DbId, type Files } from "./databases.ts";

type Row = Record<string, unknown>;
export type Model = Record<string, Row[]>;   // "db.table" -> rows

const pad = (n: number, w: number): string => String(n).padStart(w, "0");

/** The seed of plan section 4, written again from the formulas (independent of the SQL in databases.ts). */
export function seedModel(): Model {
  const m: Model = {};
  m["partners.suppliers"] = []; m["partners.supplier_sites"] = [];
  const regions = ["north", "south", "east", "west"];
  for (let n = 1; n <= 12; n++) {
    m["partners.suppliers"]!.push({ id: `sup-${pad(n, 4)}`, display_name: `Supplier ${pad(n, 2)}`, rating: "ABC"[(n - 1) % 3], active: n === 4 || n === 9 ? 0 : 1, payment_terms_days: 30 + (n % 3) * 15, bank_ref: `REF-${pad(n, 4)}` });
    m["partners.supplier_sites"]!.push({ supplier_id: `sup-${pad(n, 4)}`, kind: "main", region: regions[(n - 1) % 4] });
    if (n % 2 === 0) m["partners.supplier_sites"]!.push({ supplier_id: `sup-${pad(n, 4)}`, kind: "returns", region: "central" });
  }
  m["inventory.items"] = []; m["inventory.stock"] = []; m["inventory.tags"] = []; m["inventory.item_tags"] = [];
  m["inventory.warehouses"] = [{ id: "wh-north", name: "North" }, { id: "wh-south", name: "South" }, { id: "wh-east", name: "East" }, { id: "wh-old", name: "Old" }];
  for (const db of ["partners", "inventory", "purchasing"]) m[`${db}.schema_version`] = [{ v: 1, note: "v1" }, { v: 2, note: "v2" }];
  const wh = ["wh-north", "wh-south", "wh-east"];
  for (let i = 1; i <= 40; i++) {
    m["inventory.items"]!.push({ id: i, sku: `sku-${pad(i, 6)}`, name: `Item ${pad(i, 2)}`, unit_cost_cents: 100 * i, active: 1, attributes: "{}", thumbnail: null });
    for (let k = 0; k < 3; k++) if ((i + k) % 4 !== 0) m["inventory.stock"]!.push({ warehouse_id: wh[k], item_id: i, on_hand: ((i * 7 + k * 13) % 50) + 1, reorder_level: 5 });
    m["inventory.item_tags"]!.push({ item_id: i, tag_id: ((i - 1) % 5) + 1 });
    if (i % 3 === 0) m["inventory.item_tags"]!.push({ item_id: i, tag_id: (i % 5) + 1 });
  }
  for (let t = 1; t <= 5; t++) m["inventory.tags"]!.push({ id: t, label: `tag-${t}` });
  m["purchasing.purchase_orders"] = []; m["purchasing.po_lines"] = [];
  for (let n = 1; n <= 30; n++) {
    const status = n % 7 === 0 ? "cancelled" : n % 5 === 0 ? "received" : n % 3 === 0 ? "sent" : "draft";
    m["purchasing.purchase_orders"]!.push({ id: n, supplier_id: `sup-${pad(ACTIVE_SUPPLIER_NUMBERS[(n - 1) % 10]!, 4)}`, status, ordered_at: `2026-01-${pad(n, 2)}T00:00:00.000Z`, expected_at: null, erp_ref: null });
    for (let k = 1; k <= (n % 4) + 1; k++) {
      let item = ((n * 3 + k * 5) % 40) + 1;
      if (item === 12) item = 13;
      if (item === 17) item = 18;
      m["purchasing.po_lines"]!.push({ po_id: n, line_no: k, item_id: item, qty: ((n + k) % 9) + 1, unit_cost_cents: 100 * item, note: "" });
    }
  }
  for (const id of [31, 32]) {
    m["purchasing.purchase_orders"]!.push({ id, supplier_id: "sup-0004", status: "draft", ordered_at: "2026-02-01T00:00:00.000Z", expected_at: null, erp_ref: null });
    m["purchasing.po_lines"]!.push({ po_id: id, line_no: 1, item_id: 1, qty: 1, unit_cost_cents: 100, note: "" });
  }
  return m;
}

const where = (rows: Row[], match: Row): Row => {
  const r = rows.find((x) => Object.entries(match).every(([k, v]) => x[k] === v));
  if (r === undefined) throw new Error(`expected model: no row ${JSON.stringify(match)}`);
  return r;
};

export type ExpectedMode = "scripted" | "theirs";

/** The end state the user's decisions, the peer's work and the app's own non-conflicting work add up to. */
export function expectedFinal(mode: ExpectedMode): Model {
  const m = seedModel();
  const t = (name: string): Row[] => m[name]!;
  const remove = (name: string, match: Row): void => { m[name] = t(name).filter((x) => !Object.entries(match).every(([k, v]) => x[k] === v)); };

  // the app's own work (plan section 6)
  where(t("partners.suppliers"), { id: "sup-0002" }).rating = "A";
  where(t("partners.supplier_sites"), { supplier_id: "sup-0005", kind: "main" }).region = "south";
  t("partners.suppliers").push({ id: "sup-0013", display_name: "Supplier 13", rating: "B", active: 1, payment_terms_days: 30, bank_ref: "" });
  t("partners.supplier_sites").push({ supplier_id: "sup-0013", kind: "main", region: "east" });
  where(t("inventory.items"), { id: 5 }).name = "Item 05 deluxe";
  where(t("inventory.items"), { id: 5 }).attributes = '{"color":"red","sizes":[1,2]}';
  where(t("inventory.items"), { id: 5 }).thumbnail = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  remove("inventory.warehouses", { id: "wh-old" });                               // the complete warehouse list deletes wh-old...
  t("inventory.warehouses").push({ id: "wh-west", name: "West" });                // ...and inserts wh-west
  where(t("inventory.items"), { id: 20 }).unit_cost_cents = 2100;
  t("inventory.items").push({ id: 42, sku: "sku-000801", name: "Feed item A", unit_cost_cents: 801, active: 1, attributes: "{}", thumbnail: null });
  t("inventory.items").push({ id: 43, sku: "sku-000802", name: "Feed item B", unit_cost_cents: 802, active: 1, attributes: "{}", thumbnail: null });
  where(t("inventory.stock"), { warehouse_id: "wh-south", item_id: 2 }).on_hand = 0;
  remove("inventory.item_tags", { item_id: 1, tag_id: 1 });
  t("inventory.item_tags").push({ item_id: 2, tag_id: 3 });
  t("purchasing.po_lines").push({ po_id: 1, line_no: 3, item_id: 25, qty: 2, unit_cost_cents: 2500, note: "" });
  where(t("purchasing.po_lines"), { po_id: 2, line_no: 1 }).item_id = 30;
  remove("purchasing.po_lines", { po_id: 7 });
  remove("purchasing.purchase_orders", { id: 7 });
  t("purchasing.purchase_orders").push({ id: 33, supplier_id: "sup-0013", status: "draft", ordered_at: "2026-03-01T00:00:00.000Z", expected_at: "2026-03-15T00:00:00.000Z", erp_ref: 9007199254740993n });

  // C5: one sku-000900, the peer's (id 900); every reference of the app points at it, none at id 41
  t("inventory.items").push({ id: 900, sku: "sku-000900", name: "Peer gadget", unit_cost_cents: 4200, active: 1, attributes: "{}", thumbnail: null });
  t("inventory.stock").push({ warehouse_id: "wh-north", item_id: 900, on_hand: 25, reorder_level: 5 });
  t("inventory.item_tags").push({ item_id: 900, tag_id: 4 });
  t("purchasing.po_lines").push({ po_id: 33, line_no: 1, item_id: 900, qty: 10, unit_cost_cents: 4000, note: "" });

  // the peer (burst 1 and 2)
  where(t("inventory.items"), { id: 10 }).name = "Item 10 zinc";                                  // C1 (the name is the peer's in both modes)
  where(t("inventory.items"), { id: 10 }).unit_cost_cents = mode === "scripted" ? 1075 : 1100;     // C1: third value / theirs
  where(t("inventory.items"), { id: 11 }).unit_cost_cents = 1180;                                  // C2: theirs
  where(t("inventory.items"), { id: 12 }).active = 0;                                              // C4: both changes
  where(t("inventory.items"), { id: 12 }).name = "Item 12 v2";
  where(t("inventory.stock"), { warehouse_id: "wh-south", item_id: 30 }).on_hand = 99;             // C6
  t("inventory.item_tags").push({ item_id: 20, tag_id: 1 });                                       // C6
  where(t("inventory.stock"), { warehouse_id: "wh-north", item_id: 1 }).on_hand = 40;              // C8: policy, the app's count wins
  where(t("partners.suppliers"), { id: "sup-0003" }).display_name = "Supplier 03 (peer)";          // C9
  where(t("inventory.items"), { id: 17 }).active = 0;                                              // C7 (burst 2)

  // C3 and C7
  if (mode === "scripted") {
    where(t("purchasing.po_lines"), { po_id: 3, line_no: 2 }).qty = 60;                                     // restored, qty 60 (item 20 and cost 2000 as before)
    t("purchasing.po_lines").push({ po_id: 33, line_no: 2, item_id: 18, qty: 5, unit_cost_cents: 1800, note: "" });   // substituted item 18
  } else {
    remove("purchasing.po_lines", { po_id: 3, line_no: 2 });                                                // the line stays deleted
    // C7 theirs: the offending line (33, 2) was removed from the draft order: nothing to add
  }
  return m;
}

const PK: Record<string, string[]> = {
  "partners.suppliers": ["id"], "partners.supplier_sites": ["supplier_id", "kind"], "partners.audit_log": ["id"],
  "inventory.items": ["id"], "inventory.warehouses": ["id"], "inventory.stock": ["warehouse_id", "item_id"], "inventory.tags": ["id"], "inventory.item_tags": ["item_id", "tag_id"],
  "purchasing.purchase_orders": ["id"], "purchasing.po_lines": ["po_id", "line_no"],
  "partners.schema_version": ["v"], "inventory.schema_version": ["v"], "purchasing.schema_version": ["v"]
};

const sortRows = (rows: Row[], pk: string[]): Row[] =>
  [...rows].sort((a, b) => {
    for (const c of pk) {
      const x = a[c] as number | string, y = b[c] as number | string;
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  });

const norm = (v: unknown): unknown => (typeof v === "bigint" ? `bigint:${v}` : v instanceof Uint8Array ? `bytes:${Buffer.from(v).toString("hex")}` : v);
const canon = (row: Row): string => JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, norm(v)])));

export interface Check { name: string; ok: boolean; detail?: string }
export interface Verification { ok: boolean; checks: Check[] }

export async function readTable(file: string, table: string, branch = "main"): Promise<Row[]> {
  const db = new DoltLiteInstance(file, doltliteAdapter, { branch });
  try {
    return (await db.query(`SELECT * FROM "${table}"`)) as Row[];   // table names come from this file's constants
  } finally {
    await db.close();
  }
}

export async function hashOfTable(file: string, table: string): Promise<string> {
  const db = new DoltLiteInstance(file, doltliteAdapter, { branch: "main" });
  try {
    return String(((await db.query("SELECT dolt_hashof_table(?) AS h", [table])) as { h: string }[])[0]?.h);
  } finally {
    await db.close();
  }
}

export interface VerifyOptions {
  mode: ExpectedMode | "custom" | string;
  auditLogHash?: string;
  /** branches that may exist besides main (milestone 2: staging in inventory.db) */
  allowedBranches?: Partial<Record<DbId, string[]>>;
  /** replaces the expected model (milestone 2 adds columns and rows) */
  expected?: Model;
  /** tables not compared as a whole */
  skipTables?: string[];
}

export async function verifyFinal(files: Files, out: Out, options: VerifyOptions): Promise<Verification> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail?: string): void => {
    checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
    out(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined || ok ? "" : ` -- ${detail}`}`);
  };

  const exact = options.expected ?? (options.mode === "scripted" || options.mode === "theirs" ? expectedFinal(options.mode) : undefined);
  const seed = seedModel();
  const actual: Model = {};
  for (const id of DB_IDS) {
    for (const key of Object.keys(PK).filter((k) => k.startsWith(`${id}.`))) {
      if (key === "partners.audit_log") continue;
      actual[key] = await readTable(files[id], key.slice(id.length + 1));
    }
  }
  if (exact !== undefined) {
    for (const [key, pk] of Object.entries(PK)) {
      if (key === "partners.audit_log" || options.skipTables?.includes(key)) continue;
      const want = sortRows(exact[key] ?? [], pk).map(canon);
      const got = sortRows(actual[key] ?? [], pk).map(canon);
      const same = JSON.stringify(want) === JSON.stringify(got);
      let detail: string | undefined;
      if (!same) {
        const missing = want.filter((r) => !got.includes(r)).slice(0, 3);
        const extra = got.filter((r) => !want.includes(r)).slice(0, 3);
        detail = `missing ${JSON.stringify(missing)} unexpected ${JSON.stringify(extra)}`;
      }
      add(`exact end state of ${key} (${got.length} rows)`, same, detail);
    }
  }

  // hidden data untouched
  const auditNow = await hashOfTable(files.partners, "audit_log");
  if (options.auditLogHash !== undefined) add("audit_log content hash unchanged", auditNow === options.auditLogHash);
  const supplierRows = actual["partners.suppliers"] ?? [];
  const hiddenOk = (seed["partners.suppliers"] ?? []).every((s) => {
    const now = supplierRows.find((r) => r.id === s.id);
    return now !== undefined && now.payment_terms_days === s.payment_terms_days && now.bank_ref === s.bank_ref;
  });
  add("payment_terms_days and bank_ref of every pre-existing supplier unchanged", hiddenOk);
  const inactiveOk = [4, 9].every((n) => JSON.stringify(supplierRows.find((r) => r.id === `sup-${pad(n, 4)}`)) === JSON.stringify((seed["partners.suppliers"] ?? []).find((r) => r.id === `sup-${pad(n, 4)}`)));
  const hiddenOrders = [31, 32].every((id) => {
    const o = (actual["purchasing.purchase_orders"] ?? []).find((r) => r.id === id);
    const l = (actual["purchasing.po_lines"] ?? []).filter((r) => r.po_id === id);
    return o?.supplier_id === "sup-0004" && o.status === "draft" && l.length === 1 && l[0]?.item_id === 1 && l[0].qty === 1;
  });
  add("inactive suppliers and their orders unchanged", inactiveOk && hiddenOrders);

  // rules of plan 4.4, on the merged data
  const items = new Map((actual["inventory.items"] ?? []).map((r) => [r.id as number, r.active === 1]));
  const suppliers = new Set((actual["partners.suppliers"] ?? []).map((r) => r.id as string));
  const status = new Map((actual["purchasing.purchase_orders"] ?? []).map((r) => [r.id as number, r.status as string]));
  const tagIds = new Set((actual["inventory.tags"] ?? []).map((r) => r.id as number));
  const broken: string[] = [];
  for (const o of actual["purchasing.purchase_orders"] ?? []) if (!suppliers.has(o.supplier_id as string)) broken.push(`order ${String(o.id)} supplier`);
  for (const l of actual["purchasing.po_lines"] ?? []) {
    if (!items.has(l.item_id as number)) broken.push(`line ${String(l.po_id)}/${String(l.line_no)} item missing`);
    else if (items.get(l.item_id as number) === false && ["draft", "sent"].includes(status.get(l.po_id as number) ?? "")) broken.push(`line ${String(l.po_id)}/${String(l.line_no)} inactive item`);
  }
  for (const s of actual["inventory.stock"] ?? []) if (!items.has(s.item_id as number)) broken.push(`stock item ${String(s.item_id)}`);
  for (const it of actual["inventory.item_tags"] ?? []) if (!items.has(it.item_id as number) || !tagIds.has(it.tag_id as number)) broken.push(`item_tags ${String(it.item_id)}/${String(it.tag_id)}`);
  add("the rules of section 4.4 hold on the merged data", broken.length === 0, broken.join("; "));
  const point41 = [
    ...(actual["purchasing.po_lines"] ?? []).filter((l) => l.item_id === 41),
    ...(actual["inventory.stock"] ?? []).filter((l) => l.item_id === 41),
    ...(actual["inventory.item_tags"] ?? []).filter((l) => l.item_id === 41),
    ...(actual["inventory.items"] ?? []).filter((l) => l.id === 41)
  ];
  add("no row anywhere points at id 41", point41.length === 0);
  const order33 = (actual["purchasing.purchase_orders"] ?? []).find((r) => r.id === 33);
  add("erp_ref of order 33 reads back as the exact bigint 9007199254740993n", order33?.erp_ref === 9007199254740993n, String(order33?.erp_ref));
  const thumb = (actual["inventory.items"] ?? []).find((r) => r.id === 5)?.thumbnail;
  add("the BLOB thumbnail of item 5 is byte-for-byte unchanged", thumb instanceof Uint8Array && Buffer.from(thumb).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
  add("exactly one sku-000900 (id 900)", (actual["inventory.items"] ?? []).filter((r) => r.sku === "sku-000900").map((r) => r.id).join() === "900");

  // staging: the proposed prices are there, main does not have them
  if (options.allowedBranches?.inventory?.includes("staging")) {
    const staging = await readTable(files.inventory, "items", "staging");
    const cost = (rows: Row[], id: number): unknown => rows.find((r) => r.id === id)?.unit_cost_cents;
    add("staging holds the proposed prices (items 21 and 22 +10 %)", cost(staging, 21) === 2310 && cost(staging, 22) === 2420, `${String(cost(staging, 21))}/${String(cost(staging, 22))}`);
    add("main does not have the proposed prices", cost(actual["inventory.items"] ?? [], 21) === 2100 && cost(actual["inventory.items"] ?? [], 22) === 2200);
  }

  // history: the peer's commits and the app's merge commit are on main; no sandbox is left
  for (const id of DB_IDS) {
    const db = new DoltLiteInstance(files[id], doltliteAdapter, { branch: "main" });
    try {
      const branches = ((await db.query("SELECT name FROM dolt_branches ORDER BY name")) as { name: string }[]).map((r) => r.name);
      const allowed = ["main", ...(options.allowedBranches?.[id] ?? [])].sort();
      add(`${id}: only ${allowed.join(", ")} remain (no ws- branch)`, JSON.stringify(branches) === JSON.stringify(allowed), branches.join(","));
      const log = (await db.query("SELECT committer, message FROM dolt_log")) as { committer: string; message: string }[];
      add(`${id}: main holds the peer's commit(s) and the app's merge commit`, log.some((r) => r.committer === "Peer") && log.some((r) => /^Merge ws-.* into main/.test(r.message)), `${log.length} commits`);
    } finally {
      await db.close();
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}
