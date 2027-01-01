import { handleFactoryPortfolio, portfolioAuthorized, portfolioStorage, portfolioReadiness } from "./factory-portfolio";
import { factoryWorkerGrants } from "./factory-worker-grants";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { isAtlassianMcpConnection } from "@pwragent/shared/atlassian-mcp";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { getDesktopAppServerService } from "../app-server/desktop-app-server-service";
import type { FactoryOwnerPort } from "../federation/owner-access";
import { getMainLogger } from "../log";
import type { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import type { OwnerHostServices } from "../owner-host";
import { mergeFactoryGithubHead } from "./factory-pull-request-actions";
import { getDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { readOwnerFactoryCost } from "./factory-cost";
import {
  createFactoryDeliveryLoopStorage,
  createFactoryPrivatePrReviewStorage,
} from "../storage/factory-admission-storage";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  dedupeProjectSkills,
  type FactoryProjectSetupSnapshot,
  type FactoryProjectWorkflowAssignment,
} from "@pwragent/shared/factory-workflow";
import type { FactoryDayBudget } from "@pwragent/shared/factory-budget";
import { readFactoryRepoSkills } from "./factory-local-threads";
import type { FactoryDeliveryLoopRuntime } from "./factory-delivery-loop-runtime";
import type { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import { findLinearIssueListingTool, isEnabledLinearConnection } from "./factory-delivery-loop-linear";
import { findJiraSearchTool } from "./factory-tracker-atlassian";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";
import { createThreadReviewStorage } from "../storage/desktop-runtime-storage";
import { getThreadTodoService } from "../thread-todos/thread-todo-runtime";
import {
  createFactoryAgentToolsHandler,
  resolveFactoryPrReviewCoverage,
  type FactoryAgentToolsDeps,
  type FactoryDispatchThreadResult,
  type FactoryOwningThreadReviewResult,
} from "./factory-agent-tools-service";
import type { FactoryAutopilotLanding } from "./factory-autopilot-landing";
import { evaluateProjectAutopilotGuards } from "./factory-autopilot-landing";
import {
  fetchGithubPrLiveSnapshot,
  parseGithubRepositorySlug,
} from "./factory-autopilot-live-pr";
import { createFactoryRiskAssessor, type FactoryRiskPorts } from "./factory-risk-assessment";
import type { FactoryAutopilotRuntime } from "./factory-autopilot-runtime";
import {
  createFactoryConditionalMergeCoordinator,
  type ConditionalMergeCoordinator,
  type ConditionalMergeCoordinatorPorts,
} from "./factory-conditional-merge-coordinator";
import { factoryDecisionAuthority, type FactoryDecisionSpending } from "./factory-decision-authority";
import type { FactoryPrivatePrReview } from "./factory-private-pr-review";
import type { EvaluateFactoryReviewCoverage } from "./factory-review-coverage-runtime";

const log = getMainLogger("pwragent:factory-tools");

export interface WireOwnerFactoryToolsOptions extends FactoryDecisionSpending {
  host: OwnerHostServices;
  registry: DesktopBackendRegistry;
  service: ReturnType<typeof getDesktopAppServerService>;
  settings: DesktopSettingsService;
  federationRuntime: FactoryOwnerPort;
  decisionHandler: Pick<OpenAIDecisionsService, "invokeFactoryAssessment">;
  factoryAutopilot?: FactoryAutopilotRuntime;
  readPublicationAuthority?: ConditionalMergeCoordinatorPorts["readPublicationAuthority"];
  factoryLeaseHeld?: () => boolean;
  getDeliveryLoop?: () => FactoryDeliveryLoopRuntime | undefined;
  readFleet?: FactoryAgentToolsDeps["readFleet"];
  mcpGateway?: Pick<McpConnectionGatewayService, "peekConnectionDiscovery">;
  factoryAutopilotLanding?: FactoryAutopilotLanding;
  factoryPrivatePrReview?: FactoryPrivatePrReview;
  evaluateReviewCoverage?: EvaluateFactoryReviewCoverage;
  recordTerminalPrLifecycle: (prUrl: string, lifecycle: "closed" | "merged") => void;
  ownerSubscriptions: Set<() => void>;
}

function reviewMatchesRepositoryPr(review: ThreadReview, repository: string, prNumber: number): boolean {
  const [owner = "", repo = ""] = repository.split("/");
  const named = review.context?.pullRequests?.length
    ? review.context.pullRequests
    : review.context?.pullRequest ? [review.context.pullRequest] : [];
  return named.some((candidate) =>
    candidate.provider === "github.com"
    && candidate.org.toLowerCase() === owner.toLowerCase()
    && candidate.repo.toLowerCase() === repo.toLowerCase()
    && candidate.number === prNumber,
  );
}

export function parseGithubCompareForStaleness(
  raw: { status?: unknown; files?: Array<{ filename?: string }> } | undefined,
): { files: string[]; truncated: boolean } | undefined {
  if (!raw || !Array.isArray(raw.files)) return undefined;
  // GitHub 3-dot compare computes merge-base(base, head)..head; force-pushes,
  // amends, or resets ("diverged" / "behind") drop reverted changes from `files`.
  // Fail closed unless GitHub confirms linear "ahead" or "identical".
  if (raw.status !== "ahead" && raw.status !== "identical") return undefined;
  const files = raw.files
    .map((entry) => (typeof entry?.filename === "string" ? entry.filename : ""))
    .filter(Boolean);
  return { files, truncated: raw.files.length >= 300 };
}

export function forwardBackendNotificationToConditionalMerge(
  event: Pick<AgentEvent, "backend" | "notification" | "federationTarget">,
  conditionalMerge: Pick<ConditionalMergeCoordinator, "observeTurnEvent" | "observeThreadReviewSettled">,
): void {
  const method = event.notification.method;
  const params = (event.notification.params ?? {}) as Record<string, unknown>;
  const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
  if (!threadId) return;
  const instanceId = event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined;

  if (method === "thread/archived") {
    void conditionalMerge.observeTurnEvent({
      ...(instanceId ? { instanceId } : {}),
      backend: event.backend,
      threadId,
      status: "archived",
    }).catch(() => undefined);
    return;
  }
  if (method === "thread/turnQueue/updated") {
    const queueEntryId = typeof params.queueEntryId === "string" ? params.queueEntryId : undefined;
    const status = typeof params.status === "string" ? params.status : undefined;
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    if (queueEntryId && (status === "started" || status === "cancelled" || status === "failed")) {
      void conditionalMerge.observeTurnEvent({
        ...(instanceId ? { instanceId } : {}),
        backend: event.backend,
        threadId,
        queueEntryId,
        turnId,
        status: status === "started" ? "started" : status === "cancelled" ? "cancelled" : "failed",
      }).catch(() => undefined);
    }
    return;
  }
  if (
    method === "turn/completed"
    || method === "turn/failed"
    || method === "turn/cancelled"
    || method === "turn/interrupted"
  ) {
    const turn = params.turn as { id?: string; status?: unknown } | undefined;
    const turnId = turn?.id ?? (typeof params.turnId === "string" ? params.turnId : undefined);
    let status: "completed" | "failed" | "interrupted" | "cancelled";
    if (method === "turn/failed") {
      status = "failed";
    } else if (method === "turn/cancelled") {
      status = "cancelled";
    } else if (method === "turn/interrupted") {
      status = "interrupted";
    } else {
      const turnStatus = typeof turn?.status === "string" ? turn.status : undefined;
      if (turnStatus === "interrupted") status = "interrupted";
      else if (turnStatus === "cancelled" || turnStatus === "canceled") status = "cancelled";
      else if (turnStatus === "failed") status = "failed";
      else status = "completed";
    }
    void conditionalMerge.observeTurnEvent({
      ...(instanceId ? { instanceId } : {}),
      backend: event.backend,
      threadId,
      turnId,
      status,
    }).catch(() => undefined);
    return;
  }
  if (method === "item/completed") {
    const item = params.item as { type?: string } | undefined;
    if (item?.type === "exitedReviewMode") {
      void conditionalMerge.observeThreadReviewSettled?.({
        ...(instanceId ? { instanceId } : {}),
        backend: event.backend,
        threadId,
      }).catch(() => undefined);
    }
  }
}

export async function resolveOwnerFactoryBudgetRead(
  budget: FactoryDayBudget,
  assignment: FactoryProjectWorkflowAssignment | undefined,
  readSetup: () => Promise<FactoryProjectSetupSnapshot | undefined>,
) {
  const isPrLate = assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID;
  const codingMode = isPrLate ? assignment?.automation?.codingBudgetMode : undefined;
  if (codingMode === "unlimited") {
    const setup = await readSetup().catch(() => undefined);
    if (setup && (setup.workflow.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || setup.workflow.prMode !== "late")) {
      return { budget };
    }
    if (setup?.codingBudget?.mode === "capped") {
      return {
        budget,
        ...(setup.assignment.attestedPlanDigest && setup.automation.spendUsd > 0
          ? { turnMaxUsd: setup.automation.turnMaxUsd } : {}),
      };
    }
    const holdReason = setup?.codingBudget?.effectiveUnlimited === true
      ? undefined
      : (setup?.codingBudget?.holdReason ?? "Unable to verify subscription eligibility for unlimited coding.");
    return {
      budget,
      codingBudgetMode: "unlimited" as const,
      ...(holdReason ? { codingBudgetHoldReason: holdReason } : {}),
    };
  }
  return {
    budget,
    // Without confirmed costs and a daily limit in PR Late Project setup, no coding turn is reserved at all.
    ...(isPrLate && assignment.attestedPlanDigest && (assignment.automation?.spendUsd ?? 0) > 0
      ? { turnMaxUsd: assignment.automation?.turnMaxUsd } : {}),
  };
}

export function wireOwnerFactoryTools(options: WireOwnerFactoryToolsOptions): {
  conditionalMerge?: ConditionalMergeCoordinator;
} {
  const {
    host,
    registry,
    service,
    settings,
    federationRuntime,
    decisionHandler,
    factoryAutopilot,
    factoryAutopilotLanding,
    recordTerminalPrLifecycle,
    ownerSubscriptions,
  } = options;

  const hasServiceCoverageEvaluator = typeof service.evaluateFactoryReviewCoverage === "function";
  const usingServiceCoverageEvaluator = !options.evaluateReviewCoverage && hasServiceCoverageEvaluator;
  const evaluateReviewCoverage: EvaluateFactoryReviewCoverage | undefined = options.evaluateReviewCoverage
    ?? (hasServiceCoverageEvaluator
      ? (request) => service.evaluateFactoryReviewCoverage(request)
      : undefined);

  const PROJECT_DIR_MISS_TTL_MS = 30_000;
  const projectDirByKey = new Map<string, string>();
  const projectDirMissAt = new Map<string, number>();
  let inFlightProjectDirLookup: Promise<void> | undefined;
  const rememberProjectDir = (projectKey: string, projectPath: string): void => {
    projectDirMissAt.delete(projectKey);
    if (projectDirByKey.has(projectKey)) projectDirByKey.delete(projectKey);
    projectDirByKey.set(projectKey, projectPath);
    while (projectDirByKey.size > 128) {
      const oldest = projectDirByKey.keys().next().value;
      if (oldest === undefined) break;
      projectDirByKey.delete(oldest);
    }
  };
  const rememberProjectDirMiss = (projectKey: string, at: number): void => {
    if (projectDirMissAt.has(projectKey)) projectDirMissAt.delete(projectKey);
    projectDirMissAt.set(projectKey, at);
    while (projectDirMissAt.size > 128) {
      const oldest = projectDirMissAt.keys().next().value;
      if (oldest === undefined) break;
      projectDirMissAt.delete(oldest);
    }
  };
  const resolveProjectDirForCoverage = async (projectKey: string): Promise<string | undefined> => {
    const cached = projectDirByKey.get(projectKey);
    if (cached) return cached;
    if (usingServiceCoverageEvaluator || !evaluateReviewCoverage) return undefined;
    const missedAt = projectDirMissAt.get(projectKey);
    if (missedAt !== undefined && Date.now() - missedAt < PROJECT_DIR_MISS_TTL_MS) return undefined;
    if (!inFlightProjectDirLookup) {
      inFlightProjectDirLookup = service.listFactoryProjects()
        .then((projects) => {
          for (const project of projects) rememberProjectDir(project.key, project.path);
        })
        .catch(() => undefined)
        .finally(() => {
          inFlightProjectDirLookup = undefined;
        });
    }
    await inFlightProjectDirLookup;
    const resolved = projectDirByKey.get(projectKey);
    if (!resolved) rememberProjectDirMiss(projectKey, Date.now());
    return resolved;
  };

  const hasLiveReviewForPr = (repository: string, prNumber: number): boolean => {
    if (typeof registry.reviewsInProgress !== "function") return false;
    const [owner = "", repo = ""] = repository.split("/");
    for (const live of registry.reviewsInProgress()) {
      const named = live.context?.pullRequests?.length
        ? live.context.pullRequests
        : live.context?.pullRequest ? [live.context.pullRequest] : [];
      if (named.some((candidate) =>
        candidate.provider === "github.com"
        && candidate.org.toLowerCase() === owner.toLowerCase()
        && candidate.repo.toLowerCase() === repo.toLowerCase()
        && candidate.number === prNumber
      )) {
        return true;
      }
    }
    return false;
  };

  // A Factory review runs as a managed review in the PR's owning thread, here
  // or on its peer, so the ThreadReview it records feeds Factory coverage.
  const startManagedPrReview = async (target: {
    backend: AppServerBackendKind;
    threadId: string;
    instanceId?: string;
    prUrl: string;
  }): Promise<FactoryOwningThreadReviewResult> => {
    const request = {
      backend: target.backend,
      threadId: target.threadId,
      target: { type: "pullRequest" as const, url: target.prUrl },
    };
    if (target.instanceId) {
      const response = await federationRuntime
        .remoteBackend({ scope: "remote", instanceId: target.instanceId })
        .startReview(request);
      return { status: "started", reviewThreadId: response.reviewThreadId, turnId: response.turnId };
    }
    const submitted = await registry.submitReview(request);
    return submitted.status === "started"
      ? { status: "started", reviewThreadId: submitted.response.reviewThreadId, turnId: submitted.response.turnId }
      : { status: "scheduled", pendingReviewId: submitted.pendingReviewId };
  };

  const readLivePrSnapshot: NonNullable<FactoryRiskPorts["readLivePrSnapshot"]> = async ({ repository, prNumber, includePatch }) => {
    if (!settings.isForgeEnabled("github")) return undefined;
    return await fetchGithubPrLiveSnapshot({
      requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
      repository,
      prNumber,
      includePatch,
    });
  };

  const resolveDecisionAuthority = factoryDecisionAuthority(settings, options);
  const riskPorts: FactoryRiskPorts = {
    readLivePrSnapshot,
    resolveDecisionAuthority,
    invokeFactoryAssessment: (caller, authority, input) =>
      decisionHandler.invokeFactoryAssessment(
        { backend: isAppServerBackendKind(caller.backend) ? caller.backend : "codex", threadId: caller.threadId },
        authority, input, AbortSignal.timeout(45_000),
      ),
  };
  const assessRisk = createFactoryRiskAssessor(riskPorts);

  const readThreadReviewsForPr = (params: {
    repository: string;
    prNumber: number;
    linkedThreads: readonly { threadRef: string; instanceId?: string }[];
  }): ThreadReview[] => {
    try {
      const localThreads: Array<{ backend: AppServerBackendKind; threadId: string }> = [];
      const seenThreads = new Set<string>();
      for (const linked of params.linkedThreads) {
        if (linked.instanceId) continue;
        const parsed = parseThreadUrl(linked.threadRef);
        if (!parsed?.backend || !parsed.threadId) continue;
        const key = `${parsed.backend}:${parsed.threadId}`;
        if (seenThreads.has(key)) continue;
        seenThreads.add(key);
        localThreads.push({ backend: parsed.backend, threadId: parsed.threadId });
      }
      if (localThreads.length === 0) return [];
      const store = createThreadReviewStorage();
      const reviews: ThreadReview[] = [];
      const seen = new Set<string>();
      for (const thread of localThreads) {
        let count = 0;
        for (const review of store.iterate({ backend: thread.backend, threadId: thread.threadId, status: "all" })) {
          count += 1;
          if (count > 20) break;
          if (seen.has(review.id)) continue;
          if (!reviewMatchesRepositoryPr(review, params.repository, params.prNumber)) continue;
          seen.add(review.id);
          reviews.push(review);
        }
      }
      return reviews;
    } catch {
      return [];
    }
  };

  const readPrivatePrReviewsForPr = (params: { repository: string; prNumber: number }) => {
    try {
      if (options.factoryPrivatePrReview) {
        return options.factoryPrivatePrReview.listForPr(params.repository, params.prNumber);
      }
      return createFactoryPrivatePrReviewStorage().listForPr(params.repository, params.prNumber);
    } catch {
      return [];
    }
  };

  const mergePullRequest = async (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    headOid: string;
    method: "squash" | "merge" | "rebase";
  }): Promise<{ merged: boolean; queued?: boolean; summary: string }> => {
    if (!settings.isForgeEnabled("github")) {
      throw new Error("GitHub mutations are disabled in Settings.");
    }
    const live = await fetchGithubPrLiveSnapshot({
      requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
      repository: params.repository,
      prNumber: params.prNumber,
    });
    if (!live || live.lifecycle !== "open" || live.draft) {
      return {
        merged: false,
        summary: !live
          ? `Could not confirm PR #${params.prNumber} on GitHub.`
          : live.draft
            ? `PR #${params.prNumber} is a draft.`
            : `PR #${params.prNumber} is already ${live.lifecycle}.`,
      };
    }
    if (!live.headOid || live.headOid.toLowerCase() !== params.headOid.toLowerCase()) {
      return {
        merged: false,
        summary: `PR #${params.prNumber} head moved from ${params.headOid.slice(0, 7)} to ${live.headOid?.slice(0, 7) ?? "unknown"} before merge.`,
      };
    }
    const result = await mergeFactoryGithubHead(params.prUrl, params.headOid, params.method, () => {});
    if (result.queued) {
      return { merged: false, queued: true, summary: result.summary };
    }
    recordTerminalPrLifecycle(params.prUrl, "merged");
    return { merged: true, queued: false, summary: result.summary };
  };

  const conditionalMerge = factoryAutopilot
    ? createFactoryConditionalMergeCoordinator(factoryAutopilot.engine, {
        readPublicationAuthority: options.readPublicationAuthority,
        readPolicy: async (projectKey) => {
          const { policy, warnings } = await factoryAutopilot.readPolicy(projectKey);
          if (warnings?.length) throw new Error("Resolve Factory policy warnings before automatic merge.");
          return policy;
        },
        readGuards: (run, observation) => evaluateProjectAutopilotGuards({
          baseBranch: observation.baseBranch,
          labels: observation.labels,
          threadBackend: run.conditionalMergeGate?.threadBackend,
          projectKey: run.projectKey,
          repository: run.repository,
          prUrl: run.prUrl,
          threadId: run.conditionalMergeGate?.threadId,
        }),
        readLiveObservation: async (gate, run, turnOutcomeOverride) => {
          const live = await readLivePrSnapshot({
            repository: gate.repository, prNumber: gate.prNumber, includePatch: true,
          }).catch(() => undefined);
          const headOid = live?.headOid?.toLowerCase();
          const [owner = "", repo = ""] = gate.repository.split("/");
          let projection = owner && repo
            ? await service.readFactoryProject({
                projectKey: gate.projectKey,
                repository: repo,
                refresh: true,
              }).catch(() => undefined)
            : undefined;
          // Inventory rollups can be green while a queued workflow has no check runs yet.
          if (projection?.repository.id && repo) {
            projection = await service.readFactoryProject({
              projectKey: gate.projectKey,
              repository: repo,
              refresh: true,
              selection: { repositoryId: projection.repository.id, number: gate.prNumber },
            }).catch(() => undefined);
          }
          const prRow = projection?.pullRequests.find((entry) => entry.number === gate.prNumber);
          const selectedEvidence = projection?.selected?.kind === "observed"
            && projection.selected.evidence.pullRequest.number === gate.prNumber ? projection.selected.evidence : undefined;
          const selectedHead = selectedEvidence?.revision?.headOid?.toLowerCase();
          const prRowHead = prRow?.revision?.headOid?.toLowerCase();
          const mapEvidenceCi = (
            ci: NonNullable<typeof selectedEvidence>["ci"],
          ): "passed" | "failed" | "pending" | "absent" | "conflict" =>
            ci === "passed" ? "passed"
              : ci === "failed" ? "failed"
                : ci === "pending" ? "pending"
                  : ci === "conflict" ? "conflict"
                    : "absent";
          let checksState: "passed" | "failed" | "pending" | "absent" | "conflict" | undefined;
          let checksHeadOid: string | undefined;
          if (selectedEvidence && selectedHead && (!headOid || selectedHead === headOid)) {
            checksState = selectedEvidence.ci === "inconclusive" && selectedEvidence.completeHeadRollup && live?.checksPassedAtHead
              ? "passed" : mapEvidenceCi(selectedEvidence.ci);
            checksHeadOid = selectedHead;
          } else if (prRow?.activity?.checks && prRowHead) {
            checksState = prRow.activity.checks;
            checksHeadOid = prRowHead;
          } else if (selectedEvidence) {
            checksState = mapEvidenceCi(selectedEvidence.ci);
            checksHeadOid = selectedHead;
          }

          const boardThreads = prRow?.localState?.threads ?? [];
          const gateThreadEntry = {
            threadRef: gate.threadRef,
            ...(gate.threadInstanceId ? { instanceId: gate.threadInstanceId } : {}),
          };
          const linkedThreads = boardThreads.some((entry) => entry.threadRef === gate.threadRef)
            ? boardThreads
            : [...boardThreads, gateThreadEntry];
          const reviews = readThreadReviewsForPr({
            repository: gate.repository,
            prNumber: gate.prNumber,
            linkedThreads,
          });
          const turnDone = gate.status === "waiting_review_and_ci" || turnOutcomeOverride === "completed";
          const liveReviewRunning = prRow?.localState?.managedReview === "running"
            || hasLiveReviewForPr(gate.repository, gate.prNumber);
          const agentRunning = !turnDone ? true : prRow?.localState?.agentRunning;
          const baseOid = live?.baseOid?.toLowerCase();
          const projectDir = await resolveProjectDirForCoverage(gate.projectKey);
          const privateReviews = readPrivatePrReviewsForPr({
            repository: gate.repository,
            prNumber: gate.prNumber,
          });
          const coverageResolution = await resolveFactoryPrReviewCoverage({
            repository: gate.repository,
            prNumber: gate.prNumber,
            projectKey: gate.projectKey,
            ...(projectDir ? { projectDir } : {}),
            currentHeadSha: headOid,
            baseSha: baseOid,
            reviews,
            privateReviews,
            run,
            // A GitHub approval fills a human seat. It cannot replace independent review.
            githubApprovals: [],
            linkedThreads,
            agentRunning: agentRunning || liveReviewRunning,
            liveReviewRunning,
            boardLocalState: prRow?.localState
              ? {
                  headOid: prRowHead,
                  managedReview: prRow.localState.managedReview,
                  openReviewFindings: prRow.localState.openReviewFindings,
                  reviewCoverage: prRow.localState.reviewCoverage,
                }
              : undefined,
            waitForModel: true,
            evaluateReviewCoverage: gate.publication ? undefined : evaluateReviewCoverage,
          });
          const reviewedHeadOid = gate.publication && baseOid && gate.publishedBaseOid === baseOid
            ? gate.reviewedHeadOid : undefined;
          const exactReview = coverageResolution.settledReviews.some((review) =>
            review.status === "handled" && review.openFindings === 0 && review.headCommit === headOid,
          ) || (run.review.settled && run.review.lastReviewedHeadOid === headOid);
          const coversHead = Boolean(headOid) && !liveReviewRunning && !reviews.some((review) =>
            review.couldNotRun && review.context?.headCommit?.toLowerCase() === headOid && review.status === "open",
          ) && (gate.publication
            ? reviewedHeadOid === headOid || exactReview
            : coverageResolution.coversCurrentHead);
          const openBlockers = coverageResolution.openBlockers
            + Math.max(run.review.pendingComments?.length ?? 0, live?.reviewComments.length ?? 0);

          const lifecycle = live?.lifecycle;
          const draft = live?.draft;
          const checksReadyForAssessment = Boolean(headOid) && checksHeadOid === headOid && checksState === "passed";
          const readyForRiskAssessment =
            turnDone
            && lifecycle === "open"
            && !draft
            && Boolean(headOid && live?.baseOid)
            && coversHead
            && openBlockers === 0
            && checksReadyForAssessment;

          const { assessment, changedFiles, decision } = await assessRisk({
            projectKey: gate.projectKey, repository: gate.repository, prNumber: gate.prNumber, prUrl: gate.prUrl,
            threadRef: gate.threadRef, caller: { backend: gate.threadBackend, threadId: gate.threadId },
            policy: (await factoryAutopilot.readPolicy(gate.projectKey)).policy,
            live, run, evidence: selectedEvidence,
            reviewedHeadOid,
            reviewCoverage: coverageResolution.coverage,
            coverageAnchorReviewId: coverageResolution.coverageAnchorReviewId,
            settledReviews: coverageResolution.settledReviews,
            ready: readyForRiskAssessment && !agentRunning,
          });
          // Keep the GitHub response schemas and Zod out of headless startup.
          const requirements = headOid && baseOid && readyForRiskAssessment
            ? await import("./factory-merge-requirements")
              .then(({ readFactoryMergeRequirements }) => readFactoryMergeRequirements({
                repository: gate.repository, prNumber: gate.prNumber, headOid, baseOid,
                requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
              }))
              .catch(() => ({ requirementsError: "Unable to verify required checks, repository rules or approvals. Check GitHub access and refresh the PR." }))
            : undefined;
          return {
            lifecycle,
            draft,
            headOid,
            checksHeadOid,
            checksState,
            mergeableState: live?.mergeableState,
            reviewDecision: live?.reviewDecision ?? prRow?.activity?.review,
            independentReviewCoversHead: coversHead,
            openReviewBlockers: openBlockers,
            liveReviewRunning,
            agentRunning,
            changedFiles,
            assessment,
            baseOid,
            assessmentImpact: decision?.answers.impact,
            riskBand: assessment.band,
            ...requirements,
          };
        },
        triggerIndependentReview: async (gate) => {
          if (!isAppServerBackendKind(gate.threadBackend)) return false;
          if (hasLiveReviewForPr(gate.repository, gate.prNumber)) {
            return false;
          }
          await startManagedPrReview({
            backend: gate.threadBackend,
            threadId: gate.threadId,
            ...(gate.threadInstanceId ? { instanceId: gate.threadInstanceId } : {}),
            prUrl: gate.prUrl,
          });
          return true;
        },
        mergePullRequest: async ({ gate, headOid, method, revalidate, assertCurrent }) => {
          const repo = parseGithubRepositorySlug(gate.repository);
          if (!repo || !isAppServerBackendKind(gate.threadBackend)) throw new Error("Unknown merge target or thread backend.");
          const assertTarget = (url: string) => {
            assertCurrent();
            if (url.toLowerCase() !== `https://github.com/${gate.repository}/pull/${gate.prNumber}`.toLowerCase()
              || !settings.isForgeEnabled("github") || (gate.publication && !options.factoryLeaseHeld?.())) {
              throw new Error("Merge target, GitHub access or Factory ownership changed.");
            }
          };
          assertTarget(gate.prUrl);
          const assertAllowed = await registry.prepareFactoryStandingForgePolicy(gate.threadId, repo, "approve_merge", gate.threadBackend);
          assertAllowed();
          const result = await mergeFactoryGithubHead(gate.prUrl, headOid, method, assertTarget, async (url) => {
            const latest = await revalidate();
            assertTarget(url);
            assertAllowed();
            const guards = evaluateProjectAutopilotGuards({
              projectKey: gate.projectKey, repository: gate.repository, prUrl: url,
              threadId: gate.threadId, threadBackend: gate.threadBackend,
              labels: latest.labels, baseBranch: latest.baseBranch,
            });
            if (guards.handsOff || guards.mergeHeld || guards.forgeAutomationPaused) {
              throw new Error("An operator hold or Forge Automation rule prevents merging.");
            }
          });
          if (!result.queued) recordTerminalPrLifecycle(gate.prUrl, "merged");
          return { merged: !result.queued, queued: result.queued, summary: result.summary };
        },
        raiseDecisionTodo: async ({ gate, violationKind, reason, targetHeadOid }) => {
          const todoService = getThreadTodoService();
          const backend: AppServerBackendKind = isAppServerBackendKind(gate.threadBackend) ? gate.threadBackend : "codex";
          const label = gate.repository.split("/")[1] || gate.repository;
          const added = todoService.add({
            backend,
            threadId: gate.threadId,
            sourceProject: { key: gate.projectKey, label, path: gate.projectKey },
            input: {
              key: `factory-conditional-merge:${gate.repository}#${gate.prNumber}:${gate.id}`,
              title: `Decision needed: conditional merge parked for PR #${gate.prNumber} (${violationKind})`,
              detail: `${reason}\n\nPR: ${gate.prUrl}${targetHeadOid ? `\nHead: ${targetHeadOid}` : ""}`,
              items: [
                `Inspect ${gate.repository}#${gate.prNumber} in Factory`,
                "Resolve the blocker or approve live merge explicitly",
              ],
            },
          });
          return { todoId: added.todo.id };
        },
        onError: (message, details) => log.warn(message, details),
      })
    : undefined;

  if (conditionalMerge) {
    ownerSubscriptions.add(service.onPrStatusTransition((event) => {
      const { provider, org, repo, number } = event.pr;
      if (provider !== "github.com" || !org || !repo || !number) return;
      void conditionalMerge.observePrEvent({
        repository: `${org}/${repo}`,
        prNumber: number,
      }).catch((error) => {
        log.warn("Conditional merge PR observer failed", {
          prNumber: event.pr.number,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }));

    ownerSubscriptions.add(registry.onEvent((event) => {
      forwardBackendNotificationToConditionalMerge(event, conditionalMerge);
    }));

    if (typeof federationRuntime.onRemoteBackendEvent === "function") {
      ownerSubscriptions.add(federationRuntime.onRemoteBackendEvent((event) => {
        forwardBackendNotificationToConditionalMerge(event, conditionalMerge);
      }));
    }
  }

  const { getDeliveryLoop, mcpGateway } = options;
  const factoryHandler = createFactoryAgentToolsHandler({
    portfolio: request => handleFactoryPortfolio({
      store: portfolioStorage(),
      refinery: key => service.evaluateLocalFactoryRefineryAuthority(key, {
        leaseHeld: options.factoryLeaseHeld?.() === true,
      }),
      readCost: key => readOwnerFactoryCost(key),
      readiness: async key => {
        const parsed = await service.readFactorySetupProject(key);
        const env = await service.readFactorySetupEnvironment(key, parsed.origin);
        return portfolioReadiness(key, env, parsed);
      },
      listProjects: () => service.listFactoryProjects(),
      owner: () => options.factoryLeaseHeld?.() && getDeliveryLoop?.()
        ? federationRuntime.factoryLocalIdentity().instanceId : undefined,
      config: () => getDesktopConfigStore().read("factory"),
      now: Date.now,
      authorized: caller => portfolioAuthorized(registry, caller),
    }, request),
    projectSetup: factoryAutopilot && getDeliveryLoop && mcpGateway ? {
      readRegisteredPolicy: (projectKey) => service.readFactorySetupProject(projectKey),
      // Setup readback divides today's budget into coding turns, from the reading the cap compares.
      environment: async (projectKey, origin) => ({
        ...await service.readFactorySetupEnvironment(projectKey, origin), costToday: readOwnerFactoryCost(projectKey),
      }),
      authorizedAgent: async (caller) => {
        if (!caller || !isAppServerBackendKind(caller.backend) || !caller.threadId) return false;
        const activeTurnId = registry.getActiveTurnForThread(caller)?.turnId;
        if (caller.backend === "codex" && (!activeTurnId || (caller.turnId && caller.turnId !== activeTurnId))) return false;
        const grants = await factoryWorkerGrants(registry, caller, caller.turnId ?? activeTurnId);
        return grants.includes("configure_factory_project_workflow");
      },
      readLibrary: () => getDesktopConfigStore().read("factory").workflowLibrary ?? { workflows: [], snippets: [], assignments: {} },
      saveAssignment: (projectKey, assignment, revision, _tracking, decisionRevision) =>
        service.saveFactorySetupAssignment(projectKey, assignment, revision, undefined, decisionRevision),
      listSkills: async (_projectKey, directory) => {
        if (!directory) throw new Error("Select a tracked local Factory project.");
        return dedupeProjectSkills(await readFactoryRepoSkills(directory), []);
      },
      inspectWorktreePool: async (projectKey) => {
        const loop = getDeliveryLoop();
        if (!loop) throw new Error("Factory delivery loop is unavailable.");
        return loop.inspectWorktreePool(projectKey);
      },
      worktreePool: async (command) => {
        const loop = getDeliveryLoop();
        if (!loop) throw new Error("Factory delivery loop is unavailable.");
        return await loop.command(command);
      },
      readLoopConfig: (projectKey) => createFactoryDeliveryLoopStorage().readConfig(projectKey),
      enroll: async ({ projectKey, linearTeamKey, linearProjectId }) => {
        const deliveryLoop = getDeliveryLoop();
        if (!deliveryLoop) throw new Error("Factory delivery loop is unavailable.");
        return deliveryLoop.enrollDryRun({ projectKey, linearTeamKey, linearProjectId });
      },
      setLinearScope: async (args) => {
        const deliveryLoop = getDeliveryLoop();
        if (!deliveryLoop) throw new Error("Factory delivery loop is unavailable.");
        return (await deliveryLoop.command(args)).config;
      },
      setAtlassianScope: async (args) => {
        const deliveryLoop = getDeliveryLoop();
        if (!deliveryLoop) throw new Error("Factory delivery loop is unavailable.");
        return (await deliveryLoop.command(args)).config;
      },
      adoptCurrentThread: async (input) => {
        const deliveryLoop = getDeliveryLoop();
        if (!deliveryLoop) throw new Error("Factory delivery loop is unavailable.");
        return (await deliveryLoop.adoptCoordinatorThread(input)).config;
      },
      setItemPlacement: async ({
        projectKey,
        issueId,
        executionTarget,
        pinnedInstanceId,
        pinnedHostLabel,
        takeoverFromInstanceId,
        ignoreSoftAvailability,
      }) => {
        const deliveryLoop = getDeliveryLoop();
        if (!deliveryLoop) throw new Error("Factory delivery loop is unavailable.");
        return await deliveryLoop.command({
          action: "set_item_placement",
          projectKey,
          issueId,
          override: executionTarget === null
            ? null
            : {
              executionTarget,
              ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
              ...(pinnedHostLabel ? { pinnedHostLabel } : {}),
              ...(takeoverFromInstanceId ? { takeoverFromInstanceId } : {}),
              ...(ignoreSoftAvailability ? { ignoreSoftAvailability } : {}),
            },
        });
      },
      linearDiscovery: () => mcpGateway.peekConnectionDiscovery(isEnabledLinearConnection, (names) => Boolean(findLinearIssueListingTool(names))),
      atlassianDiscovery: () => mcpGateway.peekConnectionDiscovery(
        isAtlassianMcpConnection,
        (names) => Boolean(findJiraSearchTool(names)),
      ),
      githubStatus: async (projectKey) => {
        const enabled = settings.isForgeEnabled("github");
        const projects = await service.listFactoryProjects().catch(() => []);
        const project = projects.find((entry) => entry.key === projectKey);
        const hasGithubOrigin = Boolean(project?.origin);
        const repository = project?.origin
          ? `${project.origin.owner}/${project.origin.repository}`
          : undefined;
        return {
          enabled,
          hasGithubOrigin,
          ...(repository ? { repository } : {}),
          ready: enabled && hasGithubOrigin,
        };
      },
    } : undefined,
    listProjects: async () => {
      const projects = await service.listFactoryProjects();
      for (const project of projects) rememberProjectDir(project.key, project.path);
      return projects;
    },
    readLocalItems: (projectKey) => service.readFactoryLocalItems({ projectKeys: [projectKey] }, { readOnly: true }),
    readBudget: async (projectKey) => {
      if (!factoryAutopilot) return undefined;
      const budget = await factoryAutopilot.readBudget(projectKey);
      const assignment = getDesktopConfigStore().read("factory").workflowLibrary?.assignments[projectKey];
      return {
        ...await resolveOwnerFactoryBudgetRead(
          budget,
          assignment,
          () => service.factoryProjectSetup({ projectKey }, { explainDispatch: false }),
        ),
        ...(assignment ? { assignment } : {}),
      };
    },
    readProject: (request) => service.readFactoryProject(request),
    readFocus: () => host.factory?.readFocus() ?? host.starMap.readFocus(),
    sendUiCommand: (command) => host.factory ? host.factory.sendCommand(command) : Promise.resolve(undefined),
    readPolicy: async (projectKey) => factoryAutopilot
      ? (await factoryAutopilot.readPolicy(projectKey)).policy
      : defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: "0000000000000000000000000000000000000000", found: false }),
    readGuards: (lookup) => evaluateProjectAutopilotGuards(lookup),
    listProjectTodos: async (projectKey) => {
      try {
        const all: ThreadTodo[] = getThreadTodoService().list({ status: "open" });
        return all.filter((todo) =>
          todo.sourceProject?.key === projectKey
          || todo.targetProject?.key === projectKey,
        );
      } catch {
        return [];
      }
    },
    ...(options.readFleet ? { readFleet: options.readFleet } : {}),
    listAutopilotRuns: (projectKey) => factoryAutopilot ? factoryAutopilot.engine.listRuns(projectKey, 50) : [],
    ...riskPorts,
    assessRisk,
    readGithubCompare: async ({ repository, reviewedHeadSha, currentHeadSha }) => {
      if (!settings.isForgeEnabled("github")) return undefined;
      const slug = parseGithubRepositorySlug(repository);
      if (!slug) return undefined;
      const raw = await service.getForgeCiClient().requestGithub(slug, {
        path: `repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/compare/${encodeURIComponent(reviewedHeadSha)}...${encodeURIComponent(currentHeadSha)}`,
      }) as { status?: unknown; files?: Array<{ filename?: string }> } | undefined;
      return parseGithubCompareForStaleness(raw);
    },
    readThreadReviewsForPr,
    readPrivatePrReviewsForPr,
    hasLiveReviewForPr: ({ repository, prNumber }) => hasLiveReviewForPr(repository, prNumber),
    evaluateReviewCoverage,
    recordAssessedRisk: factoryAutopilotLanding
      ? async ({ projectKey, runId, commitOid, change, assessment, risk, changedFiles }) => {
          const run = factoryAutopilot?.engine.readRun(projectKey, runId);
          if (!run || run.headOid !== commitOid || run.baseOid !== assessment.baseOid) return;
          await factoryAutopilotLanding.assessPullRequestRisk({
            projectKey, runId, commitOid, change, assessed: { assessment, risk, changedFiles },
          });
        }
      : undefined,
    dispatchFollowUp: async ({ project, prompt, linkedThreads, createIsolatedWorktree }): Promise<FactoryDispatchThreadResult> => {
      const target = !createIsolatedWorktree ? linkedThreads[0] : undefined;
      if (target) {
        const parsed = parseThreadUrl(target.threadRef);
        if (parsed?.backend && parsed.threadId) {
          if (target.instanceId) {
            if (target.peerStatus && target.peerStatus !== "connected") {
              throw new Error(`${target.instanceLabel ?? "The owning peer"} is ${target.peerStatus}.`);
            }
            const response = await federationRuntime
              .remoteBackend({ scope: "remote", instanceId: target.instanceId })
              .startTurn({
                backend: parsed.backend,
                threadId: parsed.threadId,
                input: [{ type: "text", text: prompt }],
              });
            return {
              mode: "federated_thread",
              threadRef: target.threadRef,
              backend: parsed.backend,
              threadId: parsed.threadId,
              instanceId: target.instanceId,
              ...(response.turnId ? { turnId: response.turnId } : {}),
              ...(response.queueEntryId ? { queueEntryId: response.queueEntryId } : {}),
            };
          }
          const submitted = await registry.submitTurn({
            backend: parsed.backend,
            threadId: parsed.threadId,
            input: [{ type: "text", text: prompt }],
            origin: "manual",
          }, "desktop");
          return {
            mode: "local_thread",
            threadRef: target.threadRef,
            backend: parsed.backend,
            threadId: parsed.threadId,
            ...(submitted.status === "started" ? { turnId: submitted.turnId } : {}),
            ...(submitted.status === "queued" ? { queueEntryId: submitted.entry.id } : {}),
          };
        }
      }

      const started = await registry.startThread({
        backend: "codex",
        cwd: project.path,
        directoryKey: project.key,
        workMode: "worktree",
        requiredWorkMode: "worktree",
      });
      const submitted = await registry.submitTurn({
        backend: started.backend,
        threadId: started.threadId,
        input: [{ type: "text", text: prompt }],
        origin: "manual",
      }, "desktop");
      return {
        mode: "new_worktree",
        threadRef: buildThreadUrl({ backend: started.backend, threadId: started.threadId }),
        backend: started.backend,
        threadId: started.threadId,
        ...(submitted.status === "started" ? { turnId: submitted.turnId } : {}),
        ...(submitted.status === "queued" ? { queueEntryId: submitted.entry.id } : {}),
      };
    },
    mergePullRequest,
    conditionalMerge,
    startOwningThreadReview: ({ target, prUrl }) => startManagedPrReview({
      backend: target.backend,
      threadId: target.threadId,
      ...(target.instanceId ? { instanceId: target.instanceId } : {}),
      prUrl,
    }),
    ...(options.factoryPrivatePrReview
      ? {
          startPrivatePrReview: (params) => options.factoryPrivatePrReview!.start(params),
        }
      : {}),
  });

  registry.setPwrAgentFactoryHandler(factoryHandler);
  return { conditionalMerge };
}
