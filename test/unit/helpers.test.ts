import { describe, it, expect } from "../support/t.js";
import { LibraryError } from "../../src/errors.js";
import { assertNonNegativeInt, isCommitHash, isOnlyTrivia, quoteIdent, remainderAfter, skipTrivia } from "../../src/internal/sql.js";
import { integerToResult, normalizeInteger, normalizeRow, toJsonValue } from "../../src/internal/json.js";
import {
  DEFAULT_SANDBOX_PREFIX, GENERATED_SANDBOX_NAME, branchNameViolation, generateSandboxName, isValidSandboxName, resolveSandboxName, validatePrefix
} from "../../src/internal/naming.js";

describe("sql helpers", () => {
  it("quoteIdent quotes, doubles embedded quotes, keeps unicode", () => {
    expect(quoteIdent("users")).toBe('"users"');
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
    expect(quoteIdent('""')).toBe('""""""');
    expect(quoteIdent("tabelle_ü_日本")).toBe('"tabelle_ü_日本"');
    expect(quoteIdent("dolt_diff_" + "a b")).toBe('"dolt_diff_a b"');
  });

  it("quoteIdent refuses empty names and NUL", () => {
    expect(() => quoteIdent("")).toThrow();
    expect(() => quoteIdent("a\0b")).toThrow();
    expect(() => quoteIdent(5 as unknown as string)).toThrow();
    try { quoteIdent(""); } catch (e) { expect((e as LibraryError).code).toBe("INVALID_ARGUMENT"); }
  });

  it("isCommitHash accepts only 40 lowercase hex characters", () => {
    expect(isCommitHash("0540a8df044130882f189a3e6f4f8c1d150db079")).toBe(true);
    expect(isCommitHash("0540A8DF044130882f189a3e6f4f8c1d150db079")).toBe(false);
    expect(isCommitHash("0540a8df")).toBe(false);
    expect(isCommitHash(0)).toBe(false);
    expect(isCommitHash("g540a8df044130882f189a3e6f4f8c1d150db079")).toBe(false);
  });

  it("assertNonNegativeInt validates numeric pragma values", () => {
    expect(assertNonNegativeInt(0, "x")).toBe(0);
    expect(assertNonNegativeInt(5000, "x")).toBe(5000);
    for (const bad of [-1, 1.5, NaN, Infinity, "5", null, 2 ** 60]) expect(() => assertNonNegativeInt(bad, "x")).toThrow();
  });

  const counting: [string, string, boolean][] = [
    ["single statement", "SELECT 1", true],
    ["trailing semicolon", "SELECT 1;", true],
    ["trailing semicolons and spaces", "SELECT 1;  ;  ", true],
    ["trailing line comment", "SELECT 1; -- done", true],
    ["trailing block comment", "SELECT 1; /* done */", true],
    ["unterminated block comment", "SELECT 1; /* done", true],
    ["leading comments", "/* c */ -- x\n SELECT 1", true],
    ["two statements", "SELECT 1; SELECT 2", false],
    ["two statements with comments between", "SELECT 1; /* x */ SELECT 2", false],
    ["semicolon inside a string literal", "SELECT 'a;b'", true],
    ["semicolon inside a string literal then another statement", "SELECT 'a;b'; SELECT 2", false],
    ["trigger body is one statement", "CREATE TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET v='a'; SELECT 1; END;", true],
    ["trigger then another statement", "CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END; SELECT 2", false]
  ];
  for (const [label, sql, single] of counting) {
    // sourceSQL as the driver reports it: one statement (a trigger body counts as one), including its terminating ';'
    const sourceSQL = sourceOf(sql);
    it(`statement counting: ${label}`, () => {
      expect(isOnlyTrivia(remainderAfter(sql, sourceSQL))).toBe(single);
    });
  }

  it("skipTrivia can stop at semicolons", () => {
    expect(skipTrivia("  ; x", 0, true)).toBe(4);
    expect(skipTrivia("  ; x", 0, false)).toBe(2);
    expect(skipTrivia("-- only a comment", 0)).toBe(17);
    expect(skipTrivia("x", 0)).toBe(0);
  });

  it("remainderAfter finds the statement text after leading comments", () => {
    expect(remainderAfter("/* c */ SELECT 1; SELECT 2", "SELECT 1;")).toBe(" SELECT 2");
  });
});

/** Emulates sqlite3_sql for the test inputs: up to the end of the first statement, trigger bodies included. */
function sourceOf(sql: string): string {
  const upper = sql.toUpperCase();
  if (upper.includes("CREATE TRIGGER")) {
    const end = upper.indexOf("END;");
    return sql.slice(0, end + 4);
  }
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "'") inString = !inString;
    if (sql[i] === ";" && !inString) return sql.slice(0, i + 1);
  }
  return sql;
}

describe("json encoding (D31)", () => {
  it("encodes bigint as decimal string and Uint8Array as $base64, recursively", () => {
    const value = { a: 9007199254740993n, b: new Uint8Array([0, 1, 255]), c: [1n, { d: new Uint8Array() }], e: null, f: true, g: "x", h: 1.5 };
    const json = toJsonValue(value);
    expect(json).toEqual({ a: "9007199254740993", b: { $base64: "AAH/" }, c: ["1", { d: { $base64: "" } }], e: null, f: true, g: "x", h: 1.5 });
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  it("respects the byte range of a Uint8Array view", () => {
    const buf = new Uint8Array([9, 1, 2, 9]);
    expect(toJsonValue(buf.subarray(1, 3))).toEqual({ $base64: "AQI=" });
  });

  it("leaves other values unchanged", () => {
    expect(toJsonValue(null)).toBe(null);
    expect(toJsonValue(undefined)).toBe(undefined);
    expect(toJsonValue("s")).toBe("s");
    const d = new Date(0);
    expect(toJsonValue(d)).toBe(d);
  });

  it("normalizes integers: safe bigints become numbers, large ones stay bigint", () => {
    expect(normalizeInteger(5n)).toBe(5);
    expect(normalizeInteger(-5n)).toBe(-5);
    expect(normalizeInteger(9007199254740991n)).toBe(9007199254740991);
    expect(normalizeInteger(9007199254740992n)).toBe(9007199254740992n);
    expect(normalizeInteger(-9007199254740992n)).toBe(-9007199254740992n);
    expect(normalizeInteger("x")).toBe("x");
    expect(normalizeRow({ a: 1n, b: 2n ** 60n, c: "s", d: null })).toEqual({ a: 1, b: 2n ** 60n, c: "s", d: null });
    expect(normalizeRow(null)).toBe(null);
    expect(normalizeRow(5)).toBe(5);
  });

  it("integerToResult gives numbers when safe and decimal strings otherwise", () => {
    expect(integerToResult(7)).toBe(7);
    expect(integerToResult(7n)).toBe(7);
    expect(integerToResult(2n ** 62n)).toBe("4611686018427387904");
  });
});

describe("naming", () => {
  it("generates <prefix>[a-z0-9]{8}, never 40 hex characters", () => {
    for (let i = 0; i < 200; i++) {
      const name = generateSandboxName("ws-");
      expect(/^ws-[a-z0-9]{8}$/.test(name)).toBe(true);
      expect(branchNameViolation(name)).toBeUndefined();
    }
    const hexPrefix = "a".repeat(32);
    for (let i = 0; i < 50; i++) expect(/^[0-9a-f]{40}$/.test(generateSandboxName(hexPrefix))).toBe(false);
  });

  it("uses a custom name verbatim when it starts with the prefix", () => {
    expect(resolveSandboxName({ sandboxBranchName: "ws-mine" })).toEqual({ prefix: "ws-", name: "ws-mine" });
    expect(resolveSandboxName({ sandboxBranchName: "agent/one", sandboxPrefix: "agent/" })).toEqual({ prefix: "agent/", name: "agent/one" });
  });

  it("refuses a custom name without the prefix with INVALID_SANDBOX_NAME", () => {
    expect(() => resolveSandboxName({ sandboxBranchName: "mine" })).toThrow();
    try { resolveSandboxName({ sandboxBranchName: "mine" }); } catch (e) { expect((e as LibraryError).code).toBe("INVALID_SANDBOX_NAME"); }
    try { resolveSandboxName({ sandboxBranchName: "ws-x", sandboxPrefix: "other-" }); } catch (e) { expect((e as LibraryError).code).toBe("INVALID_SANDBOX_NAME"); }
  });

  it("GENERATED_SANDBOX_NAME describes what the generator makes with the default prefix, and only that", () => {
    for (let i = 0; i < 1000; i++) {
      const name = resolveSandboxName({}).name;
      expect(GENERATED_SANDBOX_NAME.test(name), name).toBe(true);
      expect(isValidSandboxName(name)).toBe(true);
    }
    expect(GENERATED_SANDBOX_NAME.flags).toBe(""); // no g or y: test() must not remember a position
    for (const other of ["ws-mine", "ws-abcdefg", "ws-abcdefghi", "ws-ABCDEFGH", "xws-abcdefgh", "ws-abcdefgh\n", "agent/abcdefgh"]) {
      expect(GENERATED_SANDBOX_NAME.test(other), JSON.stringify(other)).toBe(false);
    }
  });

  const sandboxNames: [name: string, prefix: string | undefined, valid: boolean][] = [
    ["ws-mine", undefined, true], ["ws-k3f9a2xq", undefined, true], ["ws-feature/x@y", undefined, true], ["ws-", undefined, true],
    ["agent/one", "agent/", true], ["ws-mine", "ws-", true],
    ["mine", undefined, false], ["", undefined, false], ["WS-mine", undefined, false], ["ws-a b", undefined, false], ["ws-a..b", undefined, false],
    ["ws-a.lock", undefined, false], ["ws-a.", undefined, false], ["ws-a/", undefined, false], ["ws-a/.b", undefined, false], ["ws-a:b", undefined, false],
    ["ws-a@{b", undefined, false], ["ws-mine", "agent/", false],
    // a prefix no branch name can start with
    ["ws-mine", "", false], ["a b-x", "a b-", false],
    // refused by DoltLite only when a file is attached, not by these rules
    ["ws-é", undefined, true], ["ws-a//b", undefined, true]
  ];
  for (const [name, prefix, valid] of sandboxNames) {
    it(`isValidSandboxName agrees with resolveSandboxName: ${JSON.stringify(name)} with prefix ${JSON.stringify(prefix)}`, () => {
      expect(isValidSandboxName(name, prefix)).toBe(valid);
      const resolve = () => resolveSandboxName({ sandboxBranchName: name, sandboxPrefix: prefix });
      if (valid) expect(resolve().name).toBe(name);
      else expect(resolve).toThrow(LibraryError);
    });
  }

  it("isValidSandboxName answers false, and never throws, for what is not a string", () => {
    const hostile = { startsWith: () => true, toString: () => { throw new Error("no"); } };
    for (const bad of [undefined, null, 5, {}, ["ws-a"], new String("ws-a"), Symbol("ws-a"), hostile]) {
      expect(isValidSandboxName(bad as unknown as string)).toBe(false);
    }
    for (const badPrefix of [5, {}, Symbol("ws-"), hostile]) expect(isValidSandboxName("ws-a", badPrefix as unknown as string)).toBe(false);
  });

  it("generates a name when none is given and defaults the prefix", () => {
    const r = resolveSandboxName({});
    expect(r.prefix).toBe(DEFAULT_SANDBOX_PREFIX);
    expect(r.name.startsWith("ws-")).toBe(true);
  });

  it("validates the prefix", () => {
    expect(validatePrefix("ws-")).toBe("ws-");
    expect(validatePrefix("a_b-")).toBe("a_b-");
    for (const bad of ["", "has space-", "a..b", "/lead", "x:"]) expect(() => validatePrefix(bad)).toThrow();
    expect(() => validatePrefix(5 as unknown as string)).toThrow();
  });

  const violations: [string, boolean][] = [
    ["", true], ["HEAD", true], ["head", true], ["WORKING", true], ["STAGED", true], ["-", true], ["@", true],
    ["a".repeat(40), true], ["0123456789abcdef0123456789ABCDEF01234567", true], ["/x", true], ["x/", true], ["x.", true],
    ["a/.b", true], [".a", true], ["a.lock", true], ["a/b.lock/c", true], ["a b", true], ["a\tb", true], ["a\x7fb", true],
    ["a:b", true], ["a?b", true], ["a[b", true], ["a\\b", true], ["a^b", true], ["a~b", true], ["a*b", true], ["a..b", true],
    ["a@{b", true],
    ["ws-ok", false], ["ws-feature/x@y", false], ["a.b", false], ["a-b_c", false], ["ws-" + "a".repeat(39), false], ["日本", false]
  ];
  for (const [name, bad] of violations) {
    it(`branch name rules: ${JSON.stringify(name)} is ${bad ? "rejected" : "accepted"}`, () => {
      expect(branchNameViolation(name) !== undefined).toBe(bad);
    });
  }
});
