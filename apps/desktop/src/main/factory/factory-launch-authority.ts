import type { FactoryConditionalMergeGate } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { effectiveFactoryDailyLimit, factoryDailyLimitNote } from "@pwragent/shared/factory-budget";
import { quotaOnlyHold } from "./factory-launch-hold";
import { factoryLaunchSpend } from "./factory-launch-spend";
import type { FactoryThreadHold } from "./factory-recovery-admission";

type Ports = {
  readSetup(projectKey: string): Promise<FactoryProjectSetupSnapshot>;
  leaseHeld(): boolean;
  primaryRepository(projectKey: string): Promise<string | undefined>;
  store: Parameters<typeof factoryLaunchSpend>[0];
  currentLimitUsd?(projectKey: string): number | undefined;
  currentExplicitLimitUsd?(projectKey: string): number | undefined;
  usedTodayUsd?(projectKey: string, now: number): number;
};

/** What stops Factory for the whole project. The authority refuses exactly when this answers. */
function projectHold(setup: FactoryProjectSetupSnapshot, projectKey: string): string | undefined {
  const { automation, owner, ownership } = setup;
  if (!setup.tracked || setup.projectKey !== projectKey) return "Track this project.";
  if (!owner.instanceId || !ownership.complete) return ["Confirm thread ownership.", ownership.warnings[0]].filter(Boolean).join(" ");
  if (automation.paused) return "Automation is paused.";
  if (!Number.isFinite(automation.spendUsd) || automation.spendUsd < 0) return "Set a valid daily budget.";
}

/** What stops automatic coding. Approved decision calls do not need this. */
function automationHold({ automation, assignment, plan, localPolicy, effectiveMode }: FactoryProjectSetupSnapshot): string | undefined {
  if (automation.mode !== "live") return "Observation only.";
  if (localPolicy?.autopilotMode !== "semi_auto") return "Enable Semi-auto in Factory Autopilot.";
  if (!["semi_auto", "enforce"].includes(effectiveMode)) return "Repository policy requires observation.";
  if (plan.holds.length || !plan.digest || plan.digest !== assignment.attestedPlanDigest) {
    return plan.holds[0] ?? "Preview and confirm the current model costs in Factory setup.";
  }
}

function codingHold(setup: FactoryProjectSetupSnapshot) {
  const hold = automationHold(setup);
  if (hold) return hold;
  const { codingBudget } = setup;
  if (codingBudget?.mode === "unlimited" && !codingBudget.effectiveUnlimited) {
    return codingBudget.holdReason ?? "Subscription unlimited coding is unavailable.";
  }
}

/** Obtain a new owner decision at each boundary. A pre-PR selection does
 * not give a later review, model call, repair or merge any authority. */
export function factoryLaunchAuthority(ports: Ports) {
  async function readProject(projectKey: string, threadRef: string) {
    if (!ports.leaseHeld() || !projectKey || !threadRef) return;
    const current = await ports.readSetup(projectKey);
    if (!ports.leaseHeld() || projectHold(current, projectKey)
      || !current.eligibleThreadRefs.includes(threadRef) || current.automation.excludedThreadRefs.includes(threadRef)) return;
    return current;
  }
  function confirmedAutomation(setup: FactoryProjectSetupSnapshot) {
    if (codingHold(setup)) return;
    return {
      ...setup.automation,
      planDigest: setup.plan.digest,
      ...(setup.codingBudget ? { codingBudget: setup.codingBudget } : {}),
      unlimitedCoding: setup.codingBudget?.effectiveUnlimited === true,
    };
  }
  /** Risk classifications only. This needs neither Semi-auto nor confirmed coding costs, so it
   * must never admit a coding turn, publication or merge. Recovery still needs confirmed costs. */
  function approvedDecisionCalls({ automation, decisionCalls }: FactoryProjectSetupSnapshot) {
    if (!decisionCalls || !(automation.spendUsd > 0)) return;
    return {
      spendUsd: automation.spendUsd, models: { decision: automation.models.decision },
      jevMaxUsd: decisionCalls.maxUsd, planDigest: decisionCalls.planDigest,
    };
  }
  async function readAutomation(projectKey: string, threadRef: string) {
    const current = await readProject(projectKey, threadRef);
    return current && confirmedAutomation(current);
  }
  // Setup reads list every thread, model and account, so each check takes one and decides from it.
  const ledger = factoryLaunchSpend(ports.store, async (projectKey, threadRef, { kind, planDigest }) => {
    const current = await readProject(projectKey, threadRef);
    if (!current) return;
    const calls = kind === "decision" ? approvedDecisionCalls(current) : undefined;
    const authority = calls?.planDigest === planDigest ? calls : confirmedAutomation(current);
    if (!authority && kind !== "decision" && !automationHold(current) && quotaOnlyHold(current)) {
      return { spendUsd: current.automation.spendUsd, planDigest: current.plan.digest, quotaOnly: true };
    }
    const limits = current.dailyLimits ?? [];
    const lowest = effectiveFactoryDailyLimit(limits);
    return authority && {
      ...authority, limitNote: factoryDailyLimitNote(limits, kind !== "decision" && current.codingBudget?.effectiveUnlimited ? "unlimited" : undefined),
      // Decision calls never disable the Factory daily dollar limit.
      unlimitedCoding: kind !== "decision" && current.codingBudget?.effectiveUnlimited === true,
      // The resolved policy can hold a lower amount than any limit that is still listed.
      ...(lowest && lowest.usd === authority.spendUsd ? { limitSource: lowest.source } : {}),
    };
  }, Date.now, (projectKey) => ports.currentLimitUsd?.(projectKey),
  ports.usedTodayUsd && ((projectKey, now) => ports.usedTodayUsd!(projectKey, now)),
  ports.currentExplicitLimitUsd && ((projectKey) => ports.currentExplicitLimitUsd!(projectKey)));
  return {
    readAutomation,
    /** One setup read explains `readAutomation` for every thread in the project. It grants nothing. */
    async readRecoveryHolds(this: void, projectKey: string): Promise<FactoryThreadHold | undefined> {
      if (!ports.leaseHeld()) return;
      const setup = await ports.readSetup(projectKey);
      if (!ports.leaseHeld()) return;
      const hold = projectHold(setup, projectKey) ?? codingHold(setup);
      const { heldThreads } = setup.ownership;
      const excluded = new Set(setup.automation.excludedThreadRefs);
      const eligible = new Set(setup.eligibleThreadRefs);
      return (threadRef) => {
        if (hold) return hold;
        if (excluded.has(threadRef)) return "This thread is excluded.";
        if (!eligible.has(threadRef)) return heldThreads?.[threadRef] ?? "This thread's active workspace is not the project's checkout.";
      };
    },
    reserveSpend: (input: Parameters<typeof ledger.reserveSpend>[0]) => ledger.reserveSpend(input),
    async readRiskAutomation(this: void, projectKey: string, threadRef: string) {
      const current = await readProject(projectKey, threadRef);
      const automation = current && (approvedDecisionCalls(current) ?? confirmedAutomation(current));
      if (!automation) return;
      return { ...automation, dailySpendUsd: automation.spendUsd, spendUsd: ledger.remaining(projectKey, automation.spendUsd) };
    },
    async readPublicationAuthority(this: void, gate: FactoryConditionalMergeGate): Promise<"observe" | "auto_low" | "blocked"> {
      if (!gate.publication || !ports.leaseHeld() || !isAppServerBackendKind(gate.threadBackend)
        || gate.threadInstanceId || gate.threadRef !== buildThreadUrl({ backend: gate.threadBackend, threadId: gate.threadId })) {
        return "blocked";
      }
      try {
        const repository = await ports.primaryRepository(gate.projectKey);
        if (!repository || repository.toLowerCase() !== gate.repository.toLowerCase()) return "blocked";
        const current = await readAutomation(gate.projectKey, gate.threadRef);
        if (!current || !ports.leaseHeld()) return "blocked";
        return current.mergeAuthority === "auto_low" ? "auto_low" : "observe";
      } catch {
        return "blocked";
      }
    },
  };
}
