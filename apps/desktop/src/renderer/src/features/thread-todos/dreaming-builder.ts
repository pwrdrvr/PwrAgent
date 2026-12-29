import * as savings from "@pwragent/shared/automation-savings";

// Older owner contracts lack the predicate. Keep the same fixed worktree
// treatment when a newer peer projects a builder into their to-do list.
const contract = savings as { isDreamingBuilderKey?: (key: string) => boolean };
export function isDreamingBuilderKey(key?: string): boolean {
  return !!key && (contract.isDreamingBuilderKey?.(key) ?? /^dream-build-[a-f0-9]{64}$/.test(key));
}
