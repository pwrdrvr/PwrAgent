import { BUILTIN_PR_LATE_WORKFLOW_ID, type FactoryLocalItem } from "./factory-workflow";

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

export function verifyRecovery(reason: string, retry: string) {
  const { branchConfiguration, staleConfiguration, workingConfiguration, signature } = factoryVerificationFailures;
  const failures = factoryVerificationFailures;
  const config = [failures.environmentInvalid, failures.environmentMissing, failures.environmentUnreadable, failures.environmentEmpty];
  const setup = [failures.environmentFailed, failures.environmentTimeout, failures.environmentTools];
  const problem = [...config, ...setup].find(message => reason.startsWith(message));
  if (problem) {
    return {
      requiresChange: config.some(message => message === problem),
      explanation: problem,
      operatorAction: config.some(message => message === problem)
        ? "Fix the environment on the default branch, then refresh the worktree."
        : "Inspect setup on the owner. " + retry,
    };
  }
  if (reason.startsWith(staleConfiguration)) {
    return {
      requiresChange: true,
      explanation: staleConfiguration,
      operatorAction: "Refresh the branch with a signed rebase, then let Factory reassess the new range.",
    };
  }
  if (reason.startsWith(signature)) {
    return {
      explanation: signature,
      operatorAction: "Sign any unsigned commits and let Factory reassess the new range. "
        + "For signed commits, repair signer trust or verification tools on the owner. "
        + (retry || "Then retry at the same head."),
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
      requiresChange: true,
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

export function currentFactoryFailure(item: FactoryLocalItem) {
  const { run, headOid, policyKey } = item;
  const failure = run?.failed;
  if (item.prMode !== "late" || item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || run?.workflowId !== item.workflowId
    || !failure || !headOid || !item.git.baseTipCommit || !policyKey
    || failure.headOid !== headOid || failure.baseOid !== item.git.baseTipCommit || failure.policyKey !== policyKey) return;
  const step = item.plan.find(entry => entry.step.id === failure.stepId)?.step;
  if (!step || (step.kind !== "review" && step.kind !== "verify")) return;
  return { step, kind: step.kind, headOid, failure } as const;
}

export function isFactoryVerifyRunning(item: FactoryLocalItem) {
  const running = item.run?.running;
  const claim = running?.claim;
  return item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && item.prMode === "late"
    && running?.stepId === "verify" && claim !== undefined && claim.headOid === item.headOid
    && claim.baseOid === item.git.baseTipCommit && claim.policyKey === item.policyKey;
}

/** A projection only. The scheduler rechecks the attempt, plan and owner before claiming it. */
export function factoryVerifyRecovery(item: FactoryLocalItem, now = Date.now()) {
  const current = currentFactoryFailure(item);
  if (!current || current.step.kind !== "verify") return;
  const { step, headOid, failure } = current;
  const { git, run, disposition, peer } = item;
  const { nextStep } = disposition;
  const { explanation, operatorAction, requiresChange } = verifyRecovery(failure.reason, "");
  const blocked = () => {
    if (peer && peer.status !== "connected") return "Reconnect to " + peer.instanceLabel + " and refresh Factory.";
    if (peer?.verifyRetryUnavailable) return peer.verifyRetryUnavailable;
    if (item.agentRunning) return "Available when this turn finishes.";
    if (item.review.status === "running") return "Wait for the review to finish.";
    if (run?.running) return "Wait for the current Factory step to finish.";
    // Peer rows retain the decision and its reason but omit the owner-only turn identity.
    if (disposition.stoppedTurn || (peer && disposition.pillKind === "decision" && nextStep?.status === "blocked")) {
      return disposition.reasonLine + (peer
        ? ". Review the turn in Factory on " + peer.instanceLabel + " before retrying Verify."
        : ". Review the turn in the Factory queue before retrying Verify.");
    }
    if (disposition.pausedAfter || item.continuation) return disposition.reasonLine;
    if ((item.snoozedUntil ?? 0) > now || (run?.heldUntil ?? 0) > now) return "Resume the thread in Factory first.";
    if (item.detached || !item.worktreePath || !item.branch || item.branch === item.baseBranch
      || !(Number(git.baseAheadCommitCount) > 0)) return "Check out the work branch on the owner and refresh Factory.";
    if (git.rebaseInProgress || git.conflictedFiles?.length) return "Finish the rebase or resolve conflicts first.";
    if (git.dirtyFiles || git.untrackedFiles) return "Clean the working tree on the owner and refresh Factory.";
    if (nextStep?.step.id !== step.id || nextStep.status !== "blocked" || nextStep.phase !== "pre_pr"
      || step.enabled === false) return disposition.reasonLine || "Review the current step in Factory.";
    if (peer ? !item.ownerProjectKey : item.ownerProjectKey && item.ownerProjectKey !== item.projectKey) {
      return "Refresh the owning project in Factory.";
    }
  };
  const hold = blocked();
  return {
    headOid, explanation, detail: hold ?? operatorAction.trim(),
    automatic: item.plan.some(entry => entry.step.kind === "open_pr" && entry.step.gate !== "ask"),
    retry: hold || requiresChange ? undefined : {
      stepId: step.id, verifyRetry: { headOid, baseOid: git.baseTipCommit!, policyKey: item.policyKey!, failedAt: failure.at },
    },
  };
}
