import type {
  FactoryAutopilotEngine,
  FactoryAutopilotGuardState,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  landingRisk,
  type LandingRiskJevOverrides,
} from "@pwragent/shared/factory-landing-risk";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import {
  findHandsOffMatch,
  projectAllowsForgePolling,
  projectMergesPullRequest,
} from "@pwragent/shared/project-forge-automation";
import { getProjectForgeAutomationIndex } from "../app-server/project-forge-automation-index";
import { assertMergeNotHeld } from "../app-server/thread-dependency-merge-hold";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createThreadDependencyStorage } from "../storage/desktop-runtime-storage";

export interface FactoryAutopilotProjectGuardInput {
  projectKey: string;
  repository?: string;
  baseBranch?: string;
  labels?: string[];
  prUrl?: string;
  threadId?: string;
}

/**
 * Reads project Forge Automation pauses, hands-off rules, and active merge holds
 * before allowing an automatic enqueue. O(1) index read when no holds exist.
 */
export function evaluateProjectAutopilotGuards(
  input: FactoryAutopilotProjectGuardInput,
): Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused"> {
  const index = getProjectForgeAutomationIndex();
  const automation = index.get(input.projectKey);
  const baseBranch = input.baseBranch ?? "main";
  const forgeAutomationPaused = !projectAllowsForgePolling(automation)
    || !projectMergesPullRequest(automation, baseBranch);

  let handsOff = false;
  if (input.repository) {
    const [org = "", repo = ""] = input.repository.split("/");
    handsOff = Boolean(findHandsOffMatch(automation, { org, repo, labels: input.labels ?? [] }));
  }

  let mergeHeld = false;
  if (input.prUrl || input.threadId) {
    try {
      const dependencies = createThreadDependencyStorage();
      const holds = dependencies.activeMergeHolds();
      if (holds.length > 0) {
        assertMergeNotHeld(
          holds,
          { backend: "codex", threadId: input.threadId ?? "", pullRequest: input.prUrl },
          (owner) => getDesktopOverlayStore().readThreadPullRequestUrls(owner),
        );
      }
    } catch {
      mergeHeld = true;
    }
  }

  return { handsOff, mergeHeld, forgeAutomationPaused };
}

export interface FactoryAutopilotLandingPorts {
  /** Enqueues a pull request into GitHub's protected merge queue for exact commit headOid. */
  enqueuePullRequest(input: {
    run: FactoryRun;
    prNumber: number;
    headOid: string;
    baseOid?: string;
  }): Promise<{ status: "queued" | "blocked" | "already_queued"; reason?: string }>;

  /** Evaluates hands-off, merge holds, and Forge Automation pause guards before enqueueing. */
  readGuards?: (run: FactoryRun) => Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
    | Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;

  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotLanding {
  handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void>;
  assessPullRequestRisk(input: {
    projectKey: string;
    runId: string;
    commitOid: string;
    change: FactoryChangeSummary;
    evidence?: FactoryEvidenceSnapshot;
    rollupPassed?: boolean;
    jevOverrides?: LandingRiskJevOverrides;
  }): Promise<FactoryAutopilotTransitionResult>;
}

/**
 * Connects Factory Autopilot's Slice 3 seat assessment and automatic enqueue
 * (`enqueue` side effect) to Warp landing risk and GitHub's protected merge
 * queue. Respects branch protection, hands-off rules, merge holds, Forge
 * Automation pauses, and never acts in observe or off mode.
 */
export function createFactoryAutopilotLanding(
  engine: FactoryAutopilotEngine,
  ports: FactoryAutopilotLandingPorts,
): FactoryAutopilotLanding {
  const now = ports.now ?? Date.now;
  const enqueuedHeads = new Set<string>();

  async function handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void> {
    const { run } = transition;
    // Hard safety guard: observe and off modes NEVER enqueue.
    if (run.policy.autopilot.mode !== "enforce") return;

    for (const effect of transition.effects) {
      if (effect.kind !== "enqueue") continue;
      // Double-check seats at this exact commit before calling the forge.
      if (!run.seats || run.seats.commitOid !== effect.headOid || !run.seats.satisfied) continue;

      if (ports.readGuards) {
        const guards = await ports.readGuards(run);
        if (guards.forgeAutomationPaused || guards.handsOff || guards.mergeHeld) {
          const reason = guards.forgeAutomationPaused
            ? "Forge Automation is paused for this project"
            : guards.handsOff
              ? "Hands-off rule prevents automatic enqueue"
              : "Active merge hold prevents enqueue";
          engine.applyEvent(run.projectKey, run.id, {
            kind: "enqueue_failed",
            headOid: effect.headOid,
            reason,
            at: now(),
          }, guards);
          continue;
        }
      }

      const key = `${run.id}:${effect.headOid}`;
      if (enqueuedHeads.has(key)) continue;
      enqueuedHeads.add(key);

      try {
        const result = await ports.enqueuePullRequest({
          run,
          prNumber: effect.prNumber,
          headOid: effect.headOid,
          baseOid: effect.baseOid,
        });
        if (result.status === "blocked") {
          enqueuedHeads.delete(key);
          const reason = result.reason || "GitHub merge queue rejected automatic enqueue";
          engine.applyEvent(run.projectKey, run.id, {
            kind: "enqueue_failed",
            headOid: effect.headOid,
            reason,
            at: now(),
          });
          ports.onError?.("Factory Autopilot enqueue blocked by forge", {
            runId: run.id,
            prNumber: effect.prNumber,
            reason,
          });
        }
      } catch (error) {
        enqueuedHeads.delete(key);
        const reason = error instanceof Error ? error.message : String(error);
        engine.applyEvent(run.projectKey, run.id, {
          kind: "enqueue_failed",
          headOid: effect.headOid,
          reason,
          at: now(),
        });
        ports.onError?.("Factory Autopilot enqueue failed", {
          runId: run.id,
          prNumber: effect.prNumber,
          error: reason,
        });
      }
    }
  }

  async function assessPullRequestRisk(input: {
    projectKey: string;
    runId: string;
    commitOid: string;
    change: FactoryChangeSummary;
    evidence?: FactoryEvidenceSnapshot;
    rollupPassed?: boolean;
    jevOverrides?: LandingRiskJevOverrides;
  }): Promise<FactoryAutopilotTransitionResult> {
    const risk = landingRisk(input.change, input.evidence, input.rollupPassed ?? false, input.jevOverrides);
    const jevMissing = !input.jevOverrides?.alignment || !input.jevOverrides?.errorDetection;
    // When Jev is present, low === high; when missing, range.bands[1] is the stricter bound.
    const band = jevMissing ? risk.range.bands[1] : risk.range.bands[0];
    const score = jevMissing ? risk.range.high : risk.range.low;

    const existing = engine.readRun(input.projectKey, input.runId);
    const extraGuards = existing && ports.readGuards
      ? await ports.readGuards(existing)
      : undefined;

    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "risk_assessed",
      commitOid: input.commitOid,
      changedFiles: input.change.files.map((file) => file.path),
      band,
      score,
      jevMissing,
      sensitiveMatches: risk.sensitive,
      at: now(),
    }, extraGuards);

    if (transition.changed) await handleTransition(transition);
    return transition;
  }

  return {
    handleTransition,
    assessPullRequestRisk,
  };
}
