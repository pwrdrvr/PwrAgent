import type { AgentReviewRefusal } from "@pwragent/owner-core/agent-review-admission";
import { BUILTIN_PR_LATE_WORKFLOW_ID, type FactoryLocalItem } from "@pwragent/shared/factory-workflow";

// Verify appends a private evidence reference before saving the failure.
// Share only the fixed messages with the checks that produce them.
export const factoryVerificationFailures = {
  environmentInvalid: "Set verify.environment to a file name from .codex/environments without .toml.",
  environmentMissing: "The selected Verify environment is missing from the trusted base.",
  environmentUnreadable: "The selected Verify environment must be a readable, regular TOML file up to 128 KiB.",
  environmentEmpty: "The selected Verify environment has no setup script for this platform.",
  environmentFailed: "The Verify environment setup failed.",
  environmentTimeout: "The Verify environment setup timed out.",
  environmentTools: "The Verify environment did not provide usable Node.js and pnpm tools.",
  branchConfiguration: "This branch changes verification configuration.",
  staleConfiguration: "The checkout lacks the trusted base's verification configuration.",
  workingConfiguration: "Restore the trusted manifest and move ignored verification configuration outside the checkout.",
  signature: "Every local commit ahead of the base must have a trusted, valid signature.",
} as const;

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
  if (kind === "verify") {
    const { branchConfiguration, staleConfiguration, workingConfiguration, signature } = factoryVerificationFailures;
    const failures = factoryVerificationFailures;
    const config = [failures.environmentInvalid, failures.environmentMissing, failures.environmentUnreadable, failures.environmentEmpty];
    const setup = [failures.environmentFailed, failures.environmentTimeout, failures.environmentTools];
    const problem = [...config, ...setup].find(message => reason.startsWith(message));
    if (problem) {
      return {
        explanation: problem,
        operatorAction: config.some(message => message === problem)
          ? "Fix the environment on the default branch, then refresh the worktree."
          : "Inspect setup on the owner. " + retry,
      };
    }
    if (reason.startsWith(staleConfiguration)) {
      return {
        explanation: staleConfiguration,
        operatorAction: "Refresh the branch with a signed rebase, then let Factory reassess the new range.",
      };
    }
    if (reason.startsWith(signature)) {
      return {
        explanation: signature,
        operatorAction: "Sign the local commits with a trusted key, then let Factory reassess the new range.",
      };
    }
    if (reason.startsWith(workingConfiguration)) {
      return {
        explanation: "The checkout has untrusted verification configuration.",
        operatorAction: `${workingConfiguration} ${retry}`,
      };
    }
    if (reason.startsWith(branchConfiguration)
      || reason.startsWith("Verification configuration differs from the trusted base.")) {
      return {
        explanation: "Verification configuration differs from the trusted base.",
        operatorAction: "Review the configuration changes with the owner. Update the branch to match the trusted base, "
          + "then let Factory reassess the new range.",
      };
    }
    return {
      explanation: "Verification failed.",
      operatorAction: reason.startsWith("Working package configuration differs from the trusted")
        ? `Restore the trusted verification configuration in the checkout. ${retry}`
        : `Inspect the verification failure first. ${retry}`,
    };
  }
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
  const { run, headOid, policyKey } = item;
  const failure = run?.failed;
  if (item.prMode !== "late" || item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || run?.workflowId !== item.workflowId
    || !failure || !headOid || !item.git.baseTipCommit || !policyKey
    || failure.headOid !== headOid || failure.baseOid !== item.git.baseTipCommit || failure.policyKey !== policyKey) return;
  const step = item.plan.find(entry => entry.step.id === failure.stepId)?.step;
  if (!step) return;
  if (step.kind !== "review" && step.kind !== "verify") {
    const operatorAction = step.kind === "open_pr"
      ? "Check for an existing PR first. Approve in Factory or confirm create_pull_request once in the implementing thread. Check Settings → Git → Agent forge tools if disabled."
      : step.kind === "prompt"
        ? "Inspect the failed turn and evidence. For a routing hold, choose an approved " + item.backend
          + " model in PR Late setup. Human-only dispatch cannot satisfy this automatic step."
        : "Check the worktree and retry this step in Factory.";
    return { step, headOid, failure, explanation: "Factory could not complete the step.", operatorAction };
  }
  return { step, headOid, failure, ...recovery(step.kind, failure.reason, step.label, headOid) };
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
