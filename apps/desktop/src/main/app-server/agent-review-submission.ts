import { createHash } from "node:crypto";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import type { StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerReviewPullRequestSnapshot,
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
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

function reviewCoversCommit(
  review: Pick<ThreadReview, "status" | "couldNotRun" | "context" | "fixedThroughCommit">,
  sha: string,
  allowPrefix: boolean,
  pullRequest?: { provider: string; org: string; repo: string; number: number },
): boolean {
  if (review.couldNotRun || review.status === "dismissed") return false;
  if (pullRequest) {
    const named = review.context?.pullRequests?.length
      ? review.context.pullRequests
      : review.context?.pullRequest ? [review.context.pullRequest] : [];
    if (named.length > 0 && !named.some((candidate) =>
      candidate.provider.toLowerCase() === pullRequest.provider.toLowerCase()
      && candidate.org.toLowerCase() === pullRequest.org.toLowerCase()
      && candidate.repo.toLowerCase() === pullRequest.repo.toLowerCase()
      && candidate.number === pullRequest.number,
    )) {
      return false;
    }
  }
  if (commitMatchesRecordedSha(review.context?.headCommit, sha, allowPrefix)) return true;
  if (review.status === "handled" && commitMatchesRecordedSha(review.fixedThroughCommit, sha, allowPrefix)) return true;
  return false;
}

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function findAttachedPullRequestByUrl(
  url: string,
  attachedPrs: readonly PrSummary[] | undefined,
): { headCommit: string; pullRequest: { provider: string; org: string; repo: string; number: number } } | undefined {
  if (!attachedPrs?.length) return undefined;
  const normalized = normalizePrUrl(url);
  const match = attachedPrs.find((pr) => pr.url && normalizePrUrl(pr.url) === normalized);
  if (!match?.headSha || !FULL_SHA_RE.test(match.headSha)) return undefined;
  return {
    headCommit: match.headSha,
    pullRequest: {
      provider: match.provider,
      org: match.org,
      repo: match.repo,
      number: match.number,
    },
  };
}

/**
 * True when recorded thread reviews already cover the exact commit or pull
 * request head(s) being requested, either because that commit was already
 * reviewed or because it is the `fixedThroughCommit` of a handled review.
 */
export function isTargetCoveredByRecordedReviews(
  request: Pick<StartReviewRequest, "target">,
  reviews: readonly Pick<ThreadReview, "status" | "couldNotRun" | "context" | "fixedThroughCommit">[],
  attachedPrs?: readonly PrSummary[],
): boolean {
  if (reviews.length === 0) return false;
  if (request.target.type === "commit") {
    const sha = request.target.sha.trim();
    if (!COMMIT_PREFIX_SHA_RE.test(sha)) return false;
    return reviews.some((review) => reviewCoversCommit(review, sha, true));
  }
  if (request.target.type === "pullRequest") {
    const resolved = request.target.snapshot && FULL_SHA_RE.test(request.target.snapshot.headCommit)
      ? { headCommit: request.target.snapshot.headCommit, pullRequest: request.target.snapshot.pullRequest }
      : findAttachedPullRequestByUrl(request.target.url, attachedPrs);
    if (!resolved) return false;
    return reviews.some((review) => reviewCoversCommit(review, resolved.headCommit, false, resolved.pullRequest));
  }
  if (request.target.type === "pullRequests") {
    if (request.target.pullRequests.length === 0) return false;
    return request.target.pullRequests.every((member) => {
      const resolved = member.snapshot && FULL_SHA_RE.test(member.snapshot.headCommit)
        ? { headCommit: member.snapshot.headCommit, pullRequest: member.snapshot.pullRequest }
        : findAttachedPullRequestByUrl(member.url, attachedPrs);
      return Boolean(
        resolved
        && reviews.some((review) => reviewCoversCommit(review, resolved.headCommit, false, resolved.pullRequest)),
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
