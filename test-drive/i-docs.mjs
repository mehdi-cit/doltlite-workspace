// Helper of section I (tester T4): assembles code samples of README.md and MINI-GUIDE.md into one ES module, with
// "bridges" (state the guide assumes but does not show, marked BRIDGE in the output). Used by i.mjs (scenario I2).
import fs from "node:fs";
import path from "node:path";
import { here } from "./lib.mjs";

const REPO = path.resolve(here, "..");
/** The ts code blocks of a document, numbered in order (1-based), as in SCENARIOS/PLAN notes. */
export function tsBlocks(doc) {
  const lines = fs.readFileSync(path.join(REPO, `${doc}.md`), "utf8").split("\n");
  const out = []; let inb = false, lang = "", buf = [];
  for (const l of lines) {
    if (!inb && /^```(ts|sh|json|js)?\s*$/.test(l)) { inb = true; lang = l.slice(3).trim(); buf = []; continue; }
    if (inb && /^```\s*$/.test(l)) { inb = false; if (lang === "ts") out.push(buf.join("\n")); continue; }
    if (inb) buf.push(l);
  }
  return out;
}
/** Separates the import statements (single or multi-line) from the rest of a block. */
export function hoist(text) {
  const lines = text.split("\n"), imports = [], body = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^import\s/.test(lines[i])) {
      const stmt = [lines[i]];
      while (!/from\s+"[^"]+";\s*$/.test(lines[i]) && !/^import\s+"[^"]+";\s*$/.test(lines[i])) { i++; stmt.push(lines[i]); }
      imports.push(stmt.join("\n"));
    } else body.push(lines[i]);
  }
  return { imports, body: body.join("\n") };
}
const PRELUDE_IMPORTS = [`import { createRequire as __cr } from "node:module";`];
/** Builds the module: steps are {block: text, id} (a guide sample) or {bridge: code, label}. Imports are hoisted and deduplicated. */
export function assemble(prelude, steps) {
  const imports = new Set(PRELUDE_IMPORTS); const body = [prelude];
  for (const s of steps) {
    if (s.block !== undefined) {
      const h = hoist(s.block); h.imports.forEach((i) => imports.add(i));
      body.push(`// ---- guide sample ${s.id} ----`, h.body, `console.log("SAMPLE ${s.id} reached");`);
    } else {
      body.push(`// ---- BRIDGE ${s.label} ----`, s.bridge, `console.log("BRIDGE ${s.label} done");`);
    }
  }
  return [...imports].join("\n") + "\n" + body.join("\n") + "\n";
}
/** Prelude shared by the bridges: an independent driver connection for seeding and peers, and checks. */
export function preludeFor(fixture) {
  return `
const __FIX = ${JSON.stringify(fixture)};
const { DatabaseSync: __DB } = __cr(import.meta.url)("@dolthub/doltlite");
const __peer = (file, branch, sql) => { const d = new __DB(file + "@" + branch); try { d.exec("PRAGMA busy_timeout = 10000"); d.exec(sql); return d.prepare("SELECT dolt_commit('-Am', ?) AS h").get("peer").h; } finally { d.close(); } };
const __read = (file, branch, sql) => { const d = new __DB(file + "@" + branch, { readOnly: true }); try { return d.prepare(sql).all().map((r) => ({ ...r })); } finally { d.close(); } };
const __check = (cond, msg) => { if (!cond) throw new Error("BRIDGE CHECK FAILED: " + msg); console.log("BRIDGE CHECK ok: " + msg); };
const __SCHEMAS = {
  products: "CREATE TABLE categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE products(id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category_id INTEGER NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER NOT NULL, active INTEGER NOT NULL);",
  customers: "CREATE TABLE customers(id TEXT PRIMARY KEY, name TEXT NOT NULL, tier TEXT NOT NULL);",
  orders: "CREATE TABLE orders(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, status TEXT NOT NULL, placed_on TEXT NOT NULL); CREATE TABLE order_lines(order_id INTEGER NOT NULL, line_no INTEGER NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL, PRIMARY KEY(order_id, line_no));",
  invoices: "CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer_id TEXT NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL);"
};
const __SEED_PRODUCTS = "INSERT INTO categories(id,name) VALUES (1,'Tools'),(2,'Garden'); INSERT INTO products(id,sku,name,category_id,price_cents,stock,active) VALUES (1,'SKU-0001','Hammer',1,1000,20,1),(2,'SKU-0002','Saw',1,1200,5,1),(3,'SKU-0003','Drill',1,4000,3,1),(4,'SKU-0004','Rake',2,800,8,1),(5,'SKU-0005','Hose',2,1500,4,0),(6,'SKU-0006','Spade',2,900,6,1),(7,'SKU-0007','Level',1,1599,9,1),(8,'SKU-0008','Shears',2,700,11,1);";
const __SEED_CUSTOMERS = "INSERT INTO customers(id,name,tier) VALUES ('cust-0001','Ann','gold'),('cust-0002','Ben','std'),('cust-0003','Cy','std'),('cust-0004','Di','gold'),('cust-0005','Ed','std'),('cust-0006','Fay','std');";
const __SEED_ORDERS = "INSERT INTO orders(id,customer_id,status,placed_on) VALUES (1,'cust-0001','closed','2026-10-01'),(2,'cust-0002','open','2026-10-02'),(3,'cust-0003','closed','2026-10-03'),(4,'cust-0004','open','2026-10-04'),(5,'cust-0005','open','2026-10-05'); INSERT INTO order_lines(order_id,line_no,product_id,qty,unit_price_cents) VALUES (1,1,1,2,1000),(2,1,2,1,1200),(3,1,3,1,4000),(4,1,4,3,800),(5,1,6,1,900);";
`;
}
export { REPO, fs, path };
