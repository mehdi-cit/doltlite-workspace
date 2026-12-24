// mergeBack and previewMerge: configure the merge engine (spec 6.3). The merge runs on a connection on the source branch.
import { LibraryError } from "../errors.js";
import { MAX_BUSY_TIMEOUT_MS, assertNonNegativeInt } from "../internal/sql.js";
import { checkOptionNames } from "../internal/options.js";
import type { FailureHook } from "../internal/test-hooks.js";
import type { DoltLiteInstance } from "../instance.js";
import type { InstanceOutcome, MergeBackOptions, MergePreview } from "../types.js";
import { runMerge } from "./merge-engine.js";

export const DEFAULT_ROW_LIMIT = 100;

export interface PreviewOptions { includeRows?: boolean; rowLimit?: number }

export function previewSettings(options: PreviewOptions | undefined): { includeRows: boolean; rowLimit: number } {
  checkOptionNames(options, ["includeRows", "rowLimit"]);
  const includeRows = options?.includeRows === true;
  const rowLimit = options?.rowLimit === undefined ? DEFAULT_ROW_LIMIT : assertNonNegativeInt(options.rowLimit, "rowLimit");
  return { includeRows, rowLimit };
}

export function checkMergeOptions(options: MergeBackOptions | undefined): void {
  checkOptionNames(options, ["force", "resolutions", "validate", "validateTimeoutMs"]);
  if (options?.validate !== undefined && typeof options.validate !== "function") throw new LibraryError("INVALID_ARGUMENT", "validate must be a function.");
  const ms = options?.validateTimeoutMs;
  if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_BUSY_TIMEOUT_MS)) {
    throw new LibraryError("INVALID_ARGUMENT", `validateTimeoutMs must be a whole number from 1 to ${MAX_BUSY_TIMEOUT_MS}.`); // setTimeout has the same upper limit
  }
}

/** Merge every sandbox into its source branch: all instances or none (D3). Returns one outcome per instance. */
export async function mergeBack(instances: DoltLiteInstance[], options: MergeBackOptions | undefined, hook?: FailureHook): Promise<InstanceOutcome[]> {
  checkMergeOptions(options);
  const { outcomes } = await runMerge(instances, {
    operation: "mergeBack", direction: "back", preview: false, force: options?.force === true, resolutions: options?.resolutions,
    includeRows: false, rowLimit: 0, hook, validate: options?.validate, validateTimeoutMs: options?.validateTimeoutMs
  });
  return outcomes;
}

/** The same pre-checks and prepare phase as mergeBack; always rolls back (D3a, D20). */
export async function previewMerge(instances: DoltLiteInstance[], options: PreviewOptions | undefined): Promise<MergePreview> {
  const { includeRows, rowLimit } = previewSettings(options);
  const result = await runMerge(instances, { operation: "previewMerge", direction: "back", preview: true, force: false, resolutions: undefined, includeRows, rowLimit });
  return result.preview as MergePreview;
}
