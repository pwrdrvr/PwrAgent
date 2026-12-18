import { describe, expect, it } from "vitest";
import type { FactoryProjectProjection, FactoryProjectPullRequest } from "@pwragent/shared/factory-projection";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import { factoryCardStatus, factoryKanbanColumn, factoryRows, factoryTrack, prStatus } from "../factory-board";

const HEAD = "d".repeat(40);

function pr(reviewCoverage?: FactoryReviewCoverageSummary): FactoryProjectPullRequest {
  return {
    number: 10,
    title: "Factory review coverage",
    url: "https://github.com/northwind-labs/Aster/pull/10",
    lifecycle: "open",
    draft: false,
    firstParty: true,
    revision: { headOid: HEAD, baseOid: "b".repeat(40) },
    activity: { checks: "passed" },
    localState: {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      ...(reviewCoverage?.verdict === "covered" ? { managedReview: "settled" as const } : {}),
      ...(reviewCoverage ? { reviewCoverage } : {}),
    },
  };
}

function coverage(overrides: Partial<FactoryReviewCoverageSummary>): FactoryReviewCoverageSummary {
  return {
    mode: "substantial",
    verdict: "covered",
    reasonCode: "rebase_only",
    reason: "Review covers head — only rebase since review",
    reviewedHead: "a".repeat(40),
    currentHead: HEAD,
    judgedBy: "deterministic",
    ...overrides,
  };
}

function row(pullRequest: FactoryProjectPullRequest) {
  const project = {
    projectKey: "directory:/example/aster",
    repository: { id: "R_1", host: "github.com", owner: "northwind-labs", name: "Aster" },
    authority: { source: "local_owner_github", observedAt: 1 },
    inventory: "observed",
    pullRequests: [pullRequest],
    truncated: false,
  } as unknown as FactoryProjectProjection;
  return factoryRows(project, undefined, new Map())[0]!;
}

describe("Factory board review coverage", () => {
  it("lands a PR whose settled review covers a rebased head, with the reason", () => {
    const covered = pr(coverage({}));
    expect(prStatus(covered)).toEqual({ lane: "Waiting", reason: "Checks passed · Review covers head — only rebase since review" });
    expect(factoryKanbanColumn(row(covered))).toBe("Ready to land");
    expect(factoryTrack(row(covered)).Review).toBe("done");
  });

  it("shows the decision model's reason when it judged coverage", () => {
    const judged = pr(coverage({
      reasonCode: "decision_model_covered",
      reason: "Review covers head — verification follow-up fixes inside reviewed files (decision model, low risk)",
      judgedBy: "decision_model",
    }));
    expect(prStatus(judged).reason)
      .toBe("Checks passed · Review covers head — verification follow-up fixes inside reviewed files (decision model, low risk)");
    expect(factoryKanbanColumn(row(judged))).toBe("Ready to land");
  });

  it.each([
    ["outside_reviewed_scope", "2 product files changed outside the reviewed scope"],
    ["policy_path", "Touches always-human .github/workflows/ci.yml"],
    ["decision_model_unavailable", "Decision model unavailable; exact-head check applies"],
    ["strict_head_moved", "Head moved since review; exact-head review is required"],
  ] as const)("sends %s to Needs you with its reason", (reasonCode, reason) => {
    const uncovered = pr(coverage({ verdict: "needs_review", reasonCode, reason }));
    expect(prStatus(uncovered)).toEqual({ lane: "Needs you", reason });
    const uncoveredRow = row(uncovered);
    expect(factoryKanbanColumn(uncoveredRow)).toBe("Needs you");
    expect(factoryCardStatus(uncoveredRow).label).toBe("Needs re-review");
    expect(factoryTrack(uncoveredRow).Review).toBe("blocked");
  });

  it("waits rather than asking the operator while coverage is pending", () => {
    const pending = pr(coverage({
      verdict: "needs_review",
      reasonCode: "decision_model_pending",
      reason: "Checking whether the review covers the new head",
      judgedBy: "pending",
    }));
    expect(prStatus(pending).lane).toBe("Waiting");
    expect(factoryKanbanColumn(row(pending))).toBe("Checks & Review");
  });

  it("keeps the exact-head copy for an exact review", () => {
    const exact = pr(coverage({ reasonCode: "exact_head", reason: "Review covers this exact head", judgedBy: "exact" }));
    expect(prStatus(exact).reason).toBe("Checks passed · Managed review settled");
  });
});
