import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, afterEach } from "../support/t.js";
import { makeTempDir } from "../support/tmp.js";
import { dbError } from "../support/fake-driver.js";
import { LibraryError, WorkspaceOperationError, annotateError, failedOutcome, isRetryable } from "../../src/errors.js";
import { REGISTRY_FORMAT_VERSION, getRegistry, lockFiles, mutexFor, notify, subscribe } from "../../src/internal/registry.js";
import { canonicalizePath, openTarget } from "../../src/internal/paths.js";

describe("errors: retry classification", () => {
  it("SQLITE_BUSY and SQLITE_BUSY_SNAPSHOT are retryable", () => {
    expect(isRetryable(dbError(5, "database is locked"))).toBe(true);
    expect(isRetryable(dbError(517, "database is locked"))).toBe(true);
    expect(isRetryable(dbError(261, "x"))).toBe(true); // BUSY_RECOVERY extended code, low byte 5
  });

  it("the message texts are retryable even without a code", () => {
    expect(isRetryable(new Error("database is locked"))).toBe(true);
    expect(isRetryable(new Error("cannot commit: database is busy or branch HEAD changed. Please retry your transaction."))).toBe(true);
  });

  it("a branch deleted by a peer is reported as BUSY by DoltLite but is not retryable (DEVIATIONS 18)", () => {
    expect(isRetryable(dbError(5, "cannot write: branch 'ws-abc' no longer exists"))).toBe(false);
    expect(isRetryable(dbError(5, "database is locked"))).toBe(true);
  });

  it("other errors are not retryable", () => {
    expect(isRetryable(dbError(1, "SQL logic error"))).toBe(false);
    expect(isRetryable(dbError(6, "table locked"))).toBe(false);
    expect(isRetryable(new Error("something else"))).toBe(false);
    expect(isRetryable("database is locked")).toBe(false);
    expect(isRetryable(null)).toBe(false);
    expect(isRetryable(new LibraryError("UNSAVED_WORK", "database is locked"))).toBe(false);
  });

  it("annotateError attaches instanceId and retryable without touching the message", () => {
    const native = dbError(5, "database is locked");
    const out = annotateError(native, "crm");
    expect(out).toBe(native);
    expect(out.message).toBe("database is locked");
    expect(out.instanceId).toBe("crm");
    expect(out.retryable).toBe(true);
    const plain = annotateError("boom", "x");
    expect(plain.message).toBe("boom");
    expect(plain.retryable).toBe(false);
    expect(annotateError(new LibraryError("SANDBOX_EXISTS", "m"), "a").retryable).toBe(false);
  });

  it("LibraryError has a code, is not retryable, and optionally names the instance", () => {
    const e = new LibraryError("SOURCE_DIRTY", "dirty", "billing");
    expect(e.code).toBe("SOURCE_DIRTY");
    expect(e.retryable).toBe(false);
    expect(e.instanceId).toBe("billing");
    expect(e.name).toBe("LibraryError");
    expect(new LibraryError("SOURCE_DIRTY", "dirty").instanceId).toBeUndefined();
  });

  it("failedOutcome keeps the raw error as a hidden cause and stays JSON-serializable", () => {
    const native = dbError(5, "database is locked");
    const outcome = failedOutcome("crm", native, "while committing");
    expect(outcome).toEqual({ instanceId: "crm", status: "failed", detail: "while committing", error: { message: "database is locked", retryable: true } });
    expect((outcome as unknown as { cause: unknown }).cause).toBe(native);
    expect(JSON.parse(JSON.stringify(outcome))).toEqual(outcome);
    expect(failedOutcome("a", "str").error).toEqual({ message: "str", retryable: false });
    expect("detail" in failedOutcome("a", new Error("x"))).toBe(false);
  });

  it("WorkspaceOperationError is JSON-serializable apart from cause", () => {
    const outcomes = [failedOutcome("a", dbError(5, "database is locked")), { instanceId: "b", status: "succeeded" as const, commitHash: "0".repeat(40) }];
    const e = new WorkspaceOperationError("saveWork", "1 of 2 failed", outcomes);
    expect(e.name).toBe("WorkspaceOperationError");
    expect(e.operation).toBe("saveWork");
    expect(e.reports).toEqual([]);
    const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
    expect(json).toEqual({ name: "WorkspaceOperationError", message: "1 of 2 failed", operation: "saveWork", partial: true, outcomes: JSON.parse(JSON.stringify(outcomes)), reports: [], problems: [] });
    expect(e.partial).toBe(true); // one succeeded, one failed: the files are in different states
  });
});

describe("registry", () => {
  const KEY = Symbol.for("doltlite-workspace.registry");
  const g = globalThis as unknown as Record<symbol, unknown>;
  afterEach(() => { g[KEY] = getRegistrySafe(); });
  function getRegistrySafe() { return { formatVersion: REGISTRY_FORMAT_VERSION, mutexes: new Map(), listeners: new Map() }; }

  it("is stored on globalThis under Symbol.for('doltlite-workspace.registry') and shared", () => {
    const reg = getRegistry();
    expect(g[KEY]).toBe(reg);
    expect(reg.formatVersion).toBe(1);
    expect(getRegistry()).toBe(reg);
    expect(mutexFor("/a")).toBe(mutexFor("/a"));
    expect(mutexFor("/a")).not.toBe(mutexFor("/b"));
  });

  it("an incompatible formatVersion throws at first use", () => {
    g[KEY] = { formatVersion: 99, mutexes: new Map(), listeners: new Map() };
    expect(() => getRegistry()).toThrow("format version 99");
    expect(() => mutexFor("/a")).toThrow("format version 99");
  });

  it("lockFiles locks in sorted order and releases", async () => {
    const release = await lockFiles(["/z", "/a", "/a"]);
    expect(mutexFor("/a").isLocked).toBe(true);
    expect(mutexFor("/z").isLocked).toBe(true);
    release();
    expect(mutexFor("/a").isLocked).toBe(false);
  });

  it("notifies subscribers of a file, survives a throwing listener, and unsubscribes", () => {
    const seen: string[] = [];
    const off = subscribe("/f.db", (e) => seen.push(e.kind));
    const off2 = subscribe("/f.db", () => { throw new Error("listener bug"); });
    notify({ kind: "saved", filePath: "/f.db", branch: "ws-a" });
    notify({ kind: "merged", filePath: "/other.db", branch: "ws-a" });
    expect(seen).toEqual(["saved"]);
    off();
    off2();
    notify({ kind: "attached", filePath: "/f.db", branch: "ws-a" });
    expect(seen).toEqual(["saved"]);
  });
});

describe("paths", () => {
  it("canonicalizes through a symlink so both spellings share one mutex key", () => {
    const dir = makeTempDir();
    const real = path.join(dir, "real.db");
    fs.writeFileSync(real, "x");
    const link = path.join(dir, "link.db");
    let linked = true;
    try { fs.symlinkSync(real, link); } catch { linked = false; } // symlinks may need a privilege on Windows
    expect(canonicalizePath(real)).toBe(fs.realpathSync.native(real));
    if (linked) expect(canonicalizePath(link)).toBe(canonicalizePath(real));
  });

  it("resolves relative paths", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "rel.db"), "x");
    const rel = path.relative(process.cwd(), path.join(dir, "rel.db"));
    expect(canonicalizePath(rel)).toBe(fs.realpathSync.native(path.join(dir, "rel.db")));
  });

  const codeOf = (fn: () => unknown) => { try { fn(); return "none"; } catch (e) { return (e as LibraryError).code; } };

  it("refuses file: URIs with INVALID_ARGUMENT", () => {
    expect(codeOf(() => canonicalizePath("file:/tmp/x.db"))).toBe("INVALID_ARGUMENT");
    expect(codeOf(() => canonicalizePath("FILE:x.db?mode=ro"))).toBe("INVALID_ARGUMENT");
  });

  it("refuses :memory:, shared in-memory names and the empty temp database with UNSUPPORTED_DATABASE", () => {
    expect(codeOf(() => canonicalizePath(":memory:"))).toBe("UNSUPPORTED_DATABASE");
    expect(codeOf(() => canonicalizePath("file::memory:?cache=shared"))).toBe("UNSUPPORTED_DATABASE");
    expect(codeOf(() => canonicalizePath("file:mem1?mode=memory&cache=shared"))).toBe("UNSUPPORTED_DATABASE");
    expect(codeOf(() => canonicalizePath(""))).toBe("UNSUPPORTED_DATABASE");
  });

  it("refuses a missing file with FILE_NOT_FOUND and never creates it", () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "missing.db");
    expect(codeOf(() => canonicalizePath(missing))).toBe("FILE_NOT_FOUND");
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("refuses a directory and a non-string", () => {
    const dir = makeTempDir();
    expect(codeOf(() => canonicalizePath(dir))).toBe("INVALID_ARGUMENT");
    expect(codeOf(() => canonicalizePath(5 as unknown as string))).toBe("INVALID_ARGUMENT");
  });

  it("builds the open string from separate path and branch fields", () => {
    expect(openTarget("C:/a@b/x.db", "ws-feature/x@y")).toBe("C:/a@b/x.db@ws-feature/x@y");
  });
});
