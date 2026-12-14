import type { ThreadPullRequestMergeTarget } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { parsePullRequestReferenceUrl } from "./forge-reference";
import { GithubPrFetcher } from "./github-pr-fetcher";
import { GitLabPrFetcher } from "./gitlab-pr-fetcher";
import type { ThreadPullRequestMergeResult } from "./thread-pull-request-merge";

type SharedGitLabPrFetcherReader = () => GitLabPrFetcher | undefined;

let readSharedGitLabPrFetcher: SharedGitLabPrFetcherReader | undefined;

/**
 * Share the owner's live `GitLabPrFetcher` with PR-card and to-do merges so
 * they reuse its cached project settings (`merge_trains_enabled`,
 * `squash_option`), `glab` discovery, cooldowns, and request slots.
 */
export function setSharedGitLabPrFetcher(reader: SharedGitLabPrFetcherReader | undefined): void {
  readSharedGitLabPrFetcher = reader;
}

export async function mergeForgePullRequest(params: {
  cwd?: string;
  pullRequest: string;
  method: ThreadTodoMergeMethod;
  thread?: ThreadPullRequestMergeTarget;
  assertCanMerge?: (url: string) => void;
  checkStackOrder?: boolean;
  expectedHeadSha?: string;
  commitTitle?: string;
  commitMessage?: string;
  deadlineAt?: number;
  mergeOpenLayersBelow?: readonly number[];
}): Promise<ThreadPullRequestMergeResult> {
  const reference = parsePullRequestReferenceUrl(params.pullRequest);
  if (reference?.kind === "gitlab") {
    const gitlab = readSharedGitLabPrFetcher?.() ?? new GitLabPrFetcher();
    return await gitlab.mergeMergeRequest({
      pullRequest: params.pullRequest,
      method: params.method,
      ...(params.thread ? { thread: params.thread } : {}),
      ...(params.assertCanMerge ? { assertCanMerge: params.assertCanMerge } : {}),
      ...(params.checkStackOrder !== undefined ? { checkStackOrder: params.checkStackOrder } : {}),
      ...(params.expectedHeadSha ? { expectedHeadSha: params.expectedHeadSha } : {}),
      ...(params.commitTitle ? { commitTitle: params.commitTitle } : {}),
      ...(params.commitMessage !== undefined ? { commitMessage: params.commitMessage } : {}),
      ...(params.deadlineAt !== undefined ? { deadlineAt: params.deadlineAt } : {}),
    });
  }
  return await new GithubPrFetcher().mergePullRequest(params);
}
