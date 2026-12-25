import { randomBytes } from "node:crypto";
import { LibraryError } from "../errors.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
export const DEFAULT_SANDBOX_PREFIX = "ws-";
/**
 * The names the library generates with the DEFAULT prefix: `ws-` and 8 characters from a-z0-9. It is not the rule for custom names
 * or for another `sandboxPrefix`: use `isValidSandboxName` to check a name.
 */
export const GENERATED_SANDBOX_NAME = /^ws-[a-z0-9]{8}$/;

/** A random id of 8 lowercase letters and digits (spec 14). */
function randomId(): string {
  const bytes = randomBytes(8);
  let id = "";
  for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
  return id;
}

/** Why DoltLite would reject `name` as a branch name (spec 4.2 list), or undefined if it would not. */
export function branchNameViolation(name: string): string | undefined {
  if (name.length === 0) return "empty name";
  if (["HEAD", "head", "WORKING", "STAGED", "-", "@"].includes(name)) return `reserved name ${name}`;
  if (/^[0-9a-fA-F]{40}$/.test(name)) return "40 hex characters";
  if (name.startsWith("/") || name.endsWith("/")) return "leading or trailing slash";
  if (name.endsWith(".")) return "trailing dot";
  for (const component of name.split("/")) {
    if (component.startsWith(".")) return "component starting with a dot";
    if (component.endsWith(".lock")) return "component ending in .lock";
  }
  for (const ch of name) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return "space or control character";
    if (":?[\\^~*".includes(ch)) return `forbidden character ${ch}`;
  }
  if (name.includes("..")) return "contains ..";
  if (name.includes("@{")) return "contains @{";
  return undefined;
}

/** Validate the prefix option. An empty prefix would make every branch look like a sandbox (hints), so it is refused. */
export function validatePrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new LibraryError("INVALID_ARGUMENT", "sandboxPrefix must be a non-empty string.");
  }
  const violation = branchNameViolation(prefix + "x");
  if (violation !== undefined) throw new LibraryError("INVALID_ARGUMENT", `sandboxPrefix "${prefix}" cannot start a branch name: ${violation}.`);
  return prefix;
}

/** Generate `<prefix><id>`. Never 40 hex characters and never a rule violation. */
export function generateSandboxName(prefix: string): string {
  for (;;) {
    const name = prefix + randomId();
    if (branchNameViolation(name) === undefined) return name;
  }
}

/**
 * The sandbox branch name of a workspace: a custom name is used verbatim but must start with the prefix (D17).
 * A name DoltLite refuses for a reason not listed here (it accepts ASCII only) is refused when the first file is attached.
 */
export function resolveSandboxName(options: { sandboxBranchName?: string | undefined; sandboxPrefix?: string | undefined }): {
  prefix: string;
  name: string;
} {
  const prefix = validatePrefix(options.sandboxPrefix ?? DEFAULT_SANDBOX_PREFIX);
  const custom = options.sandboxBranchName;
  if (custom === undefined) return { prefix, name: generateSandboxName(prefix) };
  if (typeof custom !== "string" || !custom.startsWith(prefix)) {
    throw new LibraryError("INVALID_SANDBOX_NAME", `The sandbox branch name "${String(custom)}" must start with the sandbox prefix "${prefix}".`);
  }
  const violation = branchNameViolation(custom);
  if (violation !== undefined) throw new LibraryError("INVALID_SANDBOX_NAME", `The sandbox branch name ${JSON.stringify(custom.slice(0, 60))} is not valid: ${violation}.`);
  return { prefix, name: custom };
}

/**
 * Whether `new Workspace({ sandboxBranchName: name, sandboxPrefix: prefix })` accepts the name. Never throws. DoltLite can still
 * refuse an accepted name at `attachInstance` (`INVALID_SANDBOX_NAME`), for example one with non-ASCII characters or with `//`.
 */
export function isValidSandboxName(name: string, prefix: string = DEFAULT_SANDBOX_PREFIX): boolean {
  if (typeof name !== "string") return false; // undefined would make resolveSandboxName generate a name
  try {
    resolveSandboxName({ sandboxBranchName: name, sandboxPrefix: prefix });
    return true;
  } catch {
    return false; // the refusal is the answer: the rules live in resolveSandboxName only
  }
}
