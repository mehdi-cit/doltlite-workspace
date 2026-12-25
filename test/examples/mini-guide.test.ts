// MINI-GUIDE.md ships in the package, so it must stay true. This file checks the names, codes and links it uses against the code,
// and type checks its TypeScript blocks against the sources (no dist/ needed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { brokenAnchors, codeBlocks } from "../support/guide-docs.js";
import * as lib from "../../src/index.js";
import * as mapper from "../../src/mapper/index.js";
import * as hints from "../../src/hints/index.js";
import * as isolated from "../../src/isolated/index.js";
import { LIBRARY_ERROR_CODES } from "../../src/errors.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const read = (name: string): string => fs.readFileSync(path.join(root, name), "utf8");
const guide = read("MINI-GUIDE.md");
const pkg = JSON.parse(read("package.json")) as { files: string[] };

const MODULES: Record<string, object> = {
  "doltlite-workspace": lib, "doltlite-workspace/mapper": mapper, "doltlite-workspace/hints": hints, "doltlite-workspace/isolated": isolated
};
const snippets = codeBlocks(guide, "ts");
const libraryImports = /^import\s*\{([^}]*)\}\s*from\s*"(doltlite-workspace[^"]*)";/gm;

/** Calls the text names in backticks that are not the library's: the reader's own functions, and SQL. */
const NOT_LIBRARY = new Set(["hook", "pragma_table_info"]);
/** The methods of the objects the guide calls something on, in backticks. */
const RECEIVERS: Record<string, readonly string[]> = {
  ws: Object.getOwnPropertyNames(lib.Workspace.prototype),
  instance: Object.getOwnPropertyNames(lib.DoltLiteInstance.prototype),
  ctx: ["ref", "nextInt", "existingKeys", "find"], // ReadContext and WriteContext, types only: the snippets type check them
  view: ["query"]
};

describe("MINI-GUIDE.md", () => {
  it("is shipped in the package", () => {
    expect(pkg.files).toContain("MINI-GUIDE.md");
  });

  it("imports only names that exist (types are checked by the type check below)", () => {
    let checked = 0;
    for (const [, list, from] of snippets.join("\n").matchAll(libraryImports)) {
      const module = MODULES[from as string];
      expect(module, `module ${from}`).toBeDefined();
      for (const name of (list as string).split(",").map((n) => n.trim()).filter((n) => n !== "" && !n.startsWith("type "))) {
        expect(Object.keys(module as object), `import { ${name} } from "${from}"`).toContain(name);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("names only error codes the library has, in its error table", () => {
    const table = guide.slice(guide.indexOf("## 17. Errors"), guide.indexOf("## 18."));
    const codes = table.split("\n").filter((l) => l.startsWith("| `") && !l.startsWith("| `code`"))
      .flatMap((l) => [...(l.split("|")[1] as string).matchAll(/`([A-Z_]+)`/g)].map((m) => m[1] as string));
    expect(codes.length).toBeGreaterThan(20);
    for (const code of codes) expect(LIBRARY_ERROR_CODES, `code ${code}`).toContain(code);
  });

  it("calls only methods and functions that exist", () => {
    for (const [, method] of guide.matchAll(/\bws\.(\w+)\(/g)) expect(RECEIVERS.ws, `ws.${method}()`).toContain(method);
    const exported = [...Object.keys(lib), ...Object.keys(mapper)];
    const methods = [...RECEIVERS.ws!, ...RECEIVERS.instance!, ...Object.getOwnPropertyNames(lib.LibraryError.prototype)];
    for (const [, receiver, name] of guide.matchAll(/`(?:(\w+)\.)?(\w+)\(/g)) {
      if (receiver !== undefined) expect(RECEIVERS[receiver], `\`${receiver}.${name}()\``).toContain(name);
      else if (!NOT_LIBRARY.has(name as string)) expect([...exported, ...methods], `\`${name}()\``).toContain(name);
    }
  });

  it("has no broken in-page link, and no file link that leaves the package (GUIDE.md neither)", () => {
    expect(brokenAnchors(guide)).toEqual([]);
    for (const file of [guide, read("GUIDE.md")]) {
      const links = [...file.matchAll(/\]\((?!#|https?:)([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1] as string);
      for (const link of links) expect(pkg.files, `link to ${link}`).toContain(link);
    }
  });
});

// ---- the TypeScript blocks -----------------------------------------------------------------------------------------------

/** What the guide's text introduces, or leaves to the reader, and a block uses without declaring it. */
const SHARED = `
type DbId = "products" | "customers" | "orders";
interface DbStatement { db: string; sql: string; params: unknown[] }
declare class Category { id: number; name: string; constructor(id: number, name: string); }
declare class Product {
  id: number | undefined; sku: string; name: string; categoryId: number; priceCents: number; stock: number; active: boolean;
  constructor(id: number | undefined, sku: string, name: string, categoryId: number, priceCents: number, stock: number, active: boolean);
}
declare class Customer { id: string; name: string; constructor(id: string, name: string); }
declare class OrderLine {
  lineNo: number; productId: number; product: Product | undefined; qty: number; unitPriceCents: number;
  constructor(lineNo: number, productId: number, product: Product | undefined, qty: number, unitPriceCents: number);
}
declare class Order {
  id: number; customerId: string; customer: Customer | undefined; status: string; placedOn: string; lines: OrderLine[];
  constructor(id: number, customerId: string, customer: Customer | undefined, status: string, placedOn: string);
}
declare const ws: Workspace;
declare const COMMITTER: { name: string; email: string };
declare const SCHEMAS: Record<string, string>;
declare const dataDir: string;
declare const file: string;
declare const record: { sandboxBranchName: string; databases: string[] };
declare function fileOf(id: string): string;
declare const validate: MergeValidator;
declare const conflicts: RowConflict[];
declare const decisions: ConflictDecision[];
declare const catalog: Mapping;
declare const ordersDesk: Mapping;
declare const known: RowTarget[];
declare const snapshot: import("doltlite-workspace/mapper").Snapshot;
declare const roots: Record<string, unknown[]>;
declare const rowsBySource: { orders: Row[] };
declare function runBatches(ws: Workspace, statements: readonly DbStatement[]): Promise<void>;
declare function buildValidator(loaded: readonly DbId[]): MergeValidator;
`;

/**
 * Blocks that are not whole statements and cannot compile as written: found by a text they contain, and checked inside the given
 * frame. The test fails when one of them is no longer in the guide.
 */
const FRAGMENTS = [
  {
    contains: 'ctx.existingKeys("customers", "customers")',
    reason: "one property of an entity definition",
    frame: (code: string) => `const entity: import("doltlite-workspace/mapper").EntityDef<Customer> = {\nsource: "customers", key: ["id"],\n${code}\n};`
  },
  {
    contains: "export type ConflictDecision =",
    reason: "a repeat of a library type: it must be the same type",
    frame: (code: string) => `${code.replace("export type", "type")}
const same = (a: ConflictDecision, b: import("doltlite-workspace").ConflictDecision): [import("doltlite-workspace").ConflictDecision, ConflictDecision] => [a, b];`
  }
];

/** One module per block: the imports of section 2, the block's own imports, the shared names, and the block as a function body. */
function moduleFor(code: string, mainImports: string): string {
  const fragment = FRAGMENTS.find((f) => code.includes(f.contains));
  const imports = code.match(/^import[\s\S]*?from\s*"[^"]+";.*$/gm) ?? [];
  const body = imports.reduce((rest, i) => rest.replace(i, ""), code);
  const own = code === mainImports ? "" : mainImports;
  return `${own}\n${imports.join("\n")}\n${SHARED}\nexport async function snippet(): Promise<unknown> {\n${fragment ? fragment.frame(body) : body}\nreturn;\n}\n`;
}

describe("MINI-GUIDE.md code", () => {
  it("still has the blocks that are checked inside a frame", () => {
    for (const f of FRAGMENTS) expect(snippets.filter((s) => s.includes(f.contains)), `${f.contains} (${f.reason})`).toHaveLength(1);
  });

  it("type checks against the sources", () => {
    const mainImports = snippets.find((s) => s.includes('from "doltlite-workspace";'));
    expect(mainImports).toBeDefined();
    expect(snippets.length).toBeGreaterThan(20);
    const dir = makeTempDir("dlw-miniguide-");
    const slashed = (p: string): string => p.split(path.sep).join("/");
    fs.writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }');
    fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
      extends: slashed(path.join(root, "tsconfig.json")), // strictness and the paths that resolve the package to src/
      compilerOptions: { types: ["node"], typeRoots: [slashed(path.join(root, "node_modules", "@types"))] },
      include: ["*.ts"]
    }));
    // the file name says which block an error is in: blocks are numbered from 1 in the order of the guide
    snippets.forEach((code, i) => fs.writeFileSync(path.join(dir, `block-${String(i + 1).padStart(2, "0")}.ts`), moduleFor(code, mainImports as string)));
    const tsc = spawnSync(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", dir, "--pretty", "false"], { cwd: dir, encoding: "utf8" });
    expect(`${tsc.stdout}${tsc.stderr}`.trim()).toBe("");
    expect(tsc.status).toBe(0);
  }, 30_000);
});
