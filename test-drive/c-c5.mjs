// C5 child: wide and heavy data. args: kind(blob|text|cols|tables) size
import crypto from "node:crypto";
import { L, tempDir, raw, commitOn, assert, same, checkFile } from "./lib.mjs";
import { ms, size, peakMb, out, sha } from "./c-lib.mjs";
const kind = process.argv[2], S = Number(process.argv[3]), brk = process.env.BREAK;
const file = `${tempDir("c5")}/w.db`, t = {};
const quote = (i) => `c${i}`;
const blob = () => crypto.randomBytes(S * 1048576), text = () => crypto.randomBytes(S * 512).toString("hex"); // S MB blob, S KB text
let schema = "CREATE TABLE other(id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO other VALUES(1,0),(2,0);";
let tables = ["r"], cols = ["val"];
if (kind === "blob") schema += "CREATE TABLE r(id INTEGER PRIMARY KEY, val BLOB, tag TEXT);";
if (kind === "text") schema += "CREATE TABLE r(id INTEGER PRIMARY KEY, val TEXT, tag TEXT);";
if (kind === "cols") { cols = Array.from({ length: S }, (_, i) => quote(i)); schema += `CREATE TABLE r(id INTEGER PRIMARY KEY, tag TEXT, ${cols.map((c) => `${c} TEXT`).join(",")});`; }
if (kind === "tables") { tables = Array.from({ length: S }, (_, i) => `t${i}`); schema += tables.map((n) => `CREATE TABLE ${n}(id INTEGER PRIMARY KEY, val TEXT, tag TEXT);`).join(""); }
await ms(t, "create", () => L.createDatabase(file, { schema }));
const ws = new L.Workspace({ defaultSourceBranch: "main" });
await ms(t, "attach", () => ws.attachInstance("d", file));
const make = (tag, k, i) => kind === "blob" ? blob() : kind === "text" ? text() : `${tag}-${k}-${i}-${crypto.randomBytes(8).toString("hex")}`;
const expect = new Map(); // "table/id/col" -> hash
const insert = async (id) => { for (const tb of tables) { const vals = cols.map((c, i) => make("v", tb, i)); await ws.executeInstance("d", `INSERT INTO ${tb}(id, tag, ${cols.join(",")}) VALUES (${"?,".repeat(cols.length + 1)}?)`, [id, "mine", ...vals]); cols.forEach((c, i) => expect.set(`${tb}/${id}/${c}`, sha(vals[i]))); } };
const rowsN = kind === "cols" ? 1000 : kind === "text" ? 20 : kind === "blob" ? 2 : 3;
await ms(t, "insert", async () => { for (let id = 1; id <= rowsN; id++) await insert(id); });
await ms(t, "save", () => ws.saveWork("insert"));
commitOn(file, "main", "UPDATE other SET v=1 WHERE id=1");
assert((await ms(t, "preview", () => ws.previewMerge())).clean, "clean");
await ms(t, "merge", () => ws.mergeBack());
const check = (label) => { const bad = []; for (const tb of tables) for (const row of raw(file, `SELECT * FROM ${tb}`)) for (const c of cols) { const want = expect.get(`${tb}/${row.id}/${c}`); if (sha(row[c]) !== want) bad.push(`${tb}/${row.id}/${c}`); } same(bad.slice(0, 5), [], label); same(tables.reduce((n, tb) => n + raw(file, `SELECT count(*) n FROM ${tb}`)[0].n, 0), tables.length * rowsN, label + " count"); };
if (brk) expect.set(`${tables[0]}/1/${cols[0]}`, "x");
check("after first merge");
const fileAfterInsert = size(file);
// small edit of a heavy row: how much does the file grow?
await ms(t, "editTag", () => ws.executeInstance("d", `UPDATE ${tables[0]} SET tag='touched' WHERE id=1`));
await ms(t, "save2", () => ws.saveWork("tag"));
await ms(t, "merge2", () => ws.mergeBack());
const fileAfterTag = size(file);
// conflicting heavy value: peer and sandbox both replace it
const mine = make("mine", 0, 0), theirs = make("peer", 0, 0);
await ws.syncFromSource();
await ws.executeInstance("d", `UPDATE ${tables[0]} SET ${cols[0]}=? WHERE id=1`, [mine]);
await ms(t, "save3", () => ws.saveWork("mine"));
{ const p = new L.DoltLiteInstance(file, L.doltliteAdapter, { branch: "main" }); await p.execute(`UPDATE ${tables[0]} SET ${cols[0]}=? WHERE id=1`, [theirs]); await p.add(); await p.commit("peer"); await p.close(); }
const before = raw(file, "SELECT dolt_hashof('main') h")[0].h;
const d = await ms(t, "diffRows", () => ws.diff({ includeRows: true, limit: 5 }));
const pv = await ms(t, "previewRows", () => ws.previewMerge({ includeRows: true, rowLimit: 5 }));
assert(!pv.clean, "conflict expected");
const rc = await ms(t, "readConflicts", () => L.readConflicts(ws, pv));
const dec = kind === "blob" ? Buffer.from(rc[0].source[cols[0]].$base64, "base64") : rc[0].source[cols[0]];
same(sha(dec), sha(theirs), "readConflicts source value byte for byte");
await ms(t, "mergePlanSandbox", () => ws.mergeBack({ resolutions: { d: { default: "sandbox" } } }));
expect.set(`${tables[0]}/1/${cols[0]}`, sha(mine)); check("after conflicting merge");
await ms(t, "compareRows", () => L.compareRevisions(file, before, "main", { includeRows: true, limit: 5 }));
await ms(t, "destroy", () => ws.destroy({ discard: true }));
same(checkFile(file), [], "I1 I2");
const end = size(file); await ms(t, "compact", () => L.compactDatabase(file)); check("after compact");
out({ kind, S, rows: rowsN * tables.length, t, fileMb: { afterInsert: fileAfterInsert, afterTagEdit: fileAfterTag, end, compacted: size(file) }, diffJsonMb: Math.round(JSON.stringify(d).length / 104857.6) / 10, peakRssMb: peakMb() });
