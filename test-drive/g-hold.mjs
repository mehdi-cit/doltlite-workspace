// Holds the write lock of a database until killed.
import { DatabaseSync } from "./lib.mjs";
const d = new DatabaseSync(process.argv[2]);
d.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS held(x)");
console.log("held");
setTimeout(() => process.exit(0), 60_000);
