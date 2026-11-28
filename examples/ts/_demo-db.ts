// Shared helpers for the TypeScript examples (not an example itself). Creates two small DoltLite databases in a temp folder,
// and lets a "peer" change a source branch directly, the way a teammate or another process would. All data is made up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "@dolthub/doltlite";

export interface Demo {
  dir: string;
  catalog: string;
  billing: string;
  /** Call when you are done, after every workspace is destroyed. */
  cleanup(): void;
}

/** Two databases, each with one commit on `main`. */
export function createDemo(dir: string = fs.mkdtempSync(path.join(os.tmpdir(), "dlw-example-"))): Demo {
  const make = (name: string, sql: string): string => {
    const file = path.join(dir, name);
    const db = new DatabaseSync(file);
    db.exec(sql);
    db.prepare("SELECT dolt_commit('-Am', ?)").get("initial data");
    db.close();
    return file;
  };
  const catalog = make(
    "catalog.db",
    `CREATE TABLE products(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL);
     INSERT INTO products VALUES (1, 'Anvil', 1000), (2, 'Rope', 250), (3, 'Lamp', 1800);`
  );
  const billing = make(
    "billing.db",
    `CREATE TABLE invoices(id INTEGER PRIMARY KEY, customer TEXT NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL);
     INSERT INTO invoices VALUES (1, 'cust-1', 1000, 'draft'), (2, 'cust-2', 250, 'sent');`
  );
  return { dir, catalog, billing, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

/** Someone else commits straight to a branch of a database (for example the source branch while your workspace is running). */
export function peerCommit(file: string, branch: string, sql: string, message: string): void {
  const db = new DatabaseSync(`${file}@${branch}`);
  try {
    db.exec(sql);
    db.prepare("SELECT dolt_commit('-Am', ?)").get(message);
  } finally {
    db.close();
  }
}
