import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  normalizeFactoryPrLateSteps,
  resolveFactoryProjectAutomation,
  withFactoryOpenPrAuthority,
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
  attest: boolean;
}

export function launchDraft(saved: FactoryProjectSetupSnapshot): LaunchDraft {
  const active = saved.assignment.workflowId === preset.id;
  // Never carry a different workflow's authority into PR Late.
  const automation = active ? saved.automation : resolveFactoryProjectAutomation();
  return {
    tracked: saved.tracked,
    steps: normalizeFactoryPrLateSteps(active ? saved.profileWorkflow.steps : preset.steps),
    ready: active && saved.openPrAuthority === "auto_ready",
    automation,
    daily: String(automation.spendUsd),
    turn: automation.turnMaxUsd?.toString() ?? "",
    jev: automation.jevMaxUsd?.toString() ?? "",
    attest: false,
  };
}

export function changeLaunchModel(draft: LaunchDraft, role: FactoryProjectModelRole, value: string): LaunchDraft {
  const models = { ...draft.automation.models, [role]: value };
  if (!value) delete models[role];
  return {
    ...draft, turn: "", jev: "", attest: false,
    automation: { ...draft.automation, models, turnMaxUsd: undefined, jevMaxUsd: undefined },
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
  const automation = {
    ...draft.automation, spendUsd: amount(draft.daily),
    turnMaxUsd: draft.turn === "" ? undefined : amount(draft.turn),
    jevMaxUsd: draft.jev === "" ? undefined : amount(draft.jev),
  };
  return {
    projectKey: saved.projectKey, expectedRevision: saved.revision,
    action: preview ? "save" : "preview", tracked: draft.tracked,
    ...(preview ? { expectedPlanDigest: preview.plan.digest } : {}),
    ...(draft.attest ? { reattestCosts: true } : {}),
    assignment: {
      workflowId: preset.id, openPrAuthority, automation,
      override: { basedOnRevision: preset.revision, steps },
    },
  };
}

export function launchThreads(saved: FactoryProjectSetupSnapshot, items: readonly FactoryLocalItem[], excluded: string[]) {
  const local = new Map<string, FactoryLocalItem>();
  for (const item of items) {
    if (item.projectKey === saved.projectKey && !item.peer) local.set(item.threadRef, item);
  }
  const eligible = new Set(saved.eligibleThreadRefs);
  const exceptions = new Set(excluded);
  return Array.from(new Set([...eligible, ...exceptions, ...local.keys()]), (ref) => ({
    ref, item: local.get(ref), eligible: eligible.has(ref), excluded: exceptions.has(ref),
  }));
}

export function launchApproval(item: FactoryLocalItem) {
  const headOid = item.headOid;
  const baseOid = item.git.baseTipCommit;
  const policyKey = item.policyKey;
  const next = item.disposition.nextStep;
  if (item.workflowId !== preset.id || !headOid || !baseOid || !policyKey || item.peer || item.agentRunning
    || item.run?.running || item.detached || item.git.dirtyFiles || item.git.untrackedFiles || item.disposition.pausedAfter
    || next?.step.kind !== "open_pr" || next.status !== "current" || next.stale) return;
  const verified = item.run?.done.some((row) => row.stepId === "verify" && row.policyKey === policyKey
    && row.headOid === headOid && row.baseOid === baseOid && row.verification?.commands.length
    && row.verification.commands.every((command) => command.exitCode === 0));
  const reviewed = item.run?.done.some((row) => row.stepId === "review" && row.policyKey === policyKey
    && row.reviewedHeadOid === headOid && row.headOid === headOid && row.baseOid === baseOid);
  return verified && reviewed ? { headOid, baseOid, policyKey } : undefined;
}
