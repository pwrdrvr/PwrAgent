import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";

// These are local inventory diagnostics. Bound the text repeated across grants
// and keep the plan revision independent of the order in which peers answered.
export function factoryOwnershipHold({ owner, ownership }: Pick<FactoryProjectSetupSnapshot, "owner" | "ownership">) {
  if (!owner.instanceId) return "Verify the local Factory owner lease.";
  if (ownership.complete) return undefined;
  const reasons = new Set<string>();
  for (const warning of ownership.warnings.slice(0, ownership.blockingWarningCount)) {
    const reason = warning.replace(/\s+/g, " ").trim();
    if (reason) reasons.add(reason.length > 256 ? reason.slice(0, 255) + "…" : reason);
  }
  if (!reasons.size) return "Verify the local owner lease and complete thread inventory.";
  const shown = [...reasons].sort().slice(0, 3);
  if (reasons.size > shown.length) shown.push(`See Factory for ${reasons.size - shown.length} more.`);
  return shown.join(" ");
}
