import type { ConditionalMergeObservation } from "@pwragent/owner-core/factory-conditional-merge";

export function mergeEvidence(headOid: string, baseOid: string, path = "docs/example.md") {
  return {
    baseOid,
    stackReady: true,
    requiredChecks: ["Lint", "Build", "Test", "Desktop E2E"],
    successfulChecks: ["Lint", "Build", "Test", "Desktop E2E"],
    approvals: [],
    agentRunning: false,
    liveReviewRunning: false,
    changedFiles: [path],
    assessment: {
      status: "assessed",
      headOid,
      baseOid,
      band: "low",
      reason: "Documentation only",
      protectedPaths: [],
      files: [{ path, additions: 2, deletions: 1 }],
      additions: 2,
      deletions: 1,
      tests: ["unit"],
      reviews: ["managed"],
      intent: "Update manual",
      provider: "jev",
      diffSha256: "1".repeat(64),
      model: "fixture",
    },
  } satisfies Partial<ConditionalMergeObservation>;
}
