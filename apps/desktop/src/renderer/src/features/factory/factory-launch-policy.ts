import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import {
  activeFactoryHandback,
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  normalizeFactoryPrLateSteps,
  resolveFactoryCodingBudgetMode,
  resolveFactoryProjectAutomation,
  withFactoryOpenPrAuthority,
  type FactoryCodingBudgetMode,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLocalItem,
  type FactoryProjectAutomation,
  type FactoryProjectModelRole,
  type FactoryProjectSetupRequest,
  type FactoryProjectSetupSnapshot,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";

const preset = BUILTIN_FACTORY_WORKFLOWS.find((entry) => entry.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
export const launchRoles = {
  decision: "Decision", investigation: "Investigation", review: "Independent review",
  repair: "Repair", fallback: "Fallback",
} satisfies Record<FactoryProjectModelRole, string>;

export interface LaunchDraft {
  tracked: boolean;
  steps: FactoryWorkflowStep[];
  ready: boolean;
  automation: FactoryProjectAutomation;
  daily: string;
  turn: string;
  jev: string;
  codingBudgetMode: FactoryCodingBudgetMode;
  attest: boolean;
}

export function launchDraft(saved: FactoryProjectSetupSnapshot): LaunchDraft {
  const active = saved.assignment.workflowId === preset.id;
  // Never carry a different workflow's authority into PR Late.
  const automation = active ? saved.automation : resolveFactoryProjectAutomation();
  const codingBudgetMode = active ? resolveFactoryCodingBudgetMode(saved.assignment.automation ?? automation) : "capped";
  return {
    tracked: saved.tracked,
    steps: normalizeFactoryPrLateSteps(active ? saved.profileWorkflow.steps : preset.steps),
    ready: active && saved.openPrAuthority === "auto_ready",
    automation,
    daily: String((active ? saved.assignment.automation?.spendUsd : undefined) ?? automation.spendUsd),
    turn: codingBudgetMode === "unlimited" ? "" : (automation.turnMaxUsd?.toString() ?? ""),
    jev: automation.jevMaxUsd?.toString() ?? "",
    codingBudgetMode,
    attest: false,
  };
}

export function changeLaunchModel(draft: LaunchDraft, role: FactoryProjectModelRole, value: string): LaunchDraft {
  const models = { ...draft.automation.models, [role]: value };
  if (!value) delete models[role];
  const modelOptions = { ...draft.automation.modelOptions };
  if (draft.automation.models[role] !== value) delete modelOptions[role];
  return {
    ...draft, turn: "", jev: "", codingBudgetMode: "capped", attest: false,
    automation: {
      ...draft.automation, models, modelOptions,
      turnMaxUsd: undefined, jevMaxUsd: undefined, codingBudgetMode: undefined,
    },
  };
}

function amount(value: string) {
  const number = Number(value);
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value) || !Number.isFinite(number)) {
    throw new Error("Use a non-negative USD amount for each cost.");
  }
  return number;
}

export function launchRequest(
  saved: FactoryProjectSetupSnapshot,
  draft: LaunchDraft,
  preview?: FactoryProjectSetupSnapshot,
): FactoryProjectSetupRequest {
  const openPrAuthority = draft.ready ? "auto_ready" : "ask";
  const steps = draft.steps.map((step) => {
    if (step.kind === "prompt" && !step.snippetId && !step.text?.trim()) {
      throw new Error("Enter the prompt for " + step.label + ".");
    }
    return step.kind === "open_pr" ? withFactoryOpenPrAuthority(step, openPrAuthority) : step;
  });
  const unlimited = draft.codingBudgetMode === "unlimited";
  const automation = {
    ...draft.automation, spendUsd: amount(draft.daily),
    turnMaxUsd: unlimited || draft.turn === "" ? undefined : amount(draft.turn),
    jevMaxUsd: draft.jev === "" ? undefined : amount(draft.jev),
    codingBudgetMode: unlimited ? "unlimited" as const : undefined,
  };
  return {
    projectKey: saved.projectKey, expectedRevision: saved.revision,
    action: preview ? "save" : "preview", tracked: draft.tracked,
    ...(preview ? { expectedPlanDigest: preview.plan.digest } : {}),
    ...(draft.attest ? { reattestCosts: true } : {}),
    assignment: {
      workflowId: preset.id, openPrAuthority, automation,
      override: { basedOnRevision: preset.revision, steps },
      // The owner drops this when the decision model or account changes.
      ...(saved.assignment.workflowId === preset.id && saved.assignment.decisionCalls
        ? { decisionCalls: saved.assignment.decisionCalls } : {}),
    },
  };
}

/** Leaving the approval out turns calls off. Everything else stays as the owner saved it. */
export function decisionCallsOffRequest(saved: FactoryProjectSetupSnapshot): FactoryProjectSetupRequest {
  const assignment = { ...saved.assignment };
  delete assignment.decisionCalls;
  return { projectKey: saved.projectKey, expectedRevision: saved.revision, action: "save", tracked: saved.tracked, assignment };
}

export function launchThreads(saved: FactoryProjectSetupSnapshot, items: readonly FactoryLocalItem[], excluded: string[]) {
  const local = new Map<string, FactoryLocalItem>();
  for (const item of items) {
    if (item.projectKey === saved.projectKey && !item.peer) local.set(item.threadRef, item);
  }
  const eligible = new Set(saved.eligibleThreadRefs);
  const exceptions = new Set(excluded);
  // The owner omits excluded threads from eligibility. Keep them discoverable
  // when an exclusion is removed until the next owner preview confirms it.
  const previouslyExcluded = saved.automation.excludedThreadRefs;
  return Array.from(new Set([...eligible, ...exceptions, ...local.keys(), ...previouslyExcluded]), (ref) => ({
    ref, item: local.get(ref), eligible: eligible.has(ref), excluded: exceptions.has(ref),
  }));
}

// A repository without a remote keeps the assignment ID but resolves to local delivery.
export function isPublicationWorkflow(item: FactoryLocalItem) {
  return item.workflowId === preset.id && item.prMode !== "local";
}

export function stalledLaunchStep(item: FactoryLocalItem, now: number) {
  const running = item.run?.running;
  if (!running || !isPublicationWorkflow(item) || running.uxHold || running.quotaHold
    || item.agentRunning || item.review.status === "running"
    || (item.peer && (!item.peerReportsHolds || item.peer.status !== "connected"))) return;
  if (now - Math.max(running.startedAt, item.lastActivityAt) >= 10 * 60_000) return running;
}

export function handbackUnavailableReason(item: FactoryLocalItem): string | undefined {
  if (!isPublicationWorkflow(item) || item.prMode !== "late") return "Available only for PR Late branches.";
  if (item.unconfirmedPr || item.disposition.pill === "PR unconfirmed") {
    return "Check GitHub for the unconfirmed PR first.";
  }
  const running = item.run?.running;
  if (running?.quotaHold) return "Wait for plan quota or adjust budget first.";
  if (running && !running.uxHold) return "Wait for the running step to finish.";
  if (item.review.status === "running") return "Wait for the current review to finish.";
  if (item.review.open > 0) return "Resolve open review findings first.";
  if (item.git.rebaseInProgress || (item.git.conflictedFiles?.length ?? 0) > 0) {
    return "Finish or abort the rebase first.";
  }
  if (item.git.dirtyFiles > 0 || item.git.untrackedFiles > 0) {
    return "Commit or set aside local edits first.";
  }
  if (item.detached || !item.worktreePath || !item.branch || !item.headOid || !item.git.baseTipCommit
    || item.branch === item.baseBranch) {
    return "Check out a branch with commits ahead of base.";
  }
  const ahead = Number(item.git.baseAheadCommitCount ?? item.git.unpushedCommits ?? 0);
  if (!(ahead > 0)) return "Add a commit ahead of base first.";
  if (item.continuation) return "Wait for continuation to settle first.";
  return undefined;
}

export function launchApproval(item: FactoryLocalItem) {
  if (activeFactoryHandback(item)) return;
  const headOid = item.headOid;
  const baseOid = item.git.baseTipCommit;
  const policyKey = item.policyKey;
  const { nextStep: next, pausedAfter } = item.disposition;
  const run = item.run;
  const waiting = Boolean(item.disposition.stoppedTurn);
  const now = Date.now();
  const verify = factoryVerifyRecovery(item, now);
  if (verify && !pausedAfter && !waiting) {
    if (!verify.retry) return;
    const { headOid, baseOid, policyKey } = verify.retry.verifyRetry;
    return { label: "Retry Verify at " + headOid.slice(0, 10),
      request: { ...verify.retry, approval: { headOid, baseOid, policyKey } } };
  }
  if (!isPublicationWorkflow(item) || item.prMode !== "late" || !headOid || !baseOid || !policyKey
    || item.peer || item.agentRunning || (run?.running && !waiting) || item.detached || !item.worktreePath
    || !item.branch || item.branch === item.baseBranch || item.continuation || item.review.status === "running"
    || item.git.dirtyFiles !== 0 || item.git.untrackedFiles !== 0 || !(Number(item.git.baseAheadCommitCount) > 0)
    || item.git.rebaseInProgress || item.git.conflictedFiles?.length
    || (item.ownerProjectKey && item.ownerProjectKey !== item.projectKey)
    || (item.snoozedUntil ?? 0) > now || (run?.heldUntil ?? 0) > now || !next
    || (next.status !== "current" && next.status !== "blocked" && !waiting)) return;

  const approval = { headOid, baseOid, policyKey };
  const matches = (entry: { headOid?: string; baseOid?: string; policyKey?: string }) =>
    entry.headOid === headOid && entry.baseOid === baseOid && entry.policyKey === policyKey;
  const short = headOid.slice(0, 10);
  if (pausedAfter) {
    const { step, status, stale } = pausedAfter;
    if (status !== "done" || stale || step.gate !== "pause") return;
    // Commit can be synthesized from a clean branch. All other steps have an owner receipt.
    if (step.kind !== "commit" && !run?.done.some((row) => row.stepId === step.id && matches(row))) return;
    return {
      label: "Continue to " + next.step.label + " at " + short,
      request: { stepId: step.id, override: "continue_gate" as const, approval },
    };
  }

  const stepId = next.step.id;
  // The step keeps its own grants. This only accepts the turn that Factory is waiting on.
  if (item.disposition.stoppedTurn && next.status === "blocked" && next.step.kind === "verify") {
    return {
      label: "Accept stopped turn at " + short,
      request: { stepId, approval: { ...approval, stoppedTurnId: item.disposition.stoppedTurn.turnId } },
    };
  }
  if (waiting) return { label: `${run?.running ? "Continue" : "Start"} ${next.step.label} at ${short}`, request: { stepId, approval } };
  const retry = next.status === "blocked" && run?.failed?.stepId === stepId && matches(run.failed);
  if (retry && next.step.kind !== "open_pr" && next.step.kind !== "verify") {
    return { label: `Retry ${next.step.label} at ${short}`, request: { stepId, approval } };
  }
  // An older receipt marks the step stale. It can't hide a failure at this exact range.
  if (next.stale) return;
  if (next.step.kind !== "open_pr" || next.step.draft || next.step.gate === "auto_draft"
    || run?.done.some((row) => row.stepId === stepId && matches(row))) return;
  if (!retry && (next.status !== "current" || next.step.gate !== "ask" || run?.failed?.stepId === stepId)) return;
  const verified = run?.done.some((row) => row.stepId === "verify" && matches(row)
    && row.verification?.commands.length && row.verification.commands.every((command) => command.exitCode === 0));
  const reviewed = run?.done.some((row) => row.stepId === "review" && row.reviewedHeadOid === headOid && matches(row));
  if (!verified || !reviewed) return;
  return {
    label: (retry ? "Retry Open PR at " : "Approve ready PR at ") + short,
    request: { stepId, approval },
  };
}

/** The UX action this window can offer. A peer's UX action belongs to the owning machine. */
export function launchUxActionState(item: FactoryLocalItem) {
  if (item.peer || !isPublicationWorkflow(item) || item.prMode !== "late" || activeFactoryHandback(item)) return undefined;
  const ux = item.uxAction;
  if (!ux || (ux.policy === "auto" && item.backend === "claude")) return undefined;
  return ux;
}

/** What the operator must settle before a UX action can run, or undefined when nothing blocks it. */
export function launchUxActionBlocker(item: FactoryLocalItem): string | undefined {
  const ux = launchUxActionState(item);
  if (!ux || ux.kind === "pending") return undefined;
  if (item.agentRunning) return "Wait for the current turn in this thread to finish.";
  if (item.review.status === "running") return "Wait for the current review to finish.";
  if (item.git.rebaseInProgress || item.git.conflictedFiles?.length) return "Finish or abort the rebase first.";
  const dirty = item.git.dirtyFiles + item.git.untrackedFiles;
  if (dirty > 0) return `Commit or remove ${dirty === 1 ? "the uncommitted file" : `the ${dirty} uncommitted files`} first.`;
  if (item.run?.running && !item.run.running.uxHold) {
    return "Wait for the running Factory step to finish.";
  }
  return undefined;
}

export function matchesLaunchUxRequest(
  item: FactoryLocalItem | undefined,
  request: FactoryLaunchUxActionRequestPayload,
): boolean {
  const ux = item && launchUxActionState(item);
  if (!item || !ux || request.instanceId || launchUxActionBlocker(item)
    || item.projectKey !== request.projectKey || item.backend !== request.backend
    || item.threadId !== request.threadId) return false;
  if (request.action === "restart_baseline") {
    const consent = request.restartConsent;
    return ux.kind === "restart_design"
      && consent.headOid === ux.headOid
      && consent.baseOid === ux.baseOid
      && consent.policyKey === ux.policyKey
      && Boolean(ux.restartBaselineOid)
      && consent.baselineOid === ux.restartBaselineOid;
  }
  const approval = request.approval;
  if (request.action === "start_design") {
    return ux.kind === "start_design"
      && approval.headOid === ux.headOid
      && approval.baseOid === ux.baseOid
      && approval.policyKey === ux.policyKey;
  }
  return ux.kind === "review_implementation"
    && approval.headOid === ux.headOid
    && approval.baseOid === ux.baseOid
    && approval.policyKey === ux.policyKey
    && Boolean(ux.childThreadId && ux.designTurnId && ux.designHeadOid)
    && approval.childThreadId === ux.childThreadId
    && approval.designTurnId === ux.designTurnId
    && approval.designHeadOid === ux.designHeadOid;
}
