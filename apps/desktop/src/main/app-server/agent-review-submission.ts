import { createHash } from "node:crypto";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import type { StartReviewRequest } from "@pwragent/shared/contracts/agent";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReviewContext,
  AppServerReviewPullRequestSnapshot,
  AppServerReviewTarget,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import { reviewContextPullRequests, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { reviewPullRequestSnapshots } from "../pr-status/active-pr-review";
import { EXPLICIT_REVIEW_PULL_REQUEST_URL, normalizePullRequestUrl } from "../../shared/pull-request-review";
import { isReviewFixPromptText } from "../../shared/review-fix-prompts";
import { normalizeWorkspacePath } from "./review-workspace-guard";

export function isOperatorReviewInput(source?: TurnInputSource): boolean {
  return source === "desktop" || source === "federation" || source === "messaging";
}

/**
 * Review-fix turns and merge-conflict repair turns cannot schedule an agent
 * review. Older Federation viewers can still identify a review fix by the
 * canonical prompt.
 */
export function isReviewFixTurnInput(params: {
  reviewFix?: boolean;
  messageOrigin?: AppServerThreadMessageOrigin;
  input?: readonly AppServerTurnInputItem[];
}): boolean {
  if (params.reviewFix === true || params.messageOrigin?.reviewAutoFix !== undefined) return true;
  if (params.messageOrigin?.prAutomation?.eventKinds?.includes("merge-conflict")) return true;
  if (!params.input) return false;
  return params.input.some(
    (item) => item.type === "text" && typeof item.text === "string" && isReviewFixPromptText(item.text),
  );
}

/** A combined review can attribute a finding to any of its PRs. Never guess from the current checkout. */
export function reviewedPullRequestKeys(context?: AppServerReviewContext): string[] {
  const prs = [
    ...reviewContextPullRequests(context),
    ...reviewPullRequestSnapshots(context).map(({ pullRequest }) => pullRequest),
  ];
  return [...new Set(prs.map(buildPullRequestStatusKey))];
}

/** Read only the explicit URL at preflight. Caller-supplied snapshot fields carry no authority. */
export function requestedPullRequestKeys(target: AppServerReviewTarget): string[] | undefined {
  const members = target.type === "pullRequest" ? [target]
    : target.type === "pullRequests" ? target.pullRequests : [];
  if (!members.length) return undefined;
  const keys: string[] = [];
  for (const member of members) {
    const url = normalizePullRequestUrl(member.url);
    const match = EXPLICIT_REVIEW_PULL_REQUEST_URL.exec(url);
    if (!match || !Number.isSafeInteger(Number(match[4]))) return undefined;
    keys.push(buildPullRequestStatusKey({
      provider: match[1]!, org: match[2]!, repo: match[3]!, number: Number(match[4]), url,
    }));
  }
  return keys;
}

function pullRequestDiff(snapshot: AppServerReviewPullRequestSnapshot): string {
  const { pullRequest, headCommit, mergeBaseCommit } = snapshot;
  return JSON.stringify([
    pullRequest.provider.toLowerCase(), pullRequest.org.toLowerCase(), pullRequest.repo.toLowerCase(),
    pullRequest.number, mergeBaseCommit, headCommit,
  ]);
}

/** Only owner-resolved, immutable diffs can be compared across turns. */
function immutableReviewDiff({ target, cwd }: StartReviewRequest): string | undefined {
  const workspace = cwd ? normalizeWorkspacePath(cwd) : undefined;
  if (target.type === "commit" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(target.sha)) {
    return JSON.stringify([workspace, target.type, target.sha.toLowerCase()]);
  }
  if (target.type === "pullRequest" && target.snapshot) {
    return JSON.stringify([workspace, "pullRequests", [pullRequestDiff(target.snapshot)]]);
  }
  if (target.type === "pullRequests") {
    const diffs = target.pullRequests.flatMap(({ snapshot }) => snapshot ? [pullRequestDiff(snapshot)] : []);
    if (diffs.length === target.pullRequests.length) {
      return JSON.stringify([workspace, target.type, diffs.sort()]);
    }
  }
  return undefined;
}

const FULL_SHA_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const COMMIT_PREFIX_SHA_RE = /^[a-f0-9]{7,64}$/i;

function commitMatchesRecordedSha(recorded: string | undefined, target: string, allowPrefix: boolean): boolean {
  if (!recorded) return false;
  const normalizedRecorded = recorded.toLowerCase();
  const normalizedTarget = target.toLowerCase();
  if (normalizedRecorded === normalizedTarget) return true;
  return allowPrefix && normalizedTarget.length < normalizedRecorded.length && normalizedRecorded.startsWith(normalizedTarget);
}

function pullRequestMatches(
  candidate: { provider: string; org: string; repo: string; number: number },
  target: { provider: string; org: string; repo: string; number: number },
): boolean {
  return candidate.provider.toLowerCase() === target.provider.toLowerCase()
    && candidate.org.toLowerCase() === target.org.toLowerCase()
    && candidate.repo.toLowerCase() === target.repo.toLowerCase()
    && candidate.number === target.number;
}

function reviewCoversCommit(
  review: Pick<ThreadReview, "status" | "couldNotRun" | "context" | "fixedThroughCommit">,
  sha: string,
  allowPrefix: boolean,
  pullRequest?: { provider: string; org: string; repo: string; number: number },
): boolean {
  if (review.couldNotRun || review.status === "dismissed") return false;
  const snapshots = review.context?.pullRequestSnapshots;
  if (snapshots?.length) {
    const matchedSnapshot = snapshots.some((snapshot) =>
      (!pullRequest || pullRequestMatches(snapshot.pullRequest, pullRequest))
      && commitMatchesRecordedSha(snapshot.headCommit, sha, allowPrefix),
    );
    if (matchedSnapshot) return true;
  }
  if (pullRequest) {
    const named = review.context?.pullRequests?.length
      ? review.context.pullRequests
      : review.context?.pullRequest ? [review.context.pullRequest] : [];
    if (named.length > 0 && !named.some((candidate) => pullRequestMatches(candidate, pullRequest))) {
      return false;
    }
  }
  if (commitMatchesRecordedSha(review.context?.headCommit, sha, allowPrefix)) return true;
  if (review.status === "handled" && commitMatchesRecordedSha(review.fixedThroughCommit, sha, allowPrefix)) return true;
  return false;
}

/**
 * True when recorded thread reviews already cover the authoritative commit or
 * pull request snapshot head(s) being requested, either because that commit
 * was already reviewed (including inside `context.pullRequestSnapshots` for a
 * combined multi-PR review) or because it is the `fixedThroughCommit` of a
 * handled review.
 */
export function isTargetCoveredByRecordedReviews(
  request: Pick<StartReviewRequest, "target">,
  reviews: readonly Pick<ThreadReview, "status" | "couldNotRun" | "context" | "fixedThroughCommit">[],
): boolean {
  if (reviews.length === 0) return false;
  if (request.target.type === "commit") {
    const sha = request.target.sha.trim();
    if (!COMMIT_PREFIX_SHA_RE.test(sha)) return false;
    return reviews.some((review) => reviewCoversCommit(review, sha, true));
  }
  if (request.target.type === "pullRequest") {
    const snapshot = request.target.snapshot;
    if (!snapshot || !FULL_SHA_RE.test(snapshot.headCommit)) return false;
    return reviews.some((review) => reviewCoversCommit(review, snapshot.headCommit, false, snapshot.pullRequest));
  }
  if (request.target.type === "pullRequests") {
    if (request.target.pullRequests.length === 0) return false;
    return request.target.pullRequests.every((member) => {
      const snapshot = member.snapshot;
      return Boolean(
        snapshot
        && FULL_SHA_RE.test(snapshot.headCommit)
        && reviews.some((review) => reviewCoversCommit(review, snapshot.headCommit, false, snapshot.pullRequest)),
      );
    });
  }
  return false;
}

/** A persisted receipt identifies the diff without retaining prompt or path text. */
export function immutableReviewDiffHash(request: StartReviewRequest): string | undefined {
  const diff = immutableReviewDiff(request);
  return diff && createHash("sha256").update(diff).digest("hex");
}
