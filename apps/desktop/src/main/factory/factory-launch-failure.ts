import type { AgentReviewRefusal } from "@pwragent/owner-core/agent-review-admission";
import {
  factoryBlockingAction,
  factoryBlockingReason,
  type FactoryBlockingReason,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";

import { currentFactoryFailure, verifyRecovery } from "@pwragent/shared/factory-verify-recovery";

export { factoryVerificationFailures } from "@pwragent/shared/factory-verify-recovery";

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
  static isCode(value: unknown): value is AgentReviewRefusal {
    return typeof value === "string" && Object.hasOwn(reviewRefusals, value);
  }

  constructor(readonly refusal: AgentReviewRefusal) {
    super(reviewRefusals[refusal]);
  }
}

// Notices reach connected viewers. Use diagnostics only to select fixed copy,
// even when an older owner appended instructions or Git output to a known reason.
function recovery(kind: "review" | "verify", reason: string, label: string, head: string) {
  const retry = `In Factory, choose “Retry ${label} at ${head.slice(0, 10)}”.`;
  if (kind === "verify") return verifyRecovery(reason, retry);
  if (reason.startsWith(reviewRefusals.already_reviewed)) {
    return {
      explanation: reviewRefusals.already_reviewed,
      operatorAction: "Inspect the existing review in the implementing thread. Do not start a duplicate review.",
    };
  }
  const manualRetry = "Once a non-repair operator turn finishes in the implementing thread, "
    + `check that the head still matches. ${retry} Never retry automatically.`;
  if (reason.startsWith("Factory review held (duplicate_turn)") || reason.startsWith("Factory review held (duplicate_diff)")) {
    return {
      explanation: "A review request was already recorded.",
      operatorAction: "Check whether a review started in the implementing thread. If it did, inspect it and do not retry. "
        + "If none started, only the operator can retry. " + manualRetry,
    };
  }
  const refusal = [reviewRefusals.after_repair, reviewRefusals.review_fix_turn].find(text => reason.startsWith(text));
  if (refusal || reason.startsWith("Factory review held (limit)")) {
    return {
      explanation: refusal ?? reviewRefusals.limit,
      operatorAction: "Only the operator can request /review again. " + manualRetry,
    };
  }
  return { explanation: "Review could not finish.", operatorAction: `Inspect the managed review in the implementing thread first. ${retry}` };
}

function currentFailure(item: FactoryLocalItem) {
  const current = currentFactoryFailure(item);
  if (!current) return;
  const { step, failure, headOid } = current;
  if (step.kind !== "review" && step.kind !== "verify") {
    const harness = item.harnessLabel?.trim() || item.backend;
    const operatorAction = step.kind === "open_pr"
      ? "Check for an existing PR first. Approve in Factory or confirm create_pull_request once in the implementing thread. Check Settings → Git → Agent forge tools if disabled."
      : step.kind === "prompt"
        ? factoryBlockingAction({ source: "failed", stepLabel: step.label, reason: failure.reason }, harness)
        : "Check the worktree and retry this step in Factory.";
    return { step, headOid, failure, explanation: "Factory could not complete the step.", operatorAction };
  }
  return { step, headOid, failure, ...recovery(step.kind, failure.reason, step.label, headOid) };
}

export function factoryLaunchBlockingSummary(item: FactoryLocalItem): (FactoryBlockingReason & { action: string }) | undefined {
  const blocking = factoryBlockingReason(item);
  if (!blocking) return undefined;
  const failure = blocking.source === "failed" ? currentFailure(item) : undefined;
  const harness = item.harnessLabel?.trim() || item.backend;
  return {
    ...blocking,
    action: failure?.operatorAction ?? factoryBlockingAction(blocking, harness),
  };
}

export function factoryLaunchFailure(item: FactoryLocalItem) {
  const current = currentFailure(item);
  if (!current) return;
  const { step, headOid, failure, operatorAction } = current;
  return {
    stepId: step.id, step: step.label, headSha: headOid, baseSha: failure.baseOid, at: failure.at,
    reason: failure.reason.slice(0, 240), operatorAction,
  };
}

export function factoryLaunchFailureNotice(item: FactoryLocalItem, claimId: string) {
  const current = currentFailure(item);
  if (!current) return;
  const { step, headOid, explanation, operatorAction } = current;
  if (step.kind !== "review" && step.kind !== "verify") return;
  const { backend, threadId, projectKey, projectLabel, branch } = item;
  return {
    owner: { backend, threadId },
    sourceProject: { key: projectKey, label: projectLabel, path: projectKey.slice("directory:".length) },
    key: "factory-launch-failed-" + claimId,
    title: `Factory · ${step.label} blocked on ${branch} at ${headOid.slice(0, 10)}`,
    detail: `${explanation}\n${operatorAction}`,
  };
}
