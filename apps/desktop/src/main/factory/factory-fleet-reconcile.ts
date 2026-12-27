import type { FactoryFleetOwnerPorts } from "@pwragent/owner-core/factory-fleet-owner";
import { factoryFleetGrants, type FactoryFleetBlocker, type FactoryFleetEnrollment } from "@pwragent/shared/factory-fleet";
import type { FactoryProjectSetupRequest, FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import type { FactorySetupGrant, FactorySetupOutcome, FactorySetupPlan } from "@pwragent/shared/setup-proposal";

export interface FactoryFleetSettingsPorts {
  /** Today's limit for this checkout. Zero or undefined holds all paid work. */
  limitUsd(projectKey: string): number | undefined;
  reconciler: {
    plan(projectKey: string): Promise<FactorySetupPlan>;
    apply(plan: FactorySetupPlan, approved: readonly FactorySetupGrant[]): Promise<FactorySetupOutcome>;
  };
  /** The operator's own read and save path, with every check it makes. */
  setup(request: FactoryProjectSetupRequest): Promise<FactoryProjectSetupSnapshot>;
  /** Lowers publication and repair authority. Refuses when the settings changed since the read. */
  lowerAssignment(projectKey: string, change: (assignment: Assignment) => Assignment): Promise<void>;
  lowerAutopilot(projectKey: string): Promise<void>;
}

type Assignment = FactoryProjectSetupSnapshot["assignment"];

/** The parts of a fleet workflow that change one checkout's settings. */
export function createFactoryFleetSettings(
  ports: FactoryFleetSettingsPorts,
): Pick<FactoryFleetOwnerPorts, "readMissingSettings" | "applySettings"> {
  const { reconciler } = ports;

  async function readMissingSettings(projectKey: string): Promise<FactoryFleetBlocker[]> {
    const plan = await reconciler.plan(projectKey);
    return factoryFleetGrants.flatMap((grant) => {
      const reason = plan.prerequisites.find((entry) => entry.grant === grant)?.reason
        ?? (plan.requiredGrants.includes(grant) ? "Not in force on this machine." : undefined);
      return reason ? [{ grant, reason }] : [];
    });
  }

  async function withdraw(projectKey: string, grants: readonly FactorySetupGrant[]): Promise<void> {
    if (!grants.length) return;
    const { assignment, automation, localPolicy } = await ports.setup({ projectKey });
    if (grants.includes("semi_auto") && localPolicy?.autopilotMode === "semi_auto") await ports.lowerAutopilot(projectKey);
    const publication = grants.includes("open_ready_pr") && assignment.openPrAuthority === "auto_ready";
    const repair = grants.includes("repair_push") && automation.repairAuthority === "auto_push";
    if (!publication && !repair) return;
    await ports.lowerAssignment(projectKey, (current) => ({
      ...current,
      ...(publication ? { openPrAuthority: "ask" as const } : {}),
      ...(repair ? { automation: { ...(current.automation ?? automation), repairAuthority: "ask" as const } } : {}),
    }));
  }

  async function applyGrants(projectKey: string, grants: readonly FactorySetupGrant[]): Promise<void> {
    if (!grants.length) return;
    const plan = await reconciler.plan(projectKey);
    const approved = grants.filter((grant) => plan.requiredGrants.includes(grant));
    if (!approved.length) return;
    const outcome = await reconciler.apply(plan, approved);
    if (outcome.status === "stale" || outcome.status === "failed") {
      throw new Error(outcome.remaining[0]?.reason ?? "Factory could not save the settings.");
    }
  }

  /** Reuses the costs this machine's operator confirmed, never a price from another machine. */
  async function confirmCosts(projectKey: string, enrollment: FactoryFleetEnrollment): Promise<void> {
    const { costs } = enrollment;
    if (!costs) return;
    const snapshot = await ports.setup({ projectKey });
    if (!snapshot.tracked) return;
    const { assignment } = snapshot;
    const automation = {
      ...snapshot.automation, ...assignment.automation, models: costs.models, modelOptions: costs.modelOptions,
      spendUsd: enrollment.dailySpendUsd, turnMaxUsd: costs.turnMaxUsd, jevMaxUsd: costs.jevMaxUsd,
    };
    if (automation.paused) return;
    const request = {
      projectKey, expectedRevision: snapshot.revision, assignment: { ...assignment, automation }, tracked: true,
      reattestCosts: true, expectedPlanDigest: costs.planDigest,
    };
    const preview = await ports.setup({ ...request, action: "preview" });
    if (preview.plan.digest !== costs.planDigest) {
      throw new Error("Model costs changed since this machine's operator confirmed them. Confirm them again there.");
    }
    if (preview.plan.holds.length) throw new Error(preview.plan.holds[0]);
    if (assignment.attestedPlanDigest === costs.planDigest
      && assignment.automation?.spendUsd === enrollment.dailySpendUsd
      && assignment.automation.turnMaxUsd === costs.turnMaxUsd
      && assignment.automation.jevMaxUsd === costs.jevMaxUsd) return;
    await ports.setup({ ...request, action: "save" });
  }

  return {
    readMissingSettings,
    async applySettings({ projectKey, apply, withdraw: unwanted, renewCosts, enrollment }) {
      await withdraw(projectKey, unwanted);
      await applyGrants(projectKey, apply.filter((grant) => grant !== "semi_auto"));
      // The operator may have switched automatic work off since, and new costs do not switch it on again.
      if (renewCosts && (await ports.setup({ projectKey })).localPolicy?.autopilotMode === "semi_auto") {
        await confirmCosts(projectKey, enrollment);
      }
      // Automatic work needs a budget first. The next share switches it on.
      if (!apply.includes("semi_auto") || !ports.limitUsd(projectKey)) return;
      await confirmCosts(projectKey, enrollment);
      await applyGrants(projectKey, ["semi_auto"]);
    },
  };
}
