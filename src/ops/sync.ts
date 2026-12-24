// syncFromSource and previewSync: configure the merge engine (spec 6.4, D18). The merge runs on the sandbox connection.
import { checkOptionNames } from "../internal/options.js";
import { assertConflictRecords } from "./conflict-records.js";
import type { FailureHook } from "../internal/test-hooks.js";
import type { DoltLiteInstance } from "../instance.js";
import type { InstanceOutcome, MergePreview, SyncOptions } from "../types.js";
import { runMerge } from "./merge-engine.js";
import { previewSettings, type PreviewOptions } from "./merge-back.js";

/**
 * Merge every instance's source branch into its sandbox, all instances or none. Roles are reversed compared with mergeBack:
 * the sandbox is "ours", the source is "theirs", and `force` keeps the sandbox's work. Only the sandbox changes.
 */
export async function syncFromSource(instances: DoltLiteInstance[], options: SyncOptions | undefined, hook?: FailureHook): Promise<InstanceOutcome[]> {
  checkOptionNames(options, ["force", "resolutions", "conflicts"]);
  if (options?.conflicts !== undefined) assertConflictRecords(options.conflicts);
  const { outcomes } = await runMerge(instances, {
    operation: "syncFromSource", direction: "sync", preview: false, force: options?.force === true, resolutions: options?.resolutions,
    includeRows: false, rowLimit: 0, hook, known: options?.conflicts
  });
  return outcomes;
}

/** The same pre-checks and prepare phase as syncFromSource; always rolls back. */
export async function previewSync(instances: DoltLiteInstance[], options: PreviewOptions | undefined): Promise<MergePreview> {
  const { includeRows, rowLimit } = previewSettings(options);
  const result = await runMerge(instances, { operation: "previewSync", direction: "sync", preview: true, force: false, resolutions: undefined, includeRows, rowLimit });
  return result.preview as MergePreview;
}
