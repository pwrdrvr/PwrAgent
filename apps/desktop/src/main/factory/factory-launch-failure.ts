import type { AgentReviewRefusal } from "@pwragent/owner-core/agent-review-admission";
import { BUILTIN_PR_LATE_WORKFLOW_ID, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";

// Only these owner decisions are definitive refusals. Never infer whether a
// provider started from the text of a thrown error or a missing turn receipt.
const reviewRefusals = {
  after_repair: "PwrAgent does not automatically schedule another review after a review-fix or merge-conflict repair turn.",
  review_fix_turn: "PwrAgent does not schedule another review from a review-fix or merge-conflict repair turn.",
  already_reviewed: "This commit or pull request head is already covered by an existing review or its review fixes.",
  limit: "Factory review held (limit). The thread reached its agent-requested review limit.",
  duplicate_turn: "Factory review held (duplicate_turn). This turn already requested a review.",
  duplicate_diff: "Factory review held (duplicate_diff). This exact change already has a review request.",
} satisfies Record<AgentReviewRefusal, string>;

export class FactoryReviewRefused extends Error {
  constructor(readonly refusal: AgentReviewRefusal) {
    super(reviewRefusals[refusal]);
  }
}

// Presentation only. Older owners saved the same reasons followed by longer
// agent instructions, which the workflow store may have truncated.
function operatorAction(kind: string, reason: string, label: string, head: string) {
  const retry = `In Factory, choose “Retry ${label} at ${head.slice(0, 10)}”.`;
  if (kind === "verify") {
    return reason.includes("differs from the trusted") || reason.startsWith("This branch changes verification configuration.")
      ? `Compare the verification configuration with the trusted base and resolve the difference before retrying. ${retry}`
      : `Inspect the verification failure first. ${retry}`;
  }
  if (reason.startsWith(reviewRefusals.already_reviewed) || reason.startsWith("Factory review held (duplicate_")) {
    return "Inspect the existing review in the implementing thread. Do not start a duplicate review.";
  }
  if (reason.startsWith(reviewRefusals.after_repair) || reason.startsWith(reviewRefusals.review_fix_turn)
    || reason.startsWith("Factory review held (limit)")) {
    return "Only the operator can request /review again. Once a non-repair operator turn finishes in the implementing thread, "
      + `check that the head still matches. ${retry} Never retry automatically.`;
  }
  return `Inspect the managed review in the implementing thread first. ${retry}`;
}

export function factoryLaunchFailure(item: FactoryLocalItem) {
  const { run, headOid, policyKey } = item;
  const failure = run?.failed;
  if (item.prMode !== "late" || item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || run?.workflowId !== item.workflowId
    || !failure || !headOid || !item.git.baseTipCommit || !policyKey
    || failure.headOid !== headOid || failure.baseOid !== item.git.baseTipCommit || failure.policyKey !== policyKey) return;
  const step = item.plan.find(entry => entry.step.id === failure.stepId)?.step;
  if (!step || (step.kind !== "review" && step.kind !== "verify")) return;
  return {
    stepId: step.id, step: step.label, headSha: headOid, baseSha: failure.baseOid, at: failure.at,
    reason: failure.reason.slice(0, 240), operatorAction: operatorAction(step.kind, failure.reason, step.label, headOid),
  };
}

export function factoryLaunchFailureNotice(item: FactoryLocalItem, claimId: string) {
  const failure = factoryLaunchFailure(item);
  if (!failure) return;
  const { backend, threadId, projectKey, projectLabel, branch } = item;
  return {
    owner: { backend, threadId },
    sourceProject: { key: projectKey, label: projectLabel, path: projectKey.slice("directory:".length) },
    key: "factory-launch-failed-" + claimId,
    title: `Factory · ${failure.step} blocked on ${branch} at ${failure.headSha.slice(0, 10)}`,
    detail: `${failure.reason}\n${failure.operatorAction}`,
  };
}
