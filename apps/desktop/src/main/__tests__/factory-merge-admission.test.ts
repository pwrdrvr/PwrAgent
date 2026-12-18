import { describe, expect, it } from "vitest";
import { evaluateConditionalMergeGate, type ConditionalMergeObservation } from "@pwragent/owner-core/factory-conditional-merge";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryConditionalMergeGate, FactoryRiskBand } from "@pwragent/shared/factory-autopilot";
import { mergeEvidence } from "./helpers/factory-merge-evidence";

const head = "a".repeat(40);
const base = "b".repeat(40);
const gate: FactoryConditionalMergeGate = {
  id: "g", projectKey: "fixture", repository: "fixture/test", prNumber: 1, method: "squash",
  prUrl: "https://github.com/fixture/test/pull/1", requestedSkills: [], instructions: "",
  threadRef: "fixture", threadId: "t", threadBackend: "codex", status: "waiting_review_and_ci",
  targetHeadOid: head, updatedAt: 1, armedAt: 1,
};
const green: ConditionalMergeObservation = {
  ...mergeEvidence(head, base),
  lifecycle: "open", draft: false, headOid: head, checksHeadOid: head,
  checksState: "passed", mergeableState: "clean", independentReviewCoversHead: true,
  openReviewBlockers: 0, assessmentImpact: "limited", riskBand: "low",
};
const guards = { handsOff: false, mergeHeld: false, forgeAutomationPaused: false };
function evaluate(delta: Partial<ConditionalMergeObservation>, seats: 0 | 1 | 2 = 0) {
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: base, found: true });
  policy.seats.byBand = { low: seats, medium: seats, high: seats };
  return evaluateConditionalMergeGate({ gate, observation: { ...green, ...delta }, policy, guards });
}

describe("conditional merge admission", () => {
  it.each(["low", "medium", "high"] as const)("counts distinct current human seats at %s risk", (band: FactoryRiskBand) => {
    const approved = { actor: "Ana", actorKind: "human" as const, commitOid: head, approvedAt: 1, source: "github" as const };
    for (const seats of [0, 1, 2] as const) {
      for (const count of [0, 1, 2]) {
        const approvals = [
          { ...approved, actor: "Lee", commitOid: base },
          { ...approved, actor: "Agent", actorKind: "agent" as const },
          ...[approved, { ...approved, actor: "Bo" }].slice(0, count),
          ...(count ? [{ ...approved, actor: " ana " }] : []),
        ];
        const result = evaluate({ riskBand: band, assessment: { ...green.assessment!, band }, approvals }, seats);
        const required = Math.max(seats, { low: 0, medium: 1, high: 2 }[band]);
        expect(result.outcome === "merge").toBe(band === "low" && count >= required);
        if (count < required && "reason" in result) expect(result.reason).toContain(`${count}/${required}`);
      }
    }
  });

  it.each([
    ["saved head only", { headOid: undefined }],
    ["unknown mergeability", { mergeableState: undefined }],
    ["missing assessment", { assessment: undefined }],
    ["decision failed", { assessment: { ...green.assessment!, status: "hold" as const } }],
    ["stale base", { baseOid: head }],
    ["missing Desktop E2E", { successfulChecks: ["Lint", "Build", "Test"] }],
    ["stack order unknown", { stackReady: undefined }],
    ["required GitHub approval", { reviewDecision: "review_required" as const }],
    ["skipped review", { independentReviewCoversHead: false }],
    ["active writer", { agentRunning: true }],
    ["unknown band", { riskBand: undefined }],
    ["protected path", { assessment: { ...green.assessment!, protectedPaths: ["policy.md"] } }],
  ] satisfies [string, Partial<ConditionalMergeObservation>][])("holds even with green summary for %s", (_, delta) => {
    expect(evaluate(delta).outcome).not.toBe("merge");
  });
});
