import type { FactoryConditionalMergeGate } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { factoryLaunchSpend } from "./factory-launch-spend";

type Ports = {
  readSetup(projectKey: string): Promise<FactoryProjectSetupSnapshot>;
  leaseHeld(): boolean;
  primaryRepository(projectKey: string): Promise<string | undefined>;
  store: Parameters<typeof factoryLaunchSpend>[0];
};

/** Obtain a new owner decision at each boundary. A pre-PR selection does
 * not give a later review, model call, repair or merge any authority. */
export function factoryLaunchAuthority(ports: Ports) {
  async function readAutomation(projectKey: string, threadRef: string) {
    if (!ports.leaseHeld() || !projectKey || !threadRef) return;
    const current = await ports.readSetup(projectKey);
    const { automation, assignment, plan, owner, ownership } = current;
    if (!ports.leaseHeld() || !current.tracked || current.projectKey !== projectKey || !owner.instanceId
      || !ownership.complete || automation.paused || automation.mode !== "live"
      || current.localPolicy?.autopilotMode !== "semi_auto"
      || !["semi_auto", "enforce"].includes(current.effectiveMode)
      || !current.eligibleThreadRefs.includes(threadRef) || automation.excludedThreadRefs.includes(threadRef)
      || !plan.digest || plan.holds.length || plan.digest !== assignment.attestedPlanDigest
      || !Number.isFinite(automation.spendUsd) || automation.spendUsd < 0) return;
    return { ...automation, planDigest: plan.digest };
  }
  /** Risk and recovery classifications only. This needs neither Semi-auto nor confirmed coding
   * costs, so it must never admit a coding turn, publication or merge. */
  async function readDecisionCalls(projectKey: string, threadRef: string) {
    if (!ports.leaseHeld() || !projectKey || !threadRef) return;
    const current = await ports.readSetup(projectKey);
    const { automation, decisionCalls, owner, ownership } = current;
    if (!decisionCalls || !ports.leaseHeld() || !current.tracked || current.projectKey !== projectKey || !owner.instanceId
      || !ownership.complete || automation.paused
      || !current.eligibleThreadRefs.includes(threadRef) || automation.excludedThreadRefs.includes(threadRef)
      || !Number.isFinite(automation.spendUsd) || !(automation.spendUsd > 0)) return;
    return {
      spendUsd: automation.spendUsd, models: { decision: automation.models.decision },
      jevMaxUsd: decisionCalls.maxUsd, planDigest: decisionCalls.planDigest,
    };
  }
  const ledger = factoryLaunchSpend(ports.store, async (projectKey, threadRef, { kind, planDigest }) => {
    const calls = kind === "decision" ? await readDecisionCalls(projectKey, threadRef) : undefined;
    return calls?.planDigest === planDigest ? calls : readAutomation(projectKey, threadRef);
  });
  return {
    readAutomation,
    reserveSpend: (input: Parameters<typeof ledger.reserveSpend>[0]) => ledger.reserveSpend(input),
    async readRiskAutomation(this: void, projectKey: string, threadRef: string) {
      const automation = await readDecisionCalls(projectKey, threadRef) ?? await readAutomation(projectKey, threadRef);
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
