import type {
  FactoryAutopilotEngine,
  FactoryAutopilotGuardState,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  landingRisk,
  type LandingRiskJevOverrides,
  type FactoryRiskAssessment,
  type LandingRisk,
} from "@pwragent/shared/factory-landing-risk";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "@pwragent/shared/factory-projection";
import { isMergeQueueActive } from "@pwragent/shared/pr-merge-queue";
import {
  findHandsOffMatch,
  projectAllowsForgePolling,
  projectMergesPullRequest,
} from "@pwragent/shared/project-forge-automation";
import { evaluateDesktopProviderAutomationPolicy } from "../settings/provider-automation-policy-service";
import { getProjectForgeAutomationIndex } from "../app-server/project-forge-automation-index";
import { assertMergeNotHeld } from "../app-server/thread-dependency-merge-hold";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import {
  GITHUB_MERGE_QUEUE_GATE_QUERY,
  parseGithubMergeQueueGate,
} from "../pr-status/github-merge-queue";
import type { GithubPrFetcher } from "../pr-status/github-pr-fetcher";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { createThreadDependencyStorage } from "../storage/desktop-runtime-storage";

export interface FactoryAutopilotProjectGuardInput {
  projectKey: string;
  repository?: string;
  baseBranch?: string;
  labels?: string[];
  prUrl?: string;
  threadId?: string;
  threadBackend?: string;
}

export type FactoryAutopilotProjectGuards = Pick<
  FactoryAutopilotGuardState,
  "handsOff" | "mergeHeld" | "forgeAutomationPaused"
>;

/**
 * Evaluates Forge Automation guards for a batch of PR lookups while reading
 * `activeMergeHolds()` at most once and caching per-thread PR URL reads across
 * the whole batch (`O(1 + H)` SQLite reads instead of `O(M + M * H)`).
 */
export function evaluateProjectAutopilotGuardsBatch(
  inputs: readonly FactoryAutopilotProjectGuardInput[],
): FactoryAutopilotProjectGuards[] {
  if (inputs.length === 0) return [];
  const index = getProjectForgeAutomationIndex();
  let holdsLoaded = false;
  let holdsError = false;
  let holds: ReturnType<ReturnType<typeof createThreadDependencyStorage>["activeMergeHolds"]> = [];
  const prUrlsByOwner = new Map<string, string[]>();

  const readOwnerPrUrls = (owner: Parameters<ReturnType<typeof getDesktopOverlayStore>["readThreadPullRequestUrls"]>[0]) => {
    const key = `${owner.backend}:${owner.threadId}`;
    const cached = prUrlsByOwner.get(key);
    if (cached !== undefined) return cached;
    const urls = getDesktopOverlayStore().readThreadPullRequestUrls(owner);
    prUrlsByOwner.set(key, urls);
    return urls;
  };

  return inputs.map((input) => {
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
        if (!holdsLoaded) {
          holdsLoaded = true;
          holds = createThreadDependencyStorage().activeMergeHolds();
        }
        if (holdsError) {
          mergeHeld = true;
        } else if (holds.length > 0) {
          assertMergeNotHeld(
            holds,
            { backend: input.threadBackend ?? "codex", threadId: input.threadId ?? "", pullRequest: input.prUrl },
            readOwnerPrUrls,
          );
        }
      } catch {
        if (!holdsLoaded) {
          holdsLoaded = true;
          holdsError = true;
        }
        mergeHeld = true;
      }
    }

    return { handsOff, mergeHeld, forgeAutomationPaused };
  });
}

/**
 * Reads project Forge Automation pauses, hands-off rules, and active merge holds
 * before allowing an automatic enqueue. O(1) index read when no holds exist.
 */
export function evaluateProjectAutopilotGuards(
  input: FactoryAutopilotProjectGuardInput,
): FactoryAutopilotProjectGuards {
  return evaluateProjectAutopilotGuardsBatch([input])[0]!;
}

/**
 * Admits a pull request strictly into GitHub's protected merge queue for one
 * exact commit SHA (`expectedHeadOid`). Refuses repositories without a merge
 * queue and refuses any PR whose head moved since approval.
 */
export async function enqueueAutopilotPullRequest(input: {
  run: Pick<FactoryRun, "repository" | "prUrl">;
  prNumber: number;
  headOid: string;
  githubEnabled: () => boolean;
  github: ForgeCiClient["requestGithub"];
  fetcher: Pick<GithubPrFetcher, "mergePullRequest">;
  now?: () => number;
}): Promise<{ status: "queued" | "blocked" | "already_queued"; reason?: string }> {
  if (!input.githubEnabled()) {
    return { status: "blocked", reason: "GitHub reads are disabled." };
  }
  const [owner = "", repo = ""] = input.run.repository.split("/");
  if (!owner || !repo) {
    return { status: "blocked", reason: `Invalid GitHub repository "${input.run.repository}".` };
  }
  const targetRepo = { provider: "github" as const, host: "github.com", owner, repo };
  const readLiveGate = async (signal?: AbortSignal) => {
    const response = await input.github(
      targetRepo,
      {
        path: "",
        graphql: true,
        body: {
          query: GITHUB_MERGE_QUEUE_GATE_QUERY,
          variables: { owner, repo, number: input.prNumber },
        },
      },
      signal,
    ) as { data?: unknown };
    return parseGithubMergeQueueGate(response?.data);
  };

  const initialGate = await readLiveGate();
  if (!initialGate.open) {
    return { status: "blocked", reason: `Pull request #${input.prNumber} is no longer open.` };
  }
  if (!initialGate.required) {
    return {
      status: "blocked",
      reason: `Base branch ${initialGate.baseRef ?? "target"} does not require a protected GitHub merge queue.`,
    };
  }
  if (!initialGate.headSha || initialGate.headSha.toLowerCase() !== input.headOid.toLowerCase()) {
    return {
      status: "blocked",
      reason: `Pull request head changed before enqueue (expected ${input.headOid.slice(0, 7)}, observed ${initialGate.headSha?.slice(0, 7) ?? "unknown"}).`,
    };
  }
  if (isMergeQueueActive(initialGate.status)) {
    return { status: "already_queued" };
  }

  const prUrl = input.run.prUrl || `https://github.com/${owner}/${repo}/pull/${input.prNumber}`;
  const now = input.now ?? Date.now;
  const result = await input.fetcher.mergePullRequest({
    pullRequest: prUrl,
    method: "merge",
    deadlineAt: now() + 30_000,
    confirmedQueue: {
      stackRead: input.github,
      refresh: async (signal) => {
        const freshGate = await readLiveGate(signal);
        if (!freshGate.open) {
          throw new Error(`Pull request #${input.prNumber} is no longer open.`);
        }
        if (!freshGate.required) {
          throw new Error(`Base branch ${freshGate.baseRef ?? "target"} does not require a protected GitHub merge queue.`);
        }
        if (!freshGate.headSha || freshGate.headSha.toLowerCase() !== input.headOid.toLowerCase()) {
          throw new Error(`Pull request head changed during merge-queue preflight (expected ${input.headOid.slice(0, 7)}).`);
        }
        return {
          gate: freshGate,
          beforeEnqueue: () => {},
        };
      },
    },
  });

  if (result.queued) {
    return { status: "queued" };
  }
  return {
    status: "blocked",
    reason: result.summary || "Pull request was not admitted to a protected GitHub merge queue.",
  };
}

export interface FactoryAutopilotLandingPorts {
  /** Enqueues a pull request into GitHub's protected merge queue for exact commit headOid. */
  enqueuePullRequest?: (input: {
    run: FactoryRun;
    prNumber: number;
    headOid: string;
    baseOid?: string;
  }) => Promise<{ status: "queued" | "blocked" | "already_queued"; reason?: string }>;

  /** Evaluates hands-off, merge holds, and Forge Automation pause guards before enqueueing. */
  readGuards?: (run: FactoryRun) => Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
    | Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;

  /** Optional provider automation restriction check (defaults to the main evaluator for codex). */
  providerAutomationBlockedReason?: (run: FactoryRun) => string | undefined;

  /**
   * Optional singleton per-repo Refinery authority check. When provided and
   * returning `authorized: false`, automatic merge-queue enqueue fails closed.
   */
  isRefineryAuthorized?: (
    run: FactoryRun,
  ) => Promise<{ authorized: boolean; detail?: string }> | { authorized: boolean; detail?: string };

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
    assessed?: { assessment: FactoryRiskAssessment; risk: LandingRisk; changedFiles: string[] };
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
    const enqueuePullRequest = ports.enqueuePullRequest;
    if (!enqueuePullRequest) return;
    // Hard safety guard: observe and off modes NEVER enqueue.
    if (run.policy.autopilot.mode !== "enforce") return;

    for (const effect of transition.effects) {
      if (effect.kind !== "enqueue") continue;
      // Double-check seats at this exact commit before calling the forge.
      if (!run.seats || run.seats.commitOid !== effect.headOid || !run.seats.satisfied) continue;

      const providerBlocked = ports.providerAutomationBlockedReason
        ? ports.providerAutomationBlockedReason(run)
        : (() => {
            const policy = evaluateDesktopProviderAutomationPolicy({
              provider: "codex",
              callerOrigin: "factory",
            });
            return policy.decision === "require_human_dispatch"
              ? (policy.reason ?? "Codex requires direct operator dispatch.")
              : undefined;
          })();
      if (providerBlocked) {
        engine.applyEvent(run.projectKey, run.id, {
          kind: "enqueue_failed",
          headOid: effect.headOid,
          reason: providerBlocked,
          at: now(),
        });
        ports.onError?.("Factory Autopilot blocked by provider automation policy", {
          runId: run.id,
          prNumber: effect.prNumber,
          reason: providerBlocked,
        });
        continue;
      }

      if (ports.isRefineryAuthorized) {
        const refinery = await ports.isRefineryAuthorized(run);
        if (!refinery.authorized) {
          const reason = refinery.detail || "Refinery authority for this repository is held by another host.";
          engine.applyEvent(run.projectKey, run.id, {
            kind: "enqueue_failed",
            headOid: effect.headOid,
            reason,
            at: now(),
          });
          ports.onError?.("Factory Autopilot skipped autonomous enqueue without Refinery authority", {
            runId: run.id,
            prNumber: effect.prNumber,
            reason,
          });
          continue;
        }
      }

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
        const result = await enqueuePullRequest({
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
    assessed?: { assessment: FactoryRiskAssessment; risk: LandingRisk; changedFiles: string[] };
  }): Promise<FactoryAutopilotTransitionResult> {
    const risk = input.assessed?.risk ?? landingRisk(input.change, input.evidence, input.rollupPassed ?? false, input.jevOverrides);
    const jevMissing = !input.assessed && (!input.jevOverrides?.alignment || !input.jevOverrides?.errorDetection);
    // When Jev is present, low === high; when missing, range.bands[1] is the stricter bound.
    const band = input.assessed?.assessment.band ?? (jevMissing ? risk.range.bands[1] : risk.range.bands[0]);
    const score = jevMissing ? risk.range.high : risk.range.low;

    const existing = engine.readRun(input.projectKey, input.runId);
    const extraGuards = existing && ports.readGuards
      ? await ports.readGuards(existing)
      : undefined;

    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "risk_assessed",
      filesIncomplete: input.change.truncated || input.change.files.length !== input.change.changedFiles,
      commitOid: input.commitOid,
      baseOid: input.assessed?.assessment.baseOid ?? input.evidence?.revision?.baseOid ?? existing?.baseOid,
      changedFiles: input.assessed?.changedFiles ?? input.change.files.flatMap(({ path, previousPath }) =>
        previousPath ? [previousPath, path] : [path]),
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
