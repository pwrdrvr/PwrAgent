import type {
  FactoryAutopilotEngine,
  FactoryAutopilotGuardState,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import { evaluateClientAutoMergeReadiness } from "@pwragent/owner-core/factory-autopilot-engine";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type {
  FactoryApprovalRecord,
  FactoryLinkedThreadInfo,
  FactoryPrMergeableState,
  FactoryReviewComment,
  FactoryRun,
  FactoryWalkthroughReviewTiming,
} from "@pwragent/shared/factory-autopilot";
import type { LandingRiskJevOverrides } from "@pwragent/shared/factory-landing-risk";
import { normalizeGithubMergeableState } from "@pwragent/shared/factory-projection";
import { isLastNonTerminalPrOnThread, normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { GithubRequest } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";

const GITHUB_PR_LIVE_SNAPSHOT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    id
    pullRequest(number: $number) {
      state
      isDraft
      headRefOid
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
      mergeCommit { oid }
      baseRefOid
      mergeable
      mergeStateStatus
      reviewDecision
      body
      files(first: 100) {
        pageInfo { hasNextPage }
        nodes { path }
      }
      latestReviews(first: 50) {
        nodes {
          state
          submittedAt
          commit { oid }
          author {
            __typename
            login
          }
        }
      }
      reviewThreads(first: 50) {
        nodes {
          isResolved
          isOutdated
          path
          line
          comments(first: 10) {
            nodes {
              id
              body
              createdAt
              url
              commit { oid }
              author {
                __typename
                login
              }
            }
          }
        }
      }
    }
  }
}`;

export type GithubRequestFn = (
  repository: ForgeRepository,
  request: GithubRequest,
) => Promise<unknown>;

export interface GithubPrLiveSnapshot {
  repositoryId?: string;
  lifecycle: "open" | "closed" | "merged";
  draft: boolean;
  headOid?: string;
  baseOid?: string;
  checksPassedAtHead: boolean;
  mergeCommitSha?: string;
  mergeableState: FactoryPrMergeableState;
  reviewDecision?: "approved" | "changes_requested" | "review_required";
  body?: string;
  changedFiles: string[];
  changedFilesTruncated?: boolean;
  humanApprovals: FactoryApprovalRecord[];
  reviewComments: FactoryReviewComment[];
}

export function parseGithubRepositorySlug(repository: string, host = "github.com"): ForgeRepository | undefined {
  const parts = repository.trim().split("/").filter(Boolean);
  if (parts.length !== 2) return undefined;
  return { provider: "github", host, owner: parts[0]!, repo: parts[1]! };
}

export async function fetchGithubPrLiveSnapshot(params: {
  requestGithub: GithubRequestFn;
  repository: string;
  prNumber: number;
  host?: string;
}): Promise<GithubPrLiveSnapshot | undefined> {
  const repo = parseGithubRepositorySlug(params.repository, params.host);
  if (!repo) return undefined;
  const raw = await params.requestGithub(repo, {
    graphql: true,
    path: "",
    body: {
      query: GITHUB_PR_LIVE_SNAPSHOT_QUERY,
      variables: { owner: repo.owner, name: repo.repo, number: params.prNumber },
    },
  });
  const data = (raw as { data?: { repository?: { id?: unknown; pullRequest?: Record<string, unknown> | null } | null } } | undefined)?.data;
  const pr = data?.repository?.pullRequest;
  if (!pr || typeof pr !== "object") return undefined;

  if (typeof pr.isDraft !== "boolean" || !["OPEN", "CLOSED", "MERGED"].includes(String(pr.state).toUpperCase())) return undefined;
  const stateStr = typeof pr.state === "string" ? pr.state.toUpperCase() : "OPEN";
  const lifecycle: "open" | "closed" | "merged" = stateStr === "MERGED"
    ? "merged"
    : stateStr === "CLOSED"
      ? "closed"
      : "open";
  const draft = pr.isDraft === true;
  const headOid = typeof pr.headRefOid === "string" && pr.headRefOid ? pr.headRefOid : undefined;
  const commits = (pr.commits as { nodes?: Array<{ commit?: { oid?: string; statusCheckRollup?: { state?: string } } }> } | null)?.nodes;
  const commit = commits?.length === 1 ? commits[0]?.commit : undefined;
  const checksPassedAtHead = Boolean(headOid && commit?.oid === headOid && commit.statusCheckRollup?.state === "SUCCESS");
  const baseOid = typeof pr.baseRefOid === "string" && pr.baseRefOid ? pr.baseRefOid : undefined;
  const mergeableState = normalizeGithubMergeableState(
    typeof pr.mergeable === "string" ? pr.mergeable : undefined,
    typeof pr.mergeStateStatus === "string" ? pr.mergeStateStatus : undefined,
  );
  const decisionRaw = typeof pr.reviewDecision === "string" ? pr.reviewDecision.toUpperCase() : undefined;
  const reviewDecision = decisionRaw === "APPROVED"
    ? "approved"
    : decisionRaw === "CHANGES_REQUESTED"
      ? "changes_requested"
      : decisionRaw === "REVIEW_REQUIRED"
        ? "review_required"
        : undefined;

  const filesPage = pr.files as { pageInfo?: { hasNextPage?: boolean }; nodes?: Array<{ path?: string }> } | undefined;
  const filesNodes = filesPage?.nodes ?? [];
  const changedFiles = filesNodes
    .map((node) => (typeof node?.path === "string" ? node.path : ""))
    .filter(Boolean);
  const changedFilesTruncated = !Array.isArray(filesPage?.nodes) || filesPage.pageInfo?.hasNextPage !== false
    || changedFiles.length !== filesNodes.length;
  const body = typeof pr.body === "string" ? pr.body.slice(0, 65_536) : undefined;

  const reviewNodes = ((pr.latestReviews as {
    nodes?: Array<{
      state?: string;
      submittedAt?: string;
      commit?: { oid?: string } | null;
      author?: { __typename?: string; login?: string } | null;
    }>;
  } | undefined)?.nodes ?? []);

  const humanApprovals: FactoryApprovalRecord[] = [];
  for (const node of reviewNodes) {
    if ((node?.state ?? "").toUpperCase() !== "APPROVED") continue;
    const actor = node?.author?.login?.trim();
    const commitOid = node?.commit?.oid ?? headOid;
    if (!actor || !commitOid) continue;
    const isBot = node?.author?.__typename === "Bot" || actor.endsWith("[bot]");
    if (isBot) continue;
    const submittedMs = node?.submittedAt ? Date.parse(node.submittedAt) : Date.now();
    humanApprovals.push({
      actor,
      actorKind: "human",
      commitOid,
      approvedAt: Number.isFinite(submittedMs) ? submittedMs : Date.now(),
      source: "github",
    });
  }

  const threadNodes = ((pr.reviewThreads as {
    nodes?: Array<{
      isResolved?: boolean;
      isOutdated?: boolean;
      path?: string;
      line?: number | null;
      comments?: {
        nodes?: Array<{
          id?: string;
          body?: string;
          createdAt?: string;
          url?: string;
          commit?: { oid?: string } | null;
          author?: { __typename?: string; login?: string } | null;
        }>;
      };
    }>;
  } | undefined)?.nodes ?? []);

  const reviewComments: FactoryReviewComment[] = [];
  for (const thread of threadNodes) {
    if (thread?.isResolved || thread?.isOutdated) continue;
    const comments = thread.comments?.nodes ?? [];
    for (const comment of comments) {
      if (!comment?.id || !comment.body?.trim()) continue;
      const author = comment.author?.login?.trim() || "reviewer";
      const isBot = comment.author?.__typename === "Bot" || author.endsWith("[bot]");
      const createdAtMs = comment.createdAt ? Date.parse(comment.createdAt) : Date.now();
      reviewComments.push({
        id: comment.id,
        author,
        authorKind: isBot ? "bot" : "human",
        body: comment.body.trim(),
        ...(thread.path ? { path: thread.path } : {}),
        ...(typeof thread.line === "number" ? { line: thread.line } : {}),
        ...(comment.commit?.oid ? { commitOid: comment.commit.oid } : {}),
        ...(comment.url ? { url: comment.url } : {}),
        createdAt: Number.isFinite(createdAtMs) ? createdAtMs : Date.now(),
      });
    }
  }

  return {
    ...(typeof data?.repository?.id === "string" ? { repositoryId: data.repository.id } : {}),
    lifecycle,
    draft,
    headOid,
    baseOid,
    checksPassedAtHead,
    mergeableState,
    ...(typeof (pr.mergeCommit as { oid?: unknown } | null)?.oid === "string"
      ? { mergeCommitSha: (pr.mergeCommit as { oid: string }).oid } : {}),
    reviewDecision,
    ...(body ? { body } : {}),
    changedFiles,
    ...(changedFilesTruncated ? { changedFilesTruncated } : {}),
    humanApprovals,
    reviewComments,
  };
}

export async function closeGithubPullRequest(params: {
  requestGithub: GithubRequestFn;
  repository: string;
  prNumber: number;
  host?: string;
}): Promise<void> {
  const repo = parseGithubRepositorySlug(params.repository, params.host);
  if (!repo) throw new Error(`Invalid GitHub repository "${params.repository}".`);
  await params.requestGithub(repo, {
    method: "PATCH",
    path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/pulls/${params.prNumber}`,
    body: { state: "closed" },
  });
}

export async function postGithubPrUndoComment(params: {
  requestGithub: GithubRequestFn;
  repository: string;
  prNumber: number;
  body: string;
  host?: string;
}): Promise<void> {
  const repo = parseGithubRepositorySlug(params.repository, params.host);
  if (!repo) return;
  await params.requestGithub(repo, {
    method: "POST",
    path: `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${params.prNumber}/comments`,
    body: { body: params.body },
  });
}

/**
 * Maps `FACTORY_PR_PRESET` answers (`impact`, `evidence_coverage`, `regression_risk`)
 * into `LandingRiskJevOverrides` (`alignment`, `errorDetection`) so `landingRisk`
 * computes the deterministic Warp 7.5-weight risk band. Unknown or absent answers
 * stay undefined so the risk range widens conservatively and never reads as good.
 */
export function mapFactoryPrAssessmentToJevOverrides(
  rawResponse: Record<string, unknown> | undefined,
): LandingRiskJevOverrides | undefined {
  if (!rawResponse || typeof rawResponse !== "object") return undefined;
  const answers = (rawResponse.answers ?? rawResponse.result ?? rawResponse) as Record<string, unknown>;
  if (!answers || typeof answers !== "object") return undefined;
  const impact = readAnswerValue(answers.impact);
  const evidence = readAnswerValue(answers.evidence_coverage);
  const regression = readAnswerValue(answers.regression_risk);
  if (!impact && !evidence && !regression) return undefined;

  const overrides: LandingRiskJevOverrides = {};
  if (impact && impact !== "unknown" && regression !== "unknown") {
    if (impact === "severe" || (impact === "disruptive" && regression === "high")) {
      overrides.alignment = {
        points: 3,
        reason: `Jev assessed ${impact} impact${regression ? ` and ${regression} regression risk` : ""}`,
      };
    } else if (impact === "disruptive" || regression === "moderate" || regression === "high") {
      overrides.alignment = {
        points: 2,
        reason: `Jev assessed ${impact} impact${regression ? ` and ${regression} regression risk` : ""}`,
      };
    } else if (impact === "limited") {
      overrides.alignment = {
        points: 1,
        reason: `Jev assessed limited impact${regression ? ` and ${regression} regression risk` : ""}`,
      };
    }
  }

  if ((evidence && evidence !== "unknown") || (regression && regression !== "unknown")) {
    if (evidence === "absent" || regression === "high") {
      overrides.errorDetection = {
        points: 3,
        reason: `Jev evidence coverage: ${evidence ?? "unrated"}${regression ? `, regression risk: ${regression}` : ""}`,
      };
    } else if (evidence === "comprehensive" && (!regression || regression === "low")) {
      overrides.errorDetection = {
        points: 1,
        reason: `Jev evidence coverage: comprehensive${regression ? `, regression risk: ${regression}` : ""}`,
      };
    } else if (evidence === "substantial" || evidence === "partial" || regression === "moderate" || regression === "low") {
      overrides.errorDetection = {
        points: 2,
        reason: `Jev evidence coverage: ${evidence ?? "unrated"}${regression ? `, regression risk: ${regression}` : ""}`,
      };
    }
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function readAnswerValue(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw.trim().toLowerCase();
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const val = rec.value ?? rec.choice ?? rec.label ?? rec.answer;
    if (typeof val === "string") return val.trim().toLowerCase();
  }
  return undefined;
}

export interface LocalThreadAttachmentRow {
  backend: AppServerBackendKind;
  threadId: string;
  title?: string;
  snoozedUntil?: number;
  settledAt?: number;
  prs: PrSummary[];
}

export interface ResolvedThreadPrLinks {
  byPrUrl: Record<string, FactoryLinkedThreadInfo>;
  threadOpenPrUrlsByThreadKey: Map<string, string[]>;
}

/**
 * Builds live PR -> linked-thread metadata from local overlay PR attachments,
 * checking live thread busyness and counting non-terminal PRs per thread so
 * `canCloseAndSettle` is true ONLY for the sole remaining open PR on a thread.
 */
export function resolveLinkedThreadsForPrUrls(params: {
  attachments: readonly LocalThreadAttachmentRow[];
  isThreadRunning: (thread: { backend: AppServerBackendKind; threadId: string }) => boolean;
  readThreadTitle?: (thread: { backend: AppServerBackendKind; threadId: string }) => string | undefined;
  readThreadUpdatedAt?: (thread: { backend: AppServerBackendKind; threadId: string }) => number | undefined;
  readPrLifecycle?: (prUrl: string) => "open" | "closed" | "merged" | undefined;
}): ResolvedThreadPrLinks {
  const byPrUrl: Record<string, FactoryLinkedThreadInfo> = {};
  const threadOpenPrUrlsByThreadKey = new Map<string, string[]>();

  for (const row of params.attachments) {
    const threadKey = `${row.backend}:${row.threadId}`;
    const openPrUrls: string[] = [];
    const seenOpenNormalized = new Set<string>();
    for (const pr of row.prs) {
      if (typeof pr?.url !== "string" || !pr.url.trim()) continue;
      const normalized = normalizeFactoryPrUrl(pr.url);
      if (!normalized) continue;
      const liveLifecycle = params.readPrLifecycle?.(pr.url) ?? pr.lifecycleState;
      const isTerminal = liveLifecycle === "merged" || liveLifecycle === "closed";
      if (!isTerminal && !seenOpenNormalized.has(normalized)) {
        seenOpenNormalized.add(normalized);
        openPrUrls.push(pr.url);
      }
    }
    threadOpenPrUrlsByThreadKey.set(threadKey, openPrUrls);

    const running = params.isThreadRunning({ backend: row.backend, threadId: row.threadId });
    const title = row.title ?? params.readThreadTitle?.({ backend: row.backend, threadId: row.threadId });
    const updatedAt = params.readThreadUpdatedAt?.({ backend: row.backend, threadId: row.threadId });
    const threadRef = buildThreadUrl({ threadId: row.threadId, backend: row.backend });

    for (const pr of row.prs) {
      if (typeof pr?.url !== "string" || !pr.url.trim()) continue;
      const normalized = normalizeFactoryPrUrl(pr.url);
      if (!normalized) continue;
      const isLastOpen = isLastNonTerminalPrOnThread(pr.url, openPrUrls);
      const info: FactoryLinkedThreadInfo = {
        backend: row.backend,
        threadId: row.threadId,
        threadRef,
        ...(title ? { title } : {}),
        running,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(row.snoozedUntil !== undefined ? { snoozedUntil: row.snoozedUntil } : {}),
        ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
        openPrCount: openPrUrls.length,
        canCloseAndSettle: isLastOpen && row.settledAt === undefined && !running,
      };
      // Strictly prefer unsettled threads over settled ones; among same settle state, prefer running.
      const existing = byPrUrl[normalized];
      const existingSettled = existing?.settledAt !== undefined;
      const nextSettled = info.settledAt !== undefined;
      if (
        !existing
        || (existingSettled && !nextSettled)
        || (existingSettled === nextSettled && !existing.running && info.running)
      ) {
        byPrUrl[normalized] = info;
      }
    }
  }

  return { byPrUrl, threadOpenPrUrlsByThreadKey };
}

export interface WalkthroughMessageDispatchPorts {
  submitTurn: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    text: string;
  }) => Promise<{ status: "started" | "queued"; turnId?: string; queueEntryId?: string }>;
  submitReview: (params: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => Promise<{ status: "started" | "scheduled" }>;
  scheduleReviewAfterQueuedTurn?: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    queueEntryId: string;
    triggerReview: () => Promise<void>;
  }) => void;
}

export interface WalkthroughMessageDispatchResult {
  messageStatus?: "started" | "queued";
  reviewStatus?: "started" | "scheduled" | "scheduled_after_queue";
}

/**
 * Operator-initiated message + review dispatcher for semi-auto walkthrough cards.
 * - `before_message`: starts/schedules review first, then queues the operator's message behind it.
 * - `after_message`: sends/queues the operator's message first, then schedules review strictly after that message's turn.
 * - `none`: sends/queues the operator's message only.
 */
export async function dispatchWalkthroughMessageAndReview(
  ports: WalkthroughMessageDispatchPorts,
  params: {
    backend: AppServerBackendKind;
    threadId: string;
    message?: string;
    reviewTiming: FactoryWalkthroughReviewTiming;
  },
): Promise<WalkthroughMessageDispatchResult> {
  const trimmed = params.message?.trim() ?? "";
  if (!trimmed && params.reviewTiming === "none") {
    throw new Error("Enter a message or choose to schedule a review.");
  }

  if (!trimmed) {
    const rev = await ports.submitReview({ backend: params.backend, threadId: params.threadId });
    return { reviewStatus: rev.status };
  }

  if (params.reviewTiming === "before_message") {
    const rev = await ports.submitReview({ backend: params.backend, threadId: params.threadId });
    const msg = await ports.submitTurn({ backend: params.backend, threadId: params.threadId, text: trimmed });
    return { messageStatus: msg.status, reviewStatus: rev.status };
  }

  if (params.reviewTiming === "after_message") {
    const msg = await ports.submitTurn({ backend: params.backend, threadId: params.threadId, text: trimmed });
    if (msg.status === "started") {
      const rev = await ports.submitReview({ backend: params.backend, threadId: params.threadId });
      return { messageStatus: msg.status, reviewStatus: rev.status };
    }
    if (msg.queueEntryId && ports.scheduleReviewAfterQueuedTurn) {
      ports.scheduleReviewAfterQueuedTurn({
        backend: params.backend,
        threadId: params.threadId,
        queueEntryId: msg.queueEntryId,
        triggerReview: async () => {
          await ports.submitReview({ backend: params.backend, threadId: params.threadId });
        },
      });
      return { messageStatus: msg.status, reviewStatus: "scheduled_after_queue" };
    }
    // Fallback if no queue-entry hook was supplied: schedule immediately on current active turn.
    const rev = await ports.submitReview({ backend: params.backend, threadId: params.threadId });
    return { messageStatus: msg.status, reviewStatus: rev.status };
  }

  const msg = await ports.submitTurn({ backend: params.backend, threadId: params.threadId, text: trimmed });
  return { messageStatus: msg.status };
}

export interface ClosePrAndSettlePorts {
  closePullRequest: (params: { repository: string; prNumber: number; prUrl: string }) => Promise<void>;
  readThreadOpenPrUrls: (thread: { backend: AppServerBackendKind; threadId: string }) => Promise<string[]> | string[];
  settleThread: (thread: { backend: AppServerBackendKind; threadId: string }) => Promise<{ refusal?: string }>;
}

export interface ClosePrAndSettleResult {
  closed: boolean;
  settled: boolean;
  settleRefusal?: string;
}

/**
 * Closes a pull request on GitHub and, when `settleThread` is true, settles the
 * linked thread ONLY if this PR is the sole remaining non-terminal PR attached
 * to that thread.
 */
export async function executeClosePrAndSettle(
  ports: ClosePrAndSettlePorts,
  params: {
    repository: string;
    prNumber: number;
    prUrl: string;
    settleThread: boolean;
    linkedThread?: { backend: AppServerBackendKind; threadId: string };
  },
): Promise<ClosePrAndSettleResult> {
  // Check non-terminal PR count BEFORE closing so we know whether any OTHER open PR exists on this thread.
  let canSettle = false;
  let preCheckRefusal: string | undefined;
  if (params.settleThread) {
    if (!params.linkedThread) {
      preCheckRefusal = "no-linked-thread";
    } else {
      const openUrls = await ports.readThreadOpenPrUrls(params.linkedThread);
      if (isLastNonTerminalPrOnThread(params.prUrl, openUrls)) {
        canSettle = true;
      } else {
        preCheckRefusal = "other-open-prs";
      }
    }
  }

  await ports.closePullRequest({
    repository: params.repository,
    prNumber: params.prNumber,
    prUrl: params.prUrl,
  });

  if (!params.settleThread) {
    return { closed: true, settled: false };
  }
  if (!canSettle || !params.linkedThread) {
    return { closed: true, settled: false, settleRefusal: preCheckRefusal ?? "other-open-prs" };
  }
  const settleResult = await ports.settleThread(params.linkedThread);
  if (settleResult.refusal) {
    return { closed: true, settled: false, settleRefusal: settleResult.refusal };
  }
  return { closed: true, settled: true };
}

export type ClientMergeLiveState = Pick<GithubPrLiveSnapshot,
  "repositoryId" | "headOid" | "lifecycle" | "draft" | "mergeableState" | "checksPassedAtHead">;

export interface ClientAutoMergeCoordinatorPorts {
  readLiveState: (run: FactoryRun, prNumber: number) => Promise<ClientMergeLiveState | undefined>;
  readGuards: (run: FactoryRun) => Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
    | Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;
  squashMergePullRequest: (params: {
    run: FactoryRun;
    live: ClientMergeLiveState;
    prNumber: number;
    prUrl: string;
    headOid: string;
  }) => Promise<{ merged: boolean; summary: string }>;
  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
}

export interface ClientAutoMergeCoordinator {
  evaluateRun(
    run: FactoryRun,
    prState: {
      lifecycle?: "open" | "closed" | "merged";
      draft?: boolean;
      headOid?: string;
      checksState?: "passed" | "failed" | "pending" | "absent" | "conflict";
      mergeableState?: FactoryPrMergeableState;
    },
  ): Promise<void>;
}

/**
 * Operator-armed client-side squash auto-merge coordinator.
 * Runs exclusively for PRs where the operator explicitly clicked
 * "Queue client auto-merge", and enforces exact head commit pinning,
 * green checks, clean mergeability, and all project guards.
 */
export function createClientAutoMergeCoordinator(
  engine: FactoryAutopilotEngine,
  ports: ClientAutoMergeCoordinatorPorts,
): ClientAutoMergeCoordinator {
  const inFlight = new Set<string>();

  return {
    async evaluateRun(run, prState) {
      if (!run.clientMergeQueue || run.clientMergeQueue.status !== "waiting") return;
      const guards = await ports.readGuards(run);
      // Re-read the live run after async guard lookup to close any TOCTOU window
      // where the operator cancelled client auto-merge, closed the PR, or a new head arrived.
      const latest = engine.readRun(run.projectKey, run.id);
      if (!latest?.clientMergeQueue || latest.clientMergeQueue.status !== "waiting") return;
      const effectiveLifecycle = latest.prLifecycle === "closed" || latest.prLifecycle === "merged"
        ? latest.prLifecycle
        : prState.lifecycle;
      const armedHead = latest.clientMergeQueue.headOid;
      const effectiveHeadOid = prState.headOid && prState.headOid !== armedHead
        ? prState.headOid
        : latest.headOid && latest.headOid !== armedHead
          ? latest.headOid
          : (prState.headOid ?? latest.headOid);
      const decision = evaluateClientAutoMergeReadiness(
        latest,
        { ...prState, lifecycle: effectiveLifecycle, headOid: effectiveHeadOid },
        guards,
      );
      if (!decision.ready) {
        if (decision.cancel) {
          const cancelled = engine.applyEvent(latest.projectKey, latest.id, {
            kind: "client_merge_cancelled",
            reason: decision.reason,
            at: Date.now(),
          });
          if (cancelled && ports.onTransition) await ports.onTransition(cancelled);
        }
        return;
      }

      const key = `${latest.id}:${decision.headOid}`;
      if (inFlight.has(key)) return;
      inFlight.add(key);
      let attempting = false;
      try {
        const live = await ports.readLiveState(latest, decision.prNumber);
        const current = engine.readRun(latest.projectKey, latest.id);
        if (!live || !current || current.clientMergeQueue?.status !== "waiting"
          || current.clientMergeQueue.armedAt !== latest.clientMergeQueue.armedAt
          || current.prUrl !== latest.prUrl || current.repository !== latest.repository
          || current.prLifecycle !== "open" || live.lifecycle !== "open" || !live.checksPassedAtHead) return;
        if (current.source.kind === "manual_pr" && !current.source.repositoryId.includes("/")
          && live.repositoryId !== current.source.repositoryId) return;
        const verified = evaluateClientAutoMergeReadiness(current, { ...live, checksState: "passed" }, guards);
        if (!verified.ready || verified.headOid !== decision.headOid || verified.prUrl !== decision.prUrl) return;
        const merging = engine.applyEvent(latest.projectKey, latest.id, {
          kind: "client_merge_status_updated",
          status: "merging",
          reason: `Squash-merging commit ${decision.headOid.slice(0, 7)}…`,
          at: Date.now(),
        });
        attempting = true;
        if (merging && ports.onTransition) await ports.onTransition(merging);

        const result = await ports.squashMergePullRequest({
          run: merging?.run ?? latest,
          live,
          prNumber: decision.prNumber,
          prUrl: decision.prUrl,
          headOid: decision.headOid,
        });
        const settled = engine.applyEvent(latest.projectKey, latest.id, {
          kind: "client_merge_status_updated",
          status: result.merged ? "merged" : "blocked",
          reason: result.summary,
          at: Date.now(),
        });
        if (settled && ports.onTransition) await ports.onTransition(settled);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ports.onError?.("Factory client auto-merge failed", {
          runId: latest.id,
          prNumber: decision.prNumber,
          error: message,
        });
        const queue = engine.readRun(latest.projectKey, latest.id)?.clientMergeQueue;
        if (!attempting || queue?.status !== "merging" || queue.armedAt !== latest.clientMergeQueue.armedAt) return;
        const blocked = engine.applyEvent(latest.projectKey, latest.id, {
          kind: "client_merge_status_updated",
          status: "blocked",
          reason: message,
          at: Date.now(),
        });
        if (blocked && ports.onTransition) await ports.onTransition(blocked);
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
