const PRODUCERS = ["owner-reconcile", "viewer-pins", "unattributed"] as const;
const REASONS = ["coverage", "owner-state", "row-delta", "directory-delta", "git-delta", "pin-recovery", "unknown"] as const;
const SCOPES = ["all", "codex", "claude", "acp", "unknown"] as const;
const PROOFS = ["none", "directory-git", "rows", "directories", "overflow", "unusable", "unknown"] as const;
/** What opened the gap. A provider's own gap is recorded without its name. */
const GAP_SOURCES = ["overlay", "saved", "checkout", "geometry", "provider"] as const;
/** The first change that kept a reconciliation from naming its rows. */
const BROAD_FIELDS = ["membership", "order", "size", "linkedDirectories", "projectKey", "gitBranch", "observedGitBranch",
  "prs", "reactions", "pinnedRank", "parentThreadId", "settledAt", "snoozedUntil", "agent", "threadKeys", "launchpad",
  "latestUpdatedAt", "needsAttentionCount", "repositoryKey", "repositoryKeys", "label", "localAvailability", "other"] as const;
export type NavigationReconciliationGapSource = typeof GAP_SOURCES[number];
export type NavigationReconciliationBroadField = typeof BROAD_FIELDS[number];
export const NAVIGATION_RECONCILIATION_MAX_PROOF_KEYS = 101;

export function navigationReconciliationBroadField(name: string): NavigationReconciliationBroadField {
  return BROAD_FIELDS.find((field) => field === name) ?? "other";
}

export type NavigationReconciliationEvidence = {
  producer: typeof PRODUCERS[number];
  reason: typeof REASONS[number];
  provider: typeof SCOPES[number];
  localOnly?: boolean;
  /** Omitted when the producer is outside the capture. */
  gap?: boolean;
  proof: typeof PROOFS[number];
  proofKeys: number;
  gapSources?: readonly NavigationReconciliationGapSource[];
  broadField?: NavigationReconciliationBroadField;
};

export type NavigationReconciliationDiagnostic = NavigationReconciliationEvidence & { notice: string };

/** Copy bounded scalars from a notice. Diagnostic fields confer no query authority. */
export function readNavigationReconciliationDiagnostic(value: unknown): NavigationReconciliationDiagnostic | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { notice, producer, reason, provider, localOnly, gap, proof, proofKeys, gapSources, broadField } = value as NavigationReconciliationDiagnostic;
  if (typeof notice !== "string" || notice.length !== 16 || !/^[0-9a-f]{16}$/.test(notice)
    || !PRODUCERS.includes(producer) || !REASONS.includes(reason) || !SCOPES.includes(provider) || !PROOFS.includes(proof)
    || (gap !== undefined && typeof gap !== "boolean") || (localOnly !== undefined && typeof localOnly !== "boolean") || !Number.isInteger(proofKeys)
    || proofKeys < 0 || proofKeys > NAVIGATION_RECONCILIATION_MAX_PROOF_KEYS
    || (broadField !== undefined && !BROAD_FIELDS.includes(broadField))
    || (gapSources !== undefined && (!Array.isArray(gapSources) || gapSources.length > GAP_SOURCES.length
      || !gapSources.every((source) => GAP_SOURCES.includes(source))))) return undefined;
  return { notice, producer, reason, provider, ...(localOnly !== undefined ? { localOnly } : {}),
    ...(gap !== undefined ? { gap } : {}), proof, proofKeys,
    ...(gapSources !== undefined ? { gapSources: [...gapSources] } : {}), ...(broadField !== undefined ? { broadField } : {}) };
}
