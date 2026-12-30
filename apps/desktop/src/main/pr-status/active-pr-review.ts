import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import { reviewContextPullRequests } from "@pwragent/shared/contracts/thread-reviews";
import type {
  AppServerReviewContext,
  AppServerReviewPullRequestSnapshot,
} from "@pwragent/shared/contracts/normalized-app-server";

/** Only snapshots bind a review to both a forge PR and its frozen diff head. */
export function reviewPullRequestSnapshots(context: AppServerReviewContext | undefined): readonly AppServerReviewPullRequestSnapshot[] {
  return context?.pullRequestSnapshots ?? (context?.pullRequestSnapshot ? [context.pullRequestSnapshot] : []);
}

/** A combined review can attribute a finding to any of its PRs. Never guess from the current checkout. */
export function reviewedPullRequestKeys(context?: AppServerReviewContext): string[] {
  const prs = [
    ...reviewContextPullRequests(context),
    ...reviewPullRequestSnapshots(context).map(({ pullRequest }) => pullRequest),
  ];
  return [...new Set(prs.map(buildPullRequestStatusKey))];
}

export function hasActivePrReview(
  reviews: Iterable<{ context?: AppServerReviewContext }>,
  prKey: string,
  headSha: string | undefined,
): boolean {
  if (!headSha) return false;
  for (const { context } of reviews) {
    if (reviewPullRequestSnapshots(context).some((snapshot) =>
      snapshot.headCommit === headSha && buildPullRequestStatusKey(snapshot.pullRequest) === prKey
    )) return true;
  }
  return false;
}
