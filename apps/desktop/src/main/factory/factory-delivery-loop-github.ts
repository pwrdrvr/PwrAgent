import {
  createPullRequestMatcher,
  deliveryLoopTaskClassificationId,
  extractAndValidateTaskDisposition,
} from "@pwragent/owner-core/factory-delivery-loop";
import { extractLinearIssueReferences } from "@pwragent/owner-core/factory-delivery-ownership";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import {
  computeDeliveryLoopContentFingerprint,
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopBlockingIssueRef,
  type FactoryDeliveryLoopCheckRun,
  type FactoryDeliveryLoopIntakeTriageRecord,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopLiveTask,
  type FactoryDeliveryLoopPreflightStatus,
  type FactoryDeliveryLoopPullRequest,
  type FactoryDeliveryLoopRedMainMetadata,
  type FactoryDeliveryLoopReview,
  type FactoryDeliveryLoopReviewThread,
  type FactoryDeliveryLoopState,
  type FactoryGitHubAuthorAssociation,
} from "@pwragent/shared/factory-delivery-loop";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import {
  hasDedicatedLinearState,
  isLinearFallbackCoarseState,
  type HydratedLinearIssue,
  type LinearWorkflowStatus,
} from "./factory-delivery-loop-linear";
import { isJiraFallbackState, sameJiraStatusName } from "./factory-tracker-atlassian";

const DELIVERY_LOOP_PR_FIELDS = `
  id
  number
  url
  title
  body
  baseRepository { nameWithOwner }
  closingIssuesReferences(first: 20) {
    nodes { number repository { nameWithOwner } }
    pageInfo { hasNextPage endCursor }
  }
  state
  isDraft
  isCrossRepository
  author {
    __typename
    login
  }
  authorAssociation
  headRefName
  headRefOid
  mergeable
  mergeStateStatus
  autoMergeRequest {
    enabledAt
  }
  commits(last: 1) {
    nodes {
      commit {
        committedDate
        statusCheckRollup {
          contexts(first: 64) {
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
              }
              ... on StatusContext {
                context
                state
              }
            }
          }
        }
      }
    }
  }
  reviews(last: 50) {
    nodes {
      id
      author {
        __typename
        login
      }
      authorAssociation
      state
      commit {
        oid
      }
      body
      submittedAt
    }
  }
  reviewThreads(first: 50) {
    nodes {
      id
      isResolved
      comments(first: 30) {
        totalCount
        nodes {
          id
          author {
            __typename
            login
          }
          authorAssociation
          body
          createdAt
        }
      }
    }
  }
  reviewRequests(first: 20) {
    nodes {
      requestedReviewer {
        __typename
        ... on Team {
          slug
        }
      }
    }
  }
`;

const FETCH_DELIVERY_LOOP_PRS_QUERY = `query($owner: String!, $name: String!, $after: String, $includeMerged: Boolean!) {
  repository(owner: $owner, name: $name) {
    openPullRequests: pullRequests(first: 40, after: $after, states: [OPEN], orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {${DELIVERY_LOOP_PR_FIELDS}}
      pageInfo { hasNextPage endCursor }
    }
    mergedPullRequests: pullRequests(first: 20, states: [MERGED], orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $includeMerged) {
      nodes {${DELIVERY_LOOP_PR_FIELDS}}
    }
  }
}`;

const FETCH_PR_NODE_ID_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
    }
  }
}`;

const FETCH_PR_CLOSING_ISSUES_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 100, after: $after) {
        nodes { number repository { nameWithOwner } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const DISABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      number
    }
  }
}`;

const ENABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enablePullRequestAutoMerge(input: {
    pullRequestId: $pullRequestId,
    mergeMethod: SQUASH,
    expectedHeadOid: $expectedHeadOid
  }) {
    pullRequest {
      number
    }
  }
}`;

const VALID_ASSOCIATIONS = new Set<string>([
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "MANNEQUIN",
  "NONE",
]);

export interface ObservedDeliveryLoopTaskStatus {
  taskId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  lastUpdatedAt?: number;
  failureReason?: string;
  madeProgress?: boolean;
  output?: unknown;
  /** Assistant message ID observed at completion (guards reused threads from re-reading prior-turn output). */
  assistantMessageId?: string;
  /** Raw parsed disposition object from the assistant's final message, before owner validation. */
  rawDisposition?: Record<string, unknown>;
}

export interface FactoryDeliveryLoopGithubClientOptions {
  requireAutoMergeOwner?: () => void;
  requestGithub: ForgeCiClient["requestGithub"];
  resolveRepository: (projectKey: string) => Promise<ForgeRepository | undefined>;
  isGithubEnabled?: () => boolean;
}

export interface FactoryDeliveryLoopGithubClient {
  fetchPullRequests(input: {
    projectKey: string;
    signal?: AbortSignal;
  }): Promise<FactoryDeliveryLoopPullRequest[]>;
  disarmAutoMerge(input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
    reason: string;
    signal?: AbortSignal;
  }): Promise<void>;
  armAutoMerge(input: {
    projectKey: string;
    prNumber: number;
    headOid: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

export function parseAuthorAssociation(raw: unknown): FactoryGitHubAuthorAssociation {
  const upper = typeof raw === "string" ? raw.toUpperCase() : "NONE";
  return VALID_ASSOCIATIONS.has(upper) ? upper as FactoryGitHubAuthorAssociation : "NONE";
}

function isBotAuthor(author: Record<string, unknown> | undefined, login: string): boolean {
  return author?.__typename === "Bot" || login.endsWith("[bot]");
}

export function normalizeDeliveryLoopMergeableState(
  mergeable?: string | null,
  mergeStateStatus?: string | null,
): FactoryDeliveryLoopPullRequest["mergeableState"] {
  const m = (mergeable ?? "").toUpperCase();
  const s = (mergeStateStatus ?? "").toUpperCase();
  if (m === "CONFLICTING") return "conflicting";
  if (s === "DIRTY") return "dirty";
  if (s === "CLEAN") return "clean";
  if (s === "BLOCKED") return "blocked";
  return "unknown";
}

function parseCheckRun(node: Record<string, unknown>): FactoryDeliveryLoopCheckRun | undefined {
  if (node.__typename === "StatusContext") {
    const name = nonEmptyString(node.context);
    if (!name) return undefined;
    const state = (nonEmptyString(node.state) ?? "").toUpperCase();
    if (state === "SUCCESS") {
      return { name, status: "completed", conclusion: "success" };
    }
    if (state === "FAILURE" || state === "ERROR") {
      return { name, status: "completed", conclusion: "failure" };
    }
    return { name, status: "in_progress" };
  }

  const name = nonEmptyString(node.name);
  if (!name) return undefined;
  const statusRaw = (nonEmptyString(node.status) ?? "").toUpperCase();
  const status: FactoryDeliveryLoopCheckRun["status"] = statusRaw === "COMPLETED"
    ? "completed"
    : statusRaw === "QUEUED" || statusRaw === "WAITING" || statusRaw === "PENDING" || statusRaw === "REQUESTED"
      ? "queued"
      : "in_progress";
  const conclusionRaw = (nonEmptyString(node.conclusion) ?? "").toLowerCase();
  const conclusionMap: Record<string, FactoryDeliveryLoopCheckRun["conclusion"]> = {
    success: "success",
    failure: "failure",
    neutral: "neutral",
    cancelled: "cancelled",
    skipped: "skipped",
    timed_out: "timed_out",
    action_required: "action_required",
    startup_failure: "failure",
    stale: "neutral",
  };
  const conclusion = conclusionMap[conclusionRaw];
  return {
    name,
    status,
    ...(conclusion ? { conclusion } : {}),
  };
}

function parsePrNode(raw: unknown): { pr: FactoryDeliveryLoopPullRequest; nodeId?: string } | undefined {
  const node = asRecord(raw);
  if (!node) return undefined;
  const number = typeof node.number === "number" && Number.isInteger(node.number) && node.number > 0
    ? node.number
    : undefined;
  const url = nonEmptyString(node.url);
  const title = nonEmptyString(node.title);
  const headBranch = nonEmptyString(node.headRefName);
  const headOid = nonEmptyString(node.headRefOid);
  if (!number || !url || !title || !headBranch || !headOid) return undefined;

  const stateRaw = (nonEmptyString(node.state) ?? "OPEN").toUpperCase();
  const state: FactoryDeliveryLoopPullRequest["state"] = stateRaw === "MERGED"
    ? "merged"
    : stateRaw === "CLOSED"
      ? "closed"
      : "open";

  const commitNodes = (asRecord(node.commits)?.nodes as unknown[] | undefined) ?? [];
  const headCommit = asRecord(asRecord(commitNodes[0])?.commit);
  const headCommittedAt = parseIsoMs(headCommit?.committedDate);
  const contextNodes = (
    asRecord(asRecord(headCommit?.statusCheckRollup)?.contexts)?.nodes as unknown[] | undefined
  ) ?? [];
  const checks: FactoryDeliveryLoopCheckRun[] = [];
  for (const ctx of contextNodes) {
    const rec = asRecord(ctx);
    if (!rec) continue;
    const parsed = parseCheckRun(rec);
    if (parsed) checks.push(parsed);
  }

  const reviewNodes = (asRecord(node.reviews)?.nodes as unknown[] | undefined) ?? [];
  const reviews: FactoryDeliveryLoopReview[] = [];
  for (const rawReview of reviewNodes) {
    const rev = asRecord(rawReview);
    if (!rev) continue;
    const id = nonEmptyString(rev.id);
    const author = asRecord(rev.author);
    const authorLogin = nonEmptyString(author?.login);
    const reviewState = (nonEmptyString(rev.state) ?? "").toUpperCase();
    if (!id || !authorLogin) continue;
    if (
      reviewState !== "APPROVED"
      && reviewState !== "CHANGES_REQUESTED"
      && reviewState !== "COMMENTED"
      && reviewState !== "DISMISSED"
    ) {
      continue;
    }
    const commitOid = nonEmptyString(asRecord(rev.commit)?.oid);
    reviews.push({
      id,
      authorLogin,
      authorAssociation: parseAuthorAssociation(rev.authorAssociation),
      state: reviewState,
      ...(commitOid ? { commitOid } : {}),
      body: typeof rev.body === "string" ? rev.body : "",
      submittedAt: parseIsoMs(rev.submittedAt) ?? 0,
      isBot: isBotAuthor(author, authorLogin),
    });
  }

  const threadNodes = (asRecord(node.reviewThreads)?.nodes as unknown[] | undefined) ?? [];
  const reviewThreads: FactoryDeliveryLoopReviewThread[] = [];
  for (const rawThread of threadNodes) {
    const thread = asRecord(rawThread);
    if (!thread) continue;
    const id = nonEmptyString(thread.id);
    if (!id) continue;
    const commentsConn = asRecord(thread.comments);
    const rawComments = (commentsConn?.nodes as unknown[] | undefined) ?? [];
    const comments: FactoryDeliveryLoopReviewThread["comments"] = [];
    for (const rawComment of rawComments) {
      const comment = asRecord(rawComment);
      if (!comment) continue;
      const commentId = nonEmptyString(comment.id);
      const author = asRecord(comment.author);
      const authorLogin = nonEmptyString(author?.login);
      if (!commentId || !authorLogin) continue;
      comments.push({
        id: commentId,
        authorLogin,
        authorAssociation: parseAuthorAssociation(comment.authorAssociation),
        isBot: isBotAuthor(author, authorLogin),
        body: typeof comment.body === "string" ? comment.body : "",
        createdAt: parseIsoMs(comment.createdAt) ?? 0,
      });
    }
    const totalCount = typeof commentsConn?.totalCount === "number" && Number.isInteger(commentsConn.totalCount)
      ? Math.max(commentsConn.totalCount, comments.length)
      : comments.length;
    reviewThreads.push({
      id,
      isResolved: thread.isResolved === true,
      commentCount: totalCount,
      comments,
    });
  }

  const requestNodes = (asRecord(node.reviewRequests)?.nodes as unknown[] | undefined) ?? [];
  const externalTeamsPending: string[] = [];
  for (const rawReq of requestNodes) {
    const reviewer = asRecord(asRecord(rawReq)?.requestedReviewer);
    if (reviewer?.__typename !== "Team") continue;
    const slug = nonEmptyString(reviewer.slug);
    if (slug && !externalTeamsPending.includes(slug)) {
      externalTeamsPending.push(slug);
    }
  }

  const prAuthor = asRecord(node.author);
  const prAuthorLogin = nonEmptyString(prAuthor?.login);
  const prAuthorAssociation = node.authorAssociation !== undefined
    ? parseAuthorAssociation(node.authorAssociation)
    : undefined;
  const isCrossRepository = node.isCrossRepository === true;
  const issueReferences = extractLinearIssueReferences(nonEmptyString(node.body));
  const baseRepository = nonEmptyString(asRecord(node.baseRepository)?.nameWithOwner)?.toLowerCase();
  issueReferences.push(...closingIssueKeys(asRecord(node.closingIssuesReferences), baseRepository));

  return {
    nodeId: nonEmptyString(node.id),
    pr: {
      number,
      url,
      title,
      state,
      headBranch,
      headOid,
      ...(issueReferences.length ? { issueReferences: [...new Set(issueReferences)] } : {}),
      ...(headCommittedAt !== undefined ? { headCommittedAt } : {}),
      mergeableState: normalizeDeliveryLoopMergeableState(
        typeof node.mergeable === "string" ? node.mergeable : undefined,
        typeof node.mergeStateStatus === "string" ? node.mergeStateStatus : undefined,
      ),
      autoMergeArmed: Boolean(asRecord(node.autoMergeRequest)),
      checks,
      reviews,
      reviewThreads,
      ...(externalTeamsPending.length > 0 ? { externalTeamsPending } : {}),
      ...(prAuthorLogin ? { authorLogin: prAuthorLogin } : {}),
      ...(prAuthorAssociation ? { authorAssociation: prAuthorAssociation } : {}),
      ...(isCrossRepository ? { isCrossRepository: true } : {}),
    },
  };
}

function closingIssueKeys(connection: Record<string, unknown> | undefined, baseRepository: string | undefined): string[] {
  const keys: string[] = [];
  for (const node of Array.isArray(connection?.nodes) ? connection.nodes : []) {
    const issue = asRecord(node);
    const repository = nonEmptyString(asRecord(issue?.repository)?.nameWithOwner);
    const number = issue?.number;
    if (!repository || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) continue;
    keys.push(repository.toLowerCase() === baseRepository ? `#${number}` : `${repository}#${number}`);
  }
  return keys;
}

export function parseDeliveryLoopPullRequests(raw: unknown): {
  pullRequests: FactoryDeliveryLoopPullRequest[];
  nodeIdsByNumber: Map<number, string>;
} {
  const data = asRecord(asRecord(raw)?.data);
  const repository = asRecord(data?.repository);
  const openNodes = (asRecord(repository?.openPullRequests)?.nodes as unknown[] | undefined) ?? [];
  const mergedNodes = (asRecord(repository?.mergedPullRequests)?.nodes as unknown[] | undefined) ?? [];

  const pullRequests: FactoryDeliveryLoopPullRequest[] = [];
  const nodeIdsByNumber = new Map<number, string>();
  const seenNumbers = new Set<number>();

  for (const rawNode of [...openNodes, ...mergedNodes]) {
    const parsed = parsePrNode(rawNode);
    if (!parsed || seenNumbers.has(parsed.pr.number)) continue;
    seenNumbers.add(parsed.pr.number);
    pullRequests.push(parsed.pr);
    if (parsed.nodeId) {
      nodeIdsByNumber.set(parsed.pr.number, parsed.nodeId);
    }
  }

  return { pullRequests, nodeIdsByNumber };
}

function assertGraphqlSuccess(raw: unknown, operation: string): void {
  const errors = asRecord(raw)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return;
  const messages = errors
    .map((entry) => nonEmptyString(asRecord(entry)?.message))
    .filter((msg): msg is string => Boolean(msg));
  throw new Error(messages.join("; ") || `GitHub GraphQL ${operation} failed.`);
}

export function extractReviewerVerdictFromOutput(output: unknown): "approve" | "request_changes" | undefined {
  const rec = asRecord(output);
  if (!rec) return undefined;
  const raw = nonEmptyString(rec.verdict) ?? nonEmptyString(rec.decision);
  if (raw === "approve" || raw === "approved") return "approve";
  if (raw === "request_changes" || raw === "changes_requested") return "request_changes";
  return undefined;
}

export interface HydratedGithubWorkItem {
  id: string;
  key: string;
  title: string;
  description?: string;
  kind?: "issue" | "red_main";
  externalUrl?: string;
  redMain?: FactoryDeliveryLoopRedMainMetadata;
  /** Initial state if not yet tracked, or terminal state override when closed externally. */
  state: FactoryDeliveryLoopState;
  /** When true, overrides persisted state (e.g. GitHub issue closed). */
  forceStateOverride?: boolean;
  labels: string[];
  updatedAt: number;
  authorLogin?: string;
  authorAssociation?: FactoryGitHubAuthorAssociation;
  blockedBy: FactoryDeliveryLoopBlockingIssueRef[];
  parentId?: string;
  parentKey?: string;
}

export interface HydratedLocalWorkItem {
  id: string;
  key: string;
  title: string;
  description?: string;
  source: "local_todo" | "local_brief";
  sourceTodoId?: string;
  sourceThreadUrl?: string;
  /** Initial state if not yet tracked, or terminal state override when resolved/dismissed externally. */
  state: FactoryDeliveryLoopState;
  /** When true, overrides persisted state (e.g. operator marked underlying ThreadTodo done or dismissed). */
  forceStateOverride?: boolean;
  labels: string[];
  branchName?: string;
  updatedAt: number;
  blockedBy: FactoryDeliveryLoopBlockingIssueRef[];
  preflightStatus?: FactoryDeliveryLoopPreflightStatus;
}

function reconcileTaskSnapshot(params: {
  prev?: FactoryDeliveryLoopIssueInput;
  issueIdentity: {
    id: string;
    key: string;
    title: string;
    description?: string;
    updatedAt: number;
  };
  matchedPr?: FactoryDeliveryLoopPullRequest;
  taskStatuses?: ReadonlyMap<string, ObservedDeliveryLoopTaskStatus>;
  now: number;
  defaultPreflightStatus?: FactoryDeliveryLoopPreflightStatus;
}): {
  liveTask?: FactoryDeliveryLoopLiveTask;
  lastCompletedTask?: FactoryDeliveryLoopLiveTask;
  preflightStatus: FactoryDeliveryLoopPreflightStatus;
  agentReviewedHeadOid?: string;
  agentReviewVerdict?: "approve" | "request_changes";
} {
  const { prev, issueIdentity, matchedPr, taskStatuses, now } = params;
  let liveTask: FactoryDeliveryLoopLiveTask | undefined = prev?.liveTask;
  let lastCompletedTask: FactoryDeliveryLoopLiveTask | undefined = prev?.lastCompletedTask;
  let preflightStatus: FactoryDeliveryLoopPreflightStatus = prev?.preflightStatus
    ?? params.defaultPreflightStatus
    ?? "none";
  let agentReviewedHeadOid = prev?.agentReviewedHeadOid;
  let agentReviewVerdict = prev?.agentReviewVerdict;

  if (liveTask && liveTask.status === "running") {
    const observed = taskStatuses?.get(liveTask.taskId);
    if (observed) {
      if (observed.status === "running") {
        if (observed.lastUpdatedAt !== undefined && observed.lastUpdatedAt > liveTask.lastUpdatedAt) {
          liveTask = { ...liveTask, lastUpdatedAt: observed.lastUpdatedAt };
        }
      } else {
        const prProgressed = Boolean(
          matchedPr
          && (
            !prev?.pr
            || prev.pr.headOid !== matchedPr.headOid
            || (matchedPr.headCommittedAt !== undefined && matchedPr.headCommittedAt >= liveTask.startedAt)
          ),
        );
        let finished: FactoryDeliveryLoopLiveTask = {
          ...liveTask,
          status: observed.status,
          lastUpdatedAt: observed.lastUpdatedAt ?? Math.max(liveTask.lastUpdatedAt, now),
          ...(observed.failureReason ? { failureReason: observed.failureReason } : {}),
          madeProgress: observed.madeProgress ?? (observed.status === "completed" ? prProgressed : false),
          ...(observed.output !== undefined ? { output: observed.output } : {}),
          ...(observed.assistantMessageId ? { assistantMessageId: observed.assistantMessageId } : {}),
        };

        if (finished.category === "preflight") {
          preflightStatus = finished.status === "completed" ? "posted" : "skipped";
        }
        if (finished.role === "reviewer" && finished.status === "completed") {
          const verdict = extractReviewerVerdictFromOutput(finished.output);
          if (!verdict) {
            // Fail closed: a reviewer thread that omits or malforms its JSON verdict
            // counts against reviewerBootRetries instead of spinning up to totalAttempts.
            finished = {
              ...finished,
              status: "failed",
              failureReason: "Reviewer completed without a parseable JSON verdict.",
              madeProgress: false,
            };
          } else {
            // Exact-head safety: stamp ONLY the headOid the reviewer was dispatched for,
            // never a newer commit pushed while the reviewer was running.
            const reviewedHeadOid = finished.targetHeadOid ?? prev?.pr?.headOid;
            if (reviewedHeadOid) {
              agentReviewedHeadOid = reviewedHeadOid;
              agentReviewVerdict = verdict;
            }
          }
        } else if (
          (finished.role === "builder" || finished.role === "fixer")
          && finished.status === "completed"
        ) {
          const candidateTask: FactoryDeliveryLoopLiveTask = observed.rawDisposition !== undefined
            ? { ...finished, output: observed.rawDisposition }
            : finished;
          const extracted = extractAndValidateTaskDisposition({
            task: candidateTask,
            issue: {
              ...issueIdentity,
              ...(matchedPr ? { pr: matchedPr } : {}),
            },
            now: finished.lastUpdatedAt || now,
          });
          if (extracted.kind === "valid") {
            finished = {
              ...finished,
              disposition: extracted.disposition,
              madeProgress: true,
            };
          } else if (extracted.kind === "invalid") {
            // Malformed or owner-rejected disposition (e.g. pr_opened with no observed PR
            // or self-duplicate) fails functionally so it consumes the attempt budget
            // instead of refunding as an infra crash.
            finished = {
              ...finished,
              status: "failed",
              failureReason: `Invalid structured run disposition: ${extracted.errors.join(" ")}`,
              madeProgress: true,
            };
          } else if (
            finished.role === "builder"
            && matchedPr
            && (matchedPr.state === "open" || matchedPr.state === "merged")
          ) {
            // Owner truth wins when a builder opened a real PR without emitting a JSON block.
            finished = {
              ...finished,
              disposition: {
                disposition: "pr_opened",
                summary: `Pull request #${matchedPr.number} observed on GitHub.`,
                prNumber: matchedPr.number,
                prUrl: matchedPr.url,
                branch: matchedPr.headBranch,
                headSha: matchedPr.headOid,
                taskClassificationId: deliveryLoopTaskClassificationId(finished),
                recordedAt: finished.lastUpdatedAt || now,
                issueUpdatedAtWhenRecorded: issueIdentity.updatedAt,
                issueContentFingerprint: computeDeliveryLoopContentFingerprint(
                  issueIdentity.title,
                  issueIdentity.description,
                ),
              },
              madeProgress: true,
            };
          }
        }

        lastCompletedTask = finished;
        liveTask = undefined;
      }
    }
  }

  return {
    liveTask,
    lastCompletedTask,
    preflightStatus,
    agentReviewedHeadOid,
    agentReviewVerdict,
  };
}

function isPausedOrRejectedDeliveryState(state: FactoryDeliveryLoopState): boolean {
  return state === "requires_human"
    || state === "input_required"
    || state === "deferred"
    || state === "waiting_on_subtasks"
    || state === "duplicate";
}

function movedOutOfPausedToActive(
  prev: FactoryDeliveryLoopIssueInput | undefined,
  resolvedState: FactoryDeliveryLoopState,
): boolean {
  return Boolean(
    prev
    && isPausedOrRejectedDeliveryState(prev.state)
    && (resolvedState === "todo" || resolvedState === "in_progress"),
  );
}

function resolvePreservedIntakeTriage(params: {
  prev?: FactoryDeliveryLoopIssueInput;
  resolvedState: FactoryDeliveryLoopState;
  title: string;
  description?: string;
  now: number;
}): FactoryDeliveryLoopIntakeTriageRecord | undefined {
  const prevTriage = params.prev?.intakeTriage;
  if (!prevTriage) return undefined;
  if (movedOutOfPausedToActive(params.prev, params.resolvedState) && prevTriage.outcome !== "agent_ready") {
    const {
      duplicateOf: _clearedDup,
      labelApplied: prevLabelApplied,
      ...restTriage
    } = prevTriage;
    return {
      ...restTriage,
      outcome: "agent_ready",
      route: "agent-ready",
      reason: "Operator moved work item back to active delivery; prior triage gate overridden.",
      contentFingerprint: computeDeliveryLoopContentFingerprint(params.title, params.description),
      triagedAt: params.now,
      ...(prevLabelApplied === "agent-ready" ? { labelApplied: "agent-ready" } : {}),
    };
  }
  return prevTriage;
}

function mergePreservedSubtaskBlockers(params: {
  prev?: FactoryDeliveryLoopIssueInput;
  resolvedState: FactoryDeliveryLoopState;
  incomingBlockedBy: FactoryDeliveryLoopBlockingIssueRef[];
  knownStateById: ReadonlyMap<string, FactoryDeliveryLoopState>;
}): FactoryDeliveryLoopBlockingIssueRef[] {
  const { prev, resolvedState, incomingBlockedBy, knownStateById } = params;
  if (
    resolvedState !== "waiting_on_subtasks"
    || prev?.lastDisposition?.disposition !== "split_into_subtasks"
  ) {
    return incomingBlockedBy;
  }
  const createdIds = new Set(
    (prev.lastDisposition.subtasks ?? [])
      .map((sub) => sub.createdIssueId)
      .filter((id): id is string => Boolean(id)),
  );
  if (createdIds.size === 0) return incomingBlockedBy;

  const existingIds = new Set(incomingBlockedBy.map((b) => b.id));
  const preserved: FactoryDeliveryLoopBlockingIssueRef[] = [];
  for (const prevBlocker of prev.blockedBy) {
    if (!createdIds.has(prevBlocker.id) || existingIds.has(prevBlocker.id)) continue;
    const latestState = knownStateById.get(prevBlocker.id);
    preserved.push(latestState && latestState !== prevBlocker.state
      ? { ...prevBlocker, state: latestState }
      : prevBlocker);
    existingIds.add(prevBlocker.id);
  }
  if (preserved.length === 0) return incomingBlockedBy;
  return [...incomingBlockedBy, ...preserved];
}

function applyOperatorReplyAssistantWatermark(
  lastCompletedTask: FactoryDeliveryLoopLiveTask | undefined,
  owningThreadId: string | undefined,
  operatorReply: { at: number; text?: string; latestAssistantMessageId?: string } | undefined,
): FactoryDeliveryLoopLiveTask | undefined {
  if (
    !operatorReply?.latestAssistantMessageId
    || !lastCompletedTask
    || (owningThreadId && lastCompletedTask.taskId !== owningThreadId)
    || lastCompletedTask.assistantMessageId === operatorReply.latestAssistantMessageId
  ) {
    return lastCompletedTask;
  }
  return {
    ...lastCompletedTask,
    assistantMessageId: operatorReply.latestAssistantMessageId,
  };
}

function preservedPlacementAndLeaseFields(
  prev: FactoryDeliveryLoopIssueInput | undefined,
  liveTask: FactoryDeliveryLoopLiveTask | undefined,
  fresh: Pick<FactoryDeliveryLoopIssueInput, "authorLogin" | "authorAssociation"> = {},
): Partial<FactoryDeliveryLoopIssueInput> {
  // A fresh author replaces both stored fields, so an old login cannot vouch for a new association.
  const { authorLogin, authorAssociation } = fresh.authorAssociation ? fresh : prev ?? {};
  const author = {
    ...(authorLogin ? { authorLogin } : {}),
    ...(authorAssociation ? { authorAssociation } : {}),
  };
  if (!prev) return author;
  const taskRunning = liveTask?.status === "running";
  return {
    ...author,
    ...(prev.isExternalContributor !== undefined ? { isExternalContributor: prev.isExternalContributor } : {}),
    ...(prev.placementOverride ? { placementOverride: prev.placementOverride } : {}),
    // Always preserve prev.executionLease across hydration even when the task is no longer running
    // so factory-delivery-loop-runtime can clear heartbeats and release CPU checkouts before dropping it.
    // Keep canonical key order (`executionLease` before `leaseGeneration`) matching applyPlannedActionToIssue
    // so idle JSON diffing makes zero spurious SQLite commits.
    ...(prev.executionLease ? { executionLease: prev.executionLease } : {}),
    ...(prev.leaseGeneration !== undefined ? { leaseGeneration: prev.leaseGeneration } : {}),
    ...(prev.lastDispatchKey !== undefined ? { lastDispatchKey: prev.lastDispatchKey } : {}),
    ...(!taskRunning && prev.placementBlockedReason ? { placementBlockedReason: prev.placementBlockedReason } : {}),
    ...(!taskRunning && prev.placementBlockedDetail ? { placementBlockedDetail: prev.placementBlockedDetail } : {}),
  };
}

export function mergeHydratedDeliveryLoopIssues(input: {
  linearIssues: readonly HydratedLinearIssue[];
  linearFullSync?: boolean;
  /** Jira issues; they follow the Linear lane but always persist `source: "atlassian"`. */
  atlassianIssues?: readonly HydratedLinearIssue[];
  /** `false` keeps persisted Jira rows the read did not cover; `true` retires them. */
  atlassianFullSync?: boolean;
  localWorkItems?: readonly HydratedLocalWorkItem[];
  githubWorkItems?: readonly HydratedGithubWorkItem[];
  githubFullSync?: boolean;
  pullRequests: readonly FactoryDeliveryLoopPullRequest[];
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
  taskStatuses?: ReadonlyMap<string, ObservedDeliveryLoopTaskStatus>;
  operatorReplies?: ReadonlyMap<string, { at: number; text?: string; latestAssistantMessageId?: string }>;
  teamStatuses?: readonly LinearWorkflowStatus[];
  now: number;
}): FactoryDeliveryLoopIssueInput[] {
  const persistedById = new Map<string, FactoryDeliveryLoopIssueInput>();
  for (const issue of input.persistedIssues) {
    persistedById.set(issue.id, issue);
  }
  const knownStateById = new Map<string, FactoryDeliveryLoopState>();
  // Tracker-owned issues: Linear first, then Jira. A Jira id never collides
  // with a Linear id (`atlassian:` prefix), so emission order is the only effect.
  const trackerIssues: Array<{ issue: HydratedLinearIssue; jira: boolean }> = [
    ...input.linearIssues.map((issue) => ({ issue, jira: false })),
    ...(input.atlassianIssues ?? []).map((issue) => ({ issue, jira: true })),
  ];
  for (const { issue } of trackerIssues) {
    knownStateById.set(issue.id, issue.state);
  }
  for (const local of input.localWorkItems ?? []) {
    if (!knownStateById.has(local.id)) {
      const prev = persistedById.get(local.id);
      knownStateById.set(local.id, local.forceStateOverride ? local.state : (prev ? prev.state : local.state));
    }
  }
  for (const gh of input.githubWorkItems ?? []) {
    if (!knownStateById.has(gh.id)) {
      const prev = persistedById.get(gh.id);
      const prevIsTerminal = prev !== undefined
        && (prev.state === "done" || prev.state === "canceled" || prev.state === "duplicate");
      const sameResolvedRedMainRun = prevIsTerminal
        && gh.kind === "red_main"
        && !gh.forceStateOverride
        && Boolean(gh.redMain?.runId && gh.redMain.runId === prev?.redMain?.runId);
      knownStateById.set(
        gh.id,
        gh.forceStateOverride
          ? gh.state
          : sameResolvedRedMainRun
            ? prev.state
            : (prev && !prevIsTerminal ? prev.state : gh.state),
      );
    }
  }
  const matchPr = createPullRequestMatcher(input.pullRequests);
  const merged: FactoryDeliveryLoopIssueInput[] = [];
  const emittedIds = new Set<string>();

  for (const { issue: linear, jira } of trackerIssues) {
    if (emittedIds.has(linear.id)) continue;
    const prev = persistedById.get(linear.id);
    const matchedPr = matchPr({
      key: linear.key,
      branchName: linear.branchName ?? prev?.branchName,
    });

    const reconciled = reconcileTaskSnapshot({
      prev,
      issueIdentity: {
        id: linear.id,
        key: linear.key,
        title: linear.title,
        description: linear.description,
        updatedAt: linear.updatedAt || prev?.updatedAt || input.now,
      },
      matchedPr,
      taskStatuses: input.taskStatuses,
      now: input.now,
    });

    // Preserve local delivery-loop sub-states (e.g. pending_ci, applying_feedback,
    // external_review_required, approved, input_required, deferred, waiting_on_subtasks)
    // when Linear only has coarse fallback workflow buckets and lacks a dedicated status.
    // Jira workflows are per project and not read here, so a coarse Jira
    // status keeps the finer local state it is a fallback for, but only while
    // Jira still shows the status that state was reconciled with (normally
    // the one Factory moved it to). Any other status means a person moved
    // the issue, and Jira wins. A row with no recorded status, or a read
    // without a status name, keeps the local state.
    const currentJiraStatus = jira ? linear.statusName?.trim() || undefined : undefined;
    const jiraMovedElsewhere = Boolean(
      currentJiraStatus
      && prev?.jiraStatusName
      && !sameJiraStatusName(prev.jiraStatusName, currentJiraStatus),
    );
    const preserveFallbackSubstate = jira
      ? Boolean(prev && isJiraFallbackState(prev.state, linear.state) && !jiraMovedElsewhere)
      : Boolean(
        prev
        && isLinearFallbackCoarseState(prev.state, linear.state)
        && (
          !input.teamStatuses
          || input.teamStatuses.length === 0
          || !hasDedicatedLinearState(prev.state, input.teamStatuses)
        ),
      );
    const resolvedState = preserveFallbackSubstate && prev ? prev.state : linear.state;
    // The status the resolved state is now reconciled with: unchanged while a
    // substate survives, otherwise the status just read from Jira.
    const nextJiraStatusName = !jira
      ? undefined
      : preserveFallbackSubstate
        ? prev?.jiraStatusName ?? currentJiraStatus
        : currentJiraStatus;
    const operatorReply = input.operatorReplies?.get(linear.id);
    const nextOperatorReplyAt = operatorReply
      ? Math.max(operatorReply.at, prev?.operatorReplyAt ?? 0)
      : prev?.operatorReplyAt;
    const nextOperatorReplyText = operatorReply?.text ?? prev?.operatorReplyText;
    const nextLastCompletedTask = applyOperatorReplyAssistantWatermark(
      reconciled.lastCompletedTask,
      prev?.owningThreadId,
      operatorReply,
    );
    const nextIntakeTriage = resolvePreservedIntakeTriage({
      prev,
      resolvedState,
      title: linear.title,
      description: linear.description,
      now: input.now,
    });
    const nextLastDisposition = movedOutOfPausedToActive(prev, resolvedState)
      ? undefined
      : prev?.lastDisposition;
    const baseBlockedBy = linear.relationsHydrated === false && prev?.blockedBy
      ? prev.blockedBy
      : linear.blockedBy;
    const nextBlockedBy = mergePreservedSubtaskBlockers({
      prev,
      resolvedState,
      incomingBlockedBy: baseBlockedBy,
      knownStateById,
    });

    // Keep updatedAt deterministic for zero-commit idle ticks without redundant
    // JSON serialization on new issues or when timestamps already advanced.
    const linearUpdatedAt = linear.updatedAt || prev?.updatedAt || input.now;
    const updatedAt = prev
      ? (linearUpdatedAt > prev.updatedAt
        || nextOperatorReplyAt !== prev.operatorReplyAt
        || (reconciled.liveTask !== prev.liveTask
          && JSON.stringify(reconciled.liveTask) !== JSON.stringify(prev.liveTask))
        || (nextLastCompletedTask !== prev.lastCompletedTask
          && JSON.stringify(nextLastCompletedTask) !== JSON.stringify(prev.lastCompletedTask))
        || (matchedPr !== prev.pr && JSON.stringify(matchedPr) !== JSON.stringify(prev.pr))
        ? Math.max(linearUpdatedAt, prev.updatedAt)
        : prev.updatedAt)
      : linearUpdatedAt;

    emittedIds.add(linear.id);
    merged.push({
      id: linear.id,
      key: linear.key,
      title: linear.title,
      ...(linear.description ? { description: linear.description } : {}),
      ...(jira ? { source: "atlassian" as const } : prev?.source ? { source: prev.source } : {}),
      ...(linear.url ? { externalUrl: linear.url } : prev?.externalUrl ? { externalUrl: prev.externalUrl } : {}),
      state: resolvedState,
      ...(nextJiraStatusName ? { jiraStatusName: nextJiraStatusName } : {}),
      labels: linear.labels,
      ...(linear.branchName ? { branchName: linear.branchName } : prev?.branchName ? { branchName: prev.branchName } : {}),
      ...(prev?.releasedAt !== undefined ? { releasedAt: prev.releasedAt } : {}),
      updatedAt,
      blockedBy: nextBlockedBy,
      preflightStatus: reconciled.preflightStatus,
      ...(matchedPr ? { pr: matchedPr } : {}),
      ...(prev?.owningThreadId ? { owningThreadId: prev.owningThreadId } : {}),
      ...(prev?.owningWorktreePath ? { owningWorktreePath: prev.owningWorktreePath } : {}),
      ...(prev?.adoptedThread ? { adoptedThread: true } : {}),
      ...(prev?.worktreeCleanedUpAt !== undefined ? { worktreeCleanedUpAt: prev.worktreeCleanedUpAt } : {}),
      ...(reconciled.liveTask ? { liveTask: reconciled.liveTask } : {}),
      ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
      ...(reconciled.agentReviewedHeadOid ? { agentReviewedHeadOid: reconciled.agentReviewedHeadOid } : {}),
      ...(reconciled.agentReviewVerdict ? { agentReviewVerdict: reconciled.agentReviewVerdict } : {}),
      ...(prev?.autoMergeDisarmed ? { autoMergeDisarmed: prev.autoMergeDisarmed } : {}),
      attempts: prev?.attempts ?? createEmptyDeliveryLoopAttempts(),
      ...(prev?.previousStateBeforeEscalation ? { previousStateBeforeEscalation: prev.previousStateBeforeEscalation } : {}),
      ...(prev?.untrustedComments ? { untrustedComments: prev.untrustedComments } : {}),
      ...(nextLastDisposition ? { lastDisposition: nextLastDisposition } : {}),
      ...(nextIntakeTriage ? { intakeTriage: nextIntakeTriage } : {}),
      ...(nextOperatorReplyAt !== undefined ? { operatorReplyAt: nextOperatorReplyAt } : {}),
      ...(nextOperatorReplyText ? { operatorReplyText: nextOperatorReplyText } : {}),
      ...preservedPlacementAndLeaseFields(prev, reconciled.liveTask),
    });
  }

  for (const local of input.localWorkItems ?? []) {
    if (emittedIds.has(local.id)) continue;
    const prev = persistedById.get(local.id);
    const matchedPr = matchPr({
      key: local.key,
      branchName: local.branchName ?? prev?.branchName,
    });
    const reconciled = reconcileTaskSnapshot({
      prev,
      issueIdentity: {
        id: local.id,
        key: local.key,
        title: local.title,
        description: local.description,
        updatedAt: local.updatedAt || prev?.updatedAt || input.now,
      },
      matchedPr,
      taskStatuses: input.taskStatuses,
      now: input.now,
      defaultPreflightStatus: local.preflightStatus ?? "skipped",
    });

    const resolvedState = local.forceStateOverride
      ? local.state
      : (prev ? prev.state : local.state);
    const operatorReply = input.operatorReplies?.get(local.id);
    const nextOperatorReplyAt = operatorReply
      ? Math.max(operatorReply.at, prev?.operatorReplyAt ?? 0)
      : prev?.operatorReplyAt;
    const nextOperatorReplyText = operatorReply?.text ?? prev?.operatorReplyText;
    const nextLastCompletedTask = applyOperatorReplyAssistantWatermark(
      reconciled.lastCompletedTask,
      prev?.owningThreadId,
      operatorReply,
    );
    const nextIntakeTriage = resolvePreservedIntakeTriage({
      prev,
      resolvedState,
      title: local.title,
      description: local.description,
      now: input.now,
    });
    const nextLastDisposition = movedOutOfPausedToActive(prev, resolvedState)
      ? undefined
      : prev?.lastDisposition;
    const nextBlockedBy = mergePreservedSubtaskBlockers({
      prev,
      resolvedState,
      incomingBlockedBy: local.blockedBy,
      knownStateById,
    });
    const localUpdatedAt = local.updatedAt || prev?.updatedAt || input.now;
    const updatedAt = prev
      ? (localUpdatedAt > prev.updatedAt
        || resolvedState !== prev.state
        || nextOperatorReplyAt !== prev.operatorReplyAt
        || (reconciled.liveTask !== prev.liveTask
          && JSON.stringify(reconciled.liveTask) !== JSON.stringify(prev.liveTask))
        || (nextLastCompletedTask !== prev.lastCompletedTask
          && JSON.stringify(nextLastCompletedTask) !== JSON.stringify(prev.lastCompletedTask))
        || (matchedPr !== prev.pr && JSON.stringify(matchedPr) !== JSON.stringify(prev.pr))
        ? Math.max(localUpdatedAt, prev.updatedAt)
        : prev.updatedAt)
      : localUpdatedAt;

    emittedIds.add(local.id);
    merged.push({
      id: local.id,
      key: local.key,
      title: local.title,
      ...(local.description ? { description: local.description } : {}),
      source: local.source,
      ...(local.sourceTodoId ? { sourceTodoId: local.sourceTodoId } : {}),
      ...(local.sourceThreadUrl ? { sourceThreadUrl: local.sourceThreadUrl } : {}),
      state: resolvedState,
      labels: local.labels,
      ...(local.branchName ? { branchName: local.branchName } : prev?.branchName ? { branchName: prev.branchName } : {}),
      ...(prev?.releasedAt !== undefined ? { releasedAt: prev.releasedAt } : {}),
      updatedAt,
      blockedBy: nextBlockedBy,
      preflightStatus: reconciled.preflightStatus,
      ...(matchedPr ? { pr: matchedPr } : {}),
      ...(prev?.owningThreadId ? { owningThreadId: prev.owningThreadId } : {}),
      ...(prev?.owningWorktreePath ? { owningWorktreePath: prev.owningWorktreePath } : {}),
      ...(prev?.adoptedThread ? { adoptedThread: true } : {}),
      ...(prev?.worktreeCleanedUpAt !== undefined ? { worktreeCleanedUpAt: prev.worktreeCleanedUpAt } : {}),
      ...(reconciled.liveTask ? { liveTask: reconciled.liveTask } : {}),
      ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
      ...(reconciled.agentReviewedHeadOid ? { agentReviewedHeadOid: reconciled.agentReviewedHeadOid } : {}),
      ...(reconciled.agentReviewVerdict ? { agentReviewVerdict: reconciled.agentReviewVerdict } : {}),
      ...(prev?.autoMergeDisarmed ? { autoMergeDisarmed: prev.autoMergeDisarmed } : {}),
      attempts: prev?.attempts ?? createEmptyDeliveryLoopAttempts(),
      ...(prev?.previousStateBeforeEscalation ? { previousStateBeforeEscalation: prev.previousStateBeforeEscalation } : {}),
      ...(prev?.untrustedComments ? { untrustedComments: prev.untrustedComments } : {}),
      ...(nextLastDisposition ? { lastDisposition: nextLastDisposition } : {}),
      ...(nextIntakeTriage ? { intakeTriage: nextIntakeTriage } : {}),
      ...(nextOperatorReplyAt !== undefined ? { operatorReplyAt: nextOperatorReplyAt } : {}),
      ...(nextOperatorReplyText ? { operatorReplyText: nextOperatorReplyText } : {}),
      ...preservedPlacementAndLeaseFields(prev, reconciled.liveTask),
    });
  }

  for (const gh of input.githubWorkItems ?? []) {
    if (emittedIds.has(gh.id)) continue;
    const prev = persistedById.get(gh.id);
    const prevIsTerminal = prev !== undefined
      && (prev.state === "done" || prev.state === "canceled" || prev.state === "duplicate");
    const sameResolvedRedMainRun = prevIsTerminal
      && gh.kind === "red_main"
      && !gh.forceStateOverride
      && Boolean(gh.redMain?.runId && gh.redMain.runId === prev?.redMain?.runId);
    const resolvedState = gh.forceStateOverride
      ? gh.state
      : sameResolvedRedMainRun
        ? prev.state
        : (prev && !prevIsTerminal ? prev.state : gh.state);
    const redMainRecurred = prevIsTerminal
      && gh.kind === "red_main"
      && resolvedState !== "done"
      && resolvedState !== "canceled"
      && resolvedState !== "duplicate"
      && Boolean(gh.redMain?.runId && gh.redMain.runId !== prev?.redMain?.runId);
    const effectivePrev = redMainRecurred ? undefined : prev;
    const matchedPr = matchPr({
      key: gh.key,
      branchName: effectivePrev?.branchName,
    }) ?? (!redMainRecurred && prev && !prevIsTerminal
      ? matchPr({
        key: prev.key,
        branchName: prev.branchName ?? prev.pr?.headBranch,
      })
      : undefined);
    const reconciled = reconcileTaskSnapshot({
      prev: effectivePrev,
      issueIdentity: {
        id: gh.id,
        key: gh.key,
        title: gh.title,
        description: gh.description,
        updatedAt: gh.updatedAt || effectivePrev?.updatedAt || input.now,
      },
      matchedPr,
      taskStatuses: input.taskStatuses,
      now: input.now,
      defaultPreflightStatus: "skipped",
    });
    const operatorReply = input.operatorReplies?.get(gh.id);
    const nextOperatorReplyAt = operatorReply
      ? Math.max(operatorReply.at, effectivePrev?.operatorReplyAt ?? 0)
      : effectivePrev?.operatorReplyAt;
    const nextOperatorReplyText = operatorReply?.text ?? effectivePrev?.operatorReplyText;
    const nextLastCompletedTask = redMainRecurred
      ? undefined
      : applyOperatorReplyAssistantWatermark(
        reconciled.lastCompletedTask,
        effectivePrev?.owningThreadId,
        operatorReply,
      );
    const nextIntakeTriage = resolvePreservedIntakeTriage({
      prev: effectivePrev,
      resolvedState,
      title: gh.title,
      description: gh.description,
      now: input.now,
    });
    const nextLastDisposition = redMainRecurred || movedOutOfPausedToActive(effectivePrev, resolvedState)
      ? undefined
      : effectivePrev?.lastDisposition;
    const nextBlockedBy = mergePreservedSubtaskBlockers({
      prev: effectivePrev,
      resolvedState,
      incomingBlockedBy: gh.blockedBy,
      knownStateById,
    });
    const ghUpdatedAt = gh.updatedAt || prev?.updatedAt || input.now;
    const updatedAt = effectivePrev
      ? (ghUpdatedAt > effectivePrev.updatedAt
        || resolvedState !== effectivePrev.state
        || nextOperatorReplyAt !== effectivePrev.operatorReplyAt
        || (reconciled.liveTask !== effectivePrev.liveTask
          && JSON.stringify(reconciled.liveTask) !== JSON.stringify(effectivePrev.liveTask))
        || (nextLastCompletedTask !== effectivePrev.lastCompletedTask
          && JSON.stringify(nextLastCompletedTask) !== JSON.stringify(effectivePrev.lastCompletedTask))
        || (matchedPr !== effectivePrev.pr && JSON.stringify(matchedPr) !== JSON.stringify(effectivePrev.pr))
        ? Math.max(ghUpdatedAt, effectivePrev.updatedAt)
        : effectivePrev.updatedAt)
      : ghUpdatedAt;

    emittedIds.add(gh.id);
    merged.push({
      id: gh.id,
      key: gh.key,
      title: gh.title,
      ...(gh.description ? { description: gh.description } : {}),
      source: "github",
      ...(gh.kind ? { kind: gh.kind } : effectivePrev?.kind ? { kind: effectivePrev.kind } : {}),
      ...(gh.externalUrl ? { externalUrl: gh.externalUrl } : effectivePrev?.externalUrl ? { externalUrl: effectivePrev.externalUrl } : {}),
      ...(gh.redMain ? { redMain: gh.redMain } : effectivePrev?.redMain ? { redMain: effectivePrev.redMain } : {}),
      state: resolvedState,
      labels: gh.labels,
      ...(effectivePrev?.branchName ? { branchName: effectivePrev.branchName } : {}),
      ...(effectivePrev?.releasedAt !== undefined ? { releasedAt: effectivePrev.releasedAt } : {}),
      updatedAt,
      blockedBy: nextBlockedBy,
      ...(gh.parentId ? { parentId: gh.parentId } : effectivePrev?.parentId ? { parentId: effectivePrev.parentId } : {}),
      ...(gh.parentKey ? { parentKey: gh.parentKey } : effectivePrev?.parentKey ? { parentKey: effectivePrev.parentKey } : {}),
      preflightStatus: redMainRecurred ? "skipped" : reconciled.preflightStatus,
      ...(matchedPr ? { pr: matchedPr } : {}),
      ...(effectivePrev?.owningThreadId ? { owningThreadId: effectivePrev.owningThreadId } : {}),
      ...(effectivePrev?.owningWorktreePath ? { owningWorktreePath: effectivePrev.owningWorktreePath } : {}),
      ...(effectivePrev?.adoptedThread ? { adoptedThread: true } : {}),
      ...(effectivePrev?.worktreeCleanedUpAt !== undefined ? { worktreeCleanedUpAt: effectivePrev.worktreeCleanedUpAt } : {}),
      ...(!redMainRecurred && reconciled.liveTask ? { liveTask: reconciled.liveTask } : {}),
      ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
      ...(!redMainRecurred && reconciled.agentReviewedHeadOid ? { agentReviewedHeadOid: reconciled.agentReviewedHeadOid } : {}),
      ...(!redMainRecurred && reconciled.agentReviewVerdict ? { agentReviewVerdict: reconciled.agentReviewVerdict } : {}),
      ...(effectivePrev?.autoMergeDisarmed ? { autoMergeDisarmed: effectivePrev.autoMergeDisarmed } : {}),
      attempts: effectivePrev?.attempts ?? createEmptyDeliveryLoopAttempts(),
      ...(effectivePrev?.previousStateBeforeEscalation ? { previousStateBeforeEscalation: effectivePrev.previousStateBeforeEscalation } : {}),
      ...(effectivePrev?.untrustedComments ? { untrustedComments: effectivePrev.untrustedComments } : {}),
      ...(nextLastDisposition ? { lastDisposition: nextLastDisposition } : {}),
      ...(nextIntakeTriage ? { intakeTriage: nextIntakeTriage } : {}),
      ...(nextOperatorReplyAt !== undefined ? { operatorReplyAt: nextOperatorReplyAt } : {}),
      ...(nextOperatorReplyText ? { operatorReplyText: nextOperatorReplyText } : {}),
      ...preservedPlacementAndLeaseFields(effectivePrev, redMainRecurred ? undefined : reconciled.liveTask, gh),
    });
  }

  // Always preserve persisted local work items (e.g. local briefs or locally
  // enrolled items) and persisted GitHub issues not covered by a complete sync,
  // hydrating their PR and liveTask status even when Linear sync is disabled.
  for (const prev of input.persistedIssues) {
    if (emittedIds.has(prev.id)) continue;
    const isPreservedLocal = prev.source === "local_todo" || prev.source === "local_brief";
    const isPreservedGithub = prev.source === "github" && input.githubFullSync !== true;
    const isPreservedLinear = (prev.source === undefined || prev.source === "linear")
      && input.linearFullSync === false;
    const isPreservedAtlassian = prev.source === "atlassian" && input.atlassianFullSync === false;
    if (!isPreservedLocal && !isPreservedGithub && !isPreservedLinear && !isPreservedAtlassian) continue;
    const matchedPr = matchPr({
      key: prev.key,
      branchName: prev.branchName,
    });
    const reconciled = reconcileTaskSnapshot({
      prev,
      issueIdentity: {
        id: prev.id,
        key: prev.key,
        title: prev.title,
        description: prev.description,
        updatedAt: prev.updatedAt,
      },
      matchedPr,
      taskStatuses: input.taskStatuses,
      now: input.now,
      defaultPreflightStatus: prev.preflightStatus,
    });
    const operatorReply = input.operatorReplies?.get(prev.id);
    const nextOperatorReplyAt = operatorReply
      ? Math.max(operatorReply.at, prev.operatorReplyAt ?? 0)
      : prev.operatorReplyAt;
    const nextOperatorReplyText = operatorReply?.text ?? prev.operatorReplyText;
    const nextLastCompletedTask = applyOperatorReplyAssistantWatermark(
      reconciled.lastCompletedTask,
      prev.owningThreadId,
      operatorReply,
    );
    const changed = nextOperatorReplyAt !== prev.operatorReplyAt
      || nextOperatorReplyText !== prev.operatorReplyText
      || (reconciled.liveTask !== prev.liveTask
        && JSON.stringify(reconciled.liveTask) !== JSON.stringify(prev.liveTask))
      || (nextLastCompletedTask !== prev.lastCompletedTask
        && JSON.stringify(nextLastCompletedTask) !== JSON.stringify(prev.lastCompletedTask))
      || (matchedPr !== prev.pr && JSON.stringify(matchedPr) !== JSON.stringify(prev.pr));
    emittedIds.add(prev.id);
    if (!changed) {
      merged.push(prev);
      continue;
    }
    const { liveTask: _prevLiveTask, pr: _prevPr, executionLease: _prevLease, ...restPrev } = prev;
    merged.push({
      ...restPrev,
      updatedAt: Math.max(prev.updatedAt, input.now),
      preflightStatus: reconciled.preflightStatus,
      ...(matchedPr ? { pr: matchedPr } : {}),
      ...(reconciled.liveTask ? { liveTask: reconciled.liveTask } : {}),
      ...(prev.executionLease ? { executionLease: prev.executionLease } : {}),
      ...(nextLastCompletedTask ? { lastCompletedTask: nextLastCompletedTask } : {}),
      ...(reconciled.agentReviewedHeadOid ? { agentReviewedHeadOid: reconciled.agentReviewedHeadOid } : {}),
      ...(reconciled.agentReviewVerdict ? { agentReviewVerdict: reconciled.agentReviewVerdict } : {}),
      ...(nextOperatorReplyAt !== undefined ? { operatorReplyAt: nextOperatorReplyAt } : {}),
      ...(nextOperatorReplyText ? { operatorReplyText: nextOperatorReplyText } : {}),
    });
  }

  return merged;
}

const MAX_PR_NODE_ID_CACHE_ENTRIES = 500;

export function createFactoryDeliveryLoopGithubClient(
  options: FactoryDeliveryLoopGithubClientOptions,
): FactoryDeliveryLoopGithubClient {
  const prNodeIdCache = new Map<string, string>();

  function cacheKey(projectKey: string, prNumber: number): string {
    return `${projectKey}#${prNumber}`;
  }

  function rememberPrNodeId(projectKey: string, prNumber: number, nodeId: string): void {
    const key = cacheKey(projectKey, prNumber);
    prNodeIdCache.delete(key);
    prNodeIdCache.set(key, nodeId);
    while (prNodeIdCache.size > MAX_PR_NODE_ID_CACHE_ENTRIES) {
      const oldest = prNodeIdCache.keys().next().value;
      if (oldest === undefined) break;
      prNodeIdCache.delete(oldest);
    }
  }

  async function requireRepo(projectKey: string): Promise<ForgeRepository> {
    if (options.isGithubEnabled && !options.isGithubEnabled()) {
      throw new Error("GitHub integration is disabled in Settings.");
    }
    const repo = await options.resolveRepository(projectKey);
    if (!repo) {
      throw new Error(`Unable to resolve a GitHub origin repository for project '${projectKey}'.`);
    }
    return repo;
  }

  async function resolvePullRequestNodeId(
    projectKey: string,
    repo: ForgeRepository,
    prNumber: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const cached = prNodeIdCache.get(cacheKey(projectKey, prNumber));
    if (cached) return cached;
    const raw = await options.requestGithub(
      repo,
      {
        graphql: true,
        path: "",
        body: {
          query: FETCH_PR_NODE_ID_QUERY,
          variables: { owner: repo.owner, name: repo.repo, number: prNumber },
        },
      },
      signal,
    );
    assertGraphqlSuccess(raw, "pullRequest node lookup");
    const pr = asRecord(asRecord(asRecord(asRecord(raw)?.data)?.repository)?.pullRequest);
    const id = nonEmptyString(pr?.id);
    if (!id) {
      throw new Error(`GitHub pull request #${prNumber} was not found in ${repo.owner}/${repo.repo}.`);
    }
    rememberPrNodeId(projectKey, prNumber, id);
    return id;
  }

  async function completeClosingIssues(
    repo: ForgeRepository, pr: FactoryDeliveryLoopPullRequest, firstPage: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<FactoryDeliveryLoopPullRequest> {
    let pageInfo = asRecord(firstPage?.pageInfo);
    if (pageInfo?.hasNextPage !== true) return pr;
    const keys = new Set(pr.issueReferences);
    const cursors = new Set<string>();
    while (pageInfo?.hasNextPage === true) {
      signal?.throwIfAborted();
      const after = nonEmptyString(pageInfo.endCursor);
      if (!after || cursors.has(after)) throw new Error(`Closing issue pagination for PR #${pr.number} did not advance.`);
      cursors.add(after);
      const raw = await options.requestGithub(repo, {
        graphql: true, path: "",
        body: {
          query: FETCH_PR_CLOSING_ISSUES_QUERY,
          variables: { owner: repo.owner, name: repo.repo, number: pr.number, after },
        },
      }, signal);
      assertGraphqlSuccess(raw, "pullRequest closing issue hydration");
      const repository = asRecord(asRecord(asRecord(raw)?.data)?.repository);
      const connection = asRecord(asRecord(repository?.pullRequest)?.closingIssuesReferences);
      pageInfo = asRecord(connection?.pageInfo);
      if (!connection || typeof pageInfo?.hasNextPage !== "boolean" || !Array.isArray(connection.nodes)) {
        throw new Error(`Closing issue inventory for PR #${pr.number} was incomplete.`);
      }
      for (const key of closingIssueKeys(connection, `${repo.owner}/${repo.repo}`.toLowerCase())) keys.add(key);
    }
    return { ...pr, issueReferences: [...keys] };
  }

  return {
    async fetchPullRequests({ projectKey, signal }): Promise<FactoryDeliveryLoopPullRequest[]> {
      const repo = await options.resolveRepository(projectKey);
      if (!repo) return [];
      const byNumber = new Map<number, FactoryDeliveryLoopPullRequest>();
      const openedCursors = new Set<string>();
      let after: string | undefined;
      for (;;) {
        signal?.throwIfAborted();
        const raw = await options.requestGithub(
          repo,
          {
            graphql: true,
            path: "",
            body: {
              query: FETCH_DELIVERY_LOOP_PRS_QUERY,
              variables: { owner: repo.owner, name: repo.repo, after: after ?? null, includeMerged: !after },
            },
          },
          signal,
        );
        assertGraphqlSuccess(raw, "pullRequests hydration");
        const repository = asRecord(asRecord(asRecord(raw)?.data)?.repository);
        const open = asRecord(repository?.openPullRequests);
        const closingByPrNumber = new Map<unknown, Record<string, unknown> | undefined>();
        for (const node of Array.isArray(open?.nodes) ? open.nodes : []) {
          const entry = asRecord(node);
          closingByPrNumber.set(entry?.number, asRecord(entry?.closingIssuesReferences));
        }
        const repositoryKey = normalizeCanonicalRepositoryKey(`${repo.host}/${repo.owner}/${repo.repo}`);
        const { pullRequests, nodeIdsByNumber } = parseDeliveryLoopPullRequests(raw);
        for (const pr of pullRequests) {
          const complete = await completeClosingIssues(repo, pr, closingByPrNumber.get(pr.number), signal);
          byNumber.set(pr.number, { ...complete, ...(repositoryKey ? { repositoryKey } : {}) });
        }
        for (const [prNumber, nodeId] of nodeIdsByNumber) rememberPrNodeId(projectKey, prNumber, nodeId);
        const pageInfo = asRecord(open?.pageInfo);
        if (pageInfo?.hasNextPage !== true) break;
        after = nonEmptyString(pageInfo.endCursor);
        if (!after || openedCursors.has(after)) throw new Error("GitHub open pull request pagination did not advance.");
        openedCursors.add(after);
      }
      return [...byNumber.values()];
    },

    async disarmAutoMerge({ projectKey, prNumber, signal }): Promise<void> {
      const repo = await requireRepo(projectKey);
      const pullRequestId = await resolvePullRequestNodeId(projectKey, repo, prNumber, signal);
      let raw: unknown;
      try {
        raw = await options.requestGithub(
          repo,
          {
            graphql: true,
            path: "",
            body: {
              query: DISABLE_AUTO_MERGE_MUTATION,
              variables: { pullRequestId },
            },
          },
          signal,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/auto.?merge.*not enabled/i.test(message)) {
          return;
        }
        throw error;
      }
      const errors = asRecord(raw)?.errors;
      if (Array.isArray(errors) && errors.length > 0) {
        const messages = errors
          .map((entry) => nonEmptyString(asRecord(entry)?.message) ?? "")
          .filter(Boolean);
        // Treat already-disabled auto-merge as idempotent success.
        const alreadyDisabled = messages.length > 0 && messages.every((msg) => /auto.?merge.*not enabled/i.test(msg));
        if (!alreadyDisabled) {
          throw new Error(messages.join("; ") || `Failed to disarm auto-merge on PR #${prNumber}.`);
        }
      }
    },

    async armAutoMerge({ projectKey, prNumber, headOid, signal }): Promise<void> {
      const repo = await requireRepo(projectKey);
      const pullRequestId = await resolvePullRequestNodeId(projectKey, repo, prNumber, signal);
      const raw = await options.requestGithub(
        repo,
        {
          graphql: true,
          path: "",
          body: {
            query: ENABLE_AUTO_MERGE_MUTATION,
            variables: { pullRequestId, expectedHeadOid: headOid },
          },
          beforeDispatch: options.requireAutoMergeOwner,
        },
        signal,
      );
      assertGraphqlSuccess(raw, `enablePullRequestAutoMerge(#${prNumber})`);
    },
  };
}
