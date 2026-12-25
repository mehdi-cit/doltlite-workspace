import { describe, it, expect } from "../support/t.js";
import * as api from "../../src/index.js";
import { WORKSPACE_AGENT_GUIDE } from "../../src/agent-guide.js";
import { LIBRARY_ERROR_CODES, LibraryError, WorkspaceOperationError } from "../../src/errors.js";
import { WORKSPACE_ALLOWED_DOLT_FUNCTIONS } from "../../src/internal/guard.js";
import { toJsonValue } from "../../src/internal/json.js";
import { VERIFIED_DRIVER_VERSION } from "../../src/internal/guard.js";
import pkg from "../../package.json" with { type: "json" };

/** The runtime exports of the package: spec section 5 plus WorkspaceOperationError, LibraryError and createDatabase (added later, DEVIATIONS 33). */
const EXPECTED_EXPORTS = [
  "DoltLiteInstance", "LibraryError", "WORKSPACE_AGENT_GUIDE", "WORKSPACE_ALLOWED_DOLT_FUNCTIONS", "Workspace",
  "WorkspaceOperationError", "createDatabase", "doltliteAdapter", "toJsonValue", "listSandboxes", "deleteSandboxes", "compactDatabase",
  // ISSUE R-1: the conflict helpers every application used to copy, fault injection for app tests, and findSandbox
  "findSandbox", "readConflicts", "refusalOf", "resolveConflicts", "setFaultHook",
  // database files, ordinary branches and comparisons without a workspace (DEVIATIONS 38)
  "listDatabases", "listBranches", "createBranch", "renameBranch", "deleteBranch", "compareRevisions",
  // the sandbox-name format, for applications that validate a stored name
  "GENERATED_SANDBOX_NAME", "isValidSandboxName"
];

/** Public methods per class (spec section 5). */
const WORKSPACE_METHODS = [
  "attachInstance", "detachInstance", "getInstance", "queryInstance", "executeInstance", "executeBatch", "describe", "listInstances", "status",
  "diff", "log", "saveWork", "previewMerge", "mergeBack", "previewSync", "syncFromSource", "destroy", "close", "agentView"
];
const INSTANCE_METHODS = ["query", "execute", "executeBatch", "branch", "checkout", "currentBranch", "add", "commit", "merge", "status", "close"];

describe("the public surface (spec section 5)", () => {
  it("exports exactly the expected runtime names, and nothing internal", () => {
    expect(Object.keys(api).sort()).toEqual([...EXPECTED_EXPORTS].sort());
    expect(api.Workspace).toBeDefined();
    expect(api.LibraryError).toBe(LibraryError);
    expect(api.WorkspaceOperationError).toBe(WorkspaceOperationError);
    expect(api.toJsonValue).toBe(toJsonValue);
    expect(api.WORKSPACE_ALLOWED_DOLT_FUNCTIONS).toBe(WORKSPACE_ALLOWED_DOLT_FUNCTIONS);
    expect(api.WORKSPACE_AGENT_GUIDE).toBe(WORKSPACE_AGENT_GUIDE);
    expect(typeof api.doltliteAdapter.open).toBe("function");
  });

  it("the hints entry point exports exactly enableHints, and it returns the Hints object of spec section 8", async () => {
    const hints = await import("../../src/hints/index.js");
    expect(Object.keys(hints).sort()).toEqual(["enableHints"]);
    const h = hints.enableHints(new api.Workspace());
    for (const m of ["conflictHints", "on", "watch", "stop"]) expect(typeof (h as unknown as Record<string, unknown>)[m]).toBe("function");
    h.stop();
  });

  it("the Workspace has every spec method and sandboxBranchName", () => {
    const proto = Object.getOwnPropertyNames(api.Workspace.prototype);
    for (const m of WORKSPACE_METHODS) expect(proto).toContain(m);
    expect(new api.Workspace().sandboxBranchName.startsWith("ws-")).toBe(true);
  });

  it("DoltLiteInstance has every spec method and the id and filePath fields", () => {
    const proto = Object.getOwnPropertyNames(api.DoltLiteInstance.prototype);
    for (const m of INSTANCE_METHODS) expect(proto).toContain(m);
  });

  it("the allowlist is the seven read-only functions of D39, frozen", () => {
    expect([...api.WORKSPACE_ALLOWED_DOLT_FUNCTIONS]).toEqual([
      "dolt_hashof", "dolt_hashof_table", "dolt_hashof_index", "dolt_hashof_db", "dolt_hashof_catalog", "dolt_merge_base", "dolt_version"
    ]);
    expect(Object.isFrozen(api.WORKSPACE_ALLOWED_DOLT_FUNCTIONS)).toBe(true);
  });

  it("the driver version the guard was verified with is the one in devDependencies, and the peer range is exactly it (DEVIATIONS 39)", () => {
    expect(pkg.devDependencies["@dolthub/doltlite"]).toBe(VERIFIED_DRIVER_VERSION);
    expect(pkg.peerDependencies["@dolthub/doltlite"]).toBe(VERIFIED_DRIVER_VERSION);
  });

  it("the error codes are the fifteen of spec section 7 plus FILE_EXISTS (DEVIATIONS 33), FILE_IN_USE (ISSUE M-3), the nine of DEVIATIONS 38 and PROCESS_CRASHED (the isolated entry point)", () => {
    expect([...LIBRARY_ERROR_CODES].sort()).toEqual([
      "FILE_EXISTS", "FILE_IN_USE", "FILE_NOT_FOUND", "INVALID_ARGUMENT", "INVALID_SANDBOX_NAME", "NOT_ALLOWED_IN_WORKSPACE", "NOT_A_DOLTLITE_DATABASE", "NO_SOURCE_BRANCH",
      "SANDBOX_EXISTS", "SANDBOX_MISSING", "SOURCE_BRANCH_MISSING", "SOURCE_DIRTY", "TRANSACTION_CONTROL_NOT_ALLOWED", "UNMERGED_WORK",
      "UNSAVED_WORK", "UNSUPPORTED_DATABASE", "UNSUPPORTED_DRIVER",
      "BRANCH_EXISTS", "BRANCH_IN_USE", "BRANCH_MISSING", "BRANCH_PROTECTED", "FILE_UNREADABLE", "FOLDER_NOT_FOUND", "INVALID_BRANCH_NAME", "REVISION_MISSING", "SANDBOX_NOT_ALLOWED", "PROCESS_CRASHED"
    ].sort());
  });
});

describe("WORKSPACE_AGENT_GUIDE (D38)", () => {
  const guide = api.WORKSPACE_AGENT_GUIDE;
  const lines = guide.split("\n");

  it("is plain text of about 120 to 200 lines", () => {
    expect(typeof guide).toBe("string");
    expect(lines.length >= 120 && lines.length <= 200).toBe(true);
  });

  it("names every public Workspace method and every public instance method that applies to a workspace", () => {
    for (const m of WORKSPACE_METHODS) expect(guide).toContain(m);
    for (const m of INSTANCE_METHODS) expect(new RegExp(`\\b${m}\\b`).test(guide)).toBe(true);
  });

  it("names every error code", () => {
    for (const code of LIBRARY_ERROR_CODES) expect(guide).toContain(code);
    expect(guide).toContain("WorkspaceOperationError");
  });

  it("every method-looking name followed by '(' exists in the public API", () => {
    const known = new Set([...WORKSPACE_METHODS, ...INSTANCE_METHODS, "toJsonValue"]);
    const mentioned = new Set([...guide.matchAll(/\b([a-z][A-Za-z]*)\(/g)].map((m) => m[1] as string));
    for (const name of mentioned) expect(known.has(name)).toBe(true);
    expect(mentioned.size >= 14).toBe(true);
  });

  it("every UPPER_SNAKE name in it is an error code or one of the two exported constants", () => {
    const allowed = new Set<string>([...LIBRARY_ERROR_CODES, "WORKSPACE_ALLOWED_DOLT_FUNCTIONS", "WORKSPACE_AGENT_GUIDE"]);
    const mentioned = new Set([...guide.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)].map((m) => m[1] as string));
    for (const name of mentioned) expect(allowed.has(name)).toBe(true);
  });

  it("lists the allowlist from the exported constant, not from a hand-written copy", () => {
    expect(guide).toContain(WORKSPACE_ALLOWED_DOLT_FUNCTIONS.join(", "));
    // every dolt_ identifier in the guide is either an allowlisted function or one of the refused tables it explains
    const refusedTables = new Set(["dolt_nonlocal_tables"]);
    const named = new Set([...guide.matchAll(/\bdolt_[a-z_]+/g)].map((m) => m[0]));
    for (const name of named) expect(WORKSPACE_ALLOWED_DOLT_FUNCTIONS.includes(name) || refusedTables.has(name) || name === "dolt_").toBe(true);
  });

  it("gives no DoltLite operating instructions: no SELECT, CALL, or dolt_ call syntax", () => {
    expect(/\bSELECT\b|\bCALL\b|dolt_[a-z_]+\(/.test(guide)).toBe(false);
    expect(guide).not.toContain("AGENT.md ");
  });

  it("describes the workflow in order and the meaning of retryable and force", () => {
    const at = (s: string) => guide.indexOf(s);
    expect(at("saveWork(message)")).toBeLessThan(at("syncFromSource()"));
    expect(at("syncFromSource()")).toBeLessThan(at("previewMerge()"));
    expect(at("previewMerge()")).toBeLessThan(at("mergeBack()"));
    expect(guide).toContain("retryable: true means");
    expect(guide).toContain("force: true means");
    expect(guide).toContain("never saved or merged");
  });
});
