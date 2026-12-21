const PRODUCERS = ["owner-reconcile", "viewer-pins", "unattributed"] as const;
const REASONS = ["coverage", "owner-state", "row-delta", "directory-delta", "git-delta", "pin-recovery", "unknown"] as const;
const SCOPES = ["all", "codex", "claude", "acp", "unknown"] as const;
const PROOFS = ["none", "directory-git", "overflow", "unusable", "unknown"] as const;
export const NAVIGATION_RECONCILIATION_MAX_PROOF_KEYS = 101;

export type NavigationReconciliationEvidence = {
  producer: typeof PRODUCERS[number];
  reason: typeof REASONS[number];
  provider: typeof SCOPES[number];
  localOnly?: boolean;
  /** Omitted when the producer is outside the capture. */
  gap?: boolean;
  proof: typeof PROOFS[number];
  proofKeys: number;
};

export type NavigationReconciliationDiagnostic = NavigationReconciliationEvidence & { notice: string };

/** Copy bounded scalars from a notice. Diagnostic fields confer no query authority. */
export function readNavigationReconciliationDiagnostic(value: unknown): NavigationReconciliationDiagnostic | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { notice, producer, reason, provider, localOnly, gap, proof, proofKeys } = value as NavigationReconciliationDiagnostic;
  if (typeof notice !== "string" || notice.length !== 16 || !/^[0-9a-f]{16}$/.test(notice)
    || !PRODUCERS.includes(producer) || !REASONS.includes(reason) || !SCOPES.includes(provider) || !PROOFS.includes(proof)
    || (gap !== undefined && typeof gap !== "boolean") || (localOnly !== undefined && typeof localOnly !== "boolean") || !Number.isInteger(proofKeys)
    || proofKeys < 0 || proofKeys > NAVIGATION_RECONCILIATION_MAX_PROOF_KEYS) return undefined;
  return { notice, producer, reason, provider, ...(localOnly !== undefined ? { localOnly } : {}),
    ...(gap !== undefined ? { gap } : {}), proof, proofKeys };
}
