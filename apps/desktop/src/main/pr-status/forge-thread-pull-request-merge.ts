import type { ThreadPullRequestMergeTarget } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import { parsePullRequestReferenceUrl } from "./forge-reference";
import { ForgeReadError } from "./forge-tool-contract";
import { GithubPrFetcher } from "./github-pr-fetcher";
import { GitLabPrFetcher } from "./gitlab-pr-fetcher";
import type { ThreadPullRequestMergeResult } from "./thread-pull-request-merge";
import { readLiveStackCatalogs } from "../stacks/stack-reader";

type SharedGitLabPrFetcherReader = () => GitLabPrFetcher | undefined;
type ReadMergeDirectories = (thread: ThreadPullRequestMergeTarget) => Promise<readonly string[] | undefined>;

let readSharedGitLabPrFetcher: SharedGitLabPrFetcherReader | undefined;
let readMergeDirectories: ReadMergeDirectories | undefined;

/**
 * Share the owner's live `GitLabPrFetcher` with PR-card and to-do merges so
 * they reuse its cached project settings (`merge_trains_enabled`,
 * `squash_option`), `glab` discovery, cooldowns, and request slots.
 */
export function setSharedGitLabPrFetcher(reader: SharedGitLabPrFetcherReader | undefined,
  directories?: ReadMergeDirectories): void {
  readSharedGitLabPrFetcher = reader;
  readMergeDirectories = directories;
}

/** GitLab MR summaries carry the target branch but not its current tip.
 * diff_refs.base_sha is the merge base, which can survive a moving target. */
export async function readGitLabMergeTip(provider: string, project: string, branch: string, signal?: AbortSignal) {
  const fetcher = readSharedGitLabPrFetcher?.();
  if (!fetcher) throw new ForgeReadError("unavailable", "GitLab project settings unavailable.");
  const target = await fetcher.readApi<{ name?: string; commit?: { id?: string } }>(provider,
    `projects/${encodeURIComponent(project)}/repository/branches/${encodeURIComponent(branch)}`, signal);
  const tip = target?.commit?.id;
  if (target?.name !== branch || !tip || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(tip)) {
    throw new ForgeReadError("unavailable", "Could not verify the GitLab target branch.");
  }
  return tip;
}

export async function mergeForgePullRequest(params: {
  cwd?: string;
  pullRequest: string;
  method: ThreadTodoMergeMethod;
  thread?: ThreadPullRequestMergeTarget;
  assertCanMerge?: (url: string) => void;
  beforeConditionalMerge?: (url: string, queue?: boolean) => Promise<void>;
  checkStackOrder?: boolean;
  expectedHeadSha?: string;
  commitTitle?: string;
  commitMessage?: string;
  deadlineAt?: number;
  bypassChecks?: boolean;
  mergeOpenLayersBelow?: readonly number[];
}): Promise<ThreadPullRequestMergeResult> {
  const reference = parsePullRequestReferenceUrl(params.pullRequest);
  if (reference?.kind === "gitlab") {
    if (params.bypassChecks) {
      throw new ForgeReadError("invalid_arguments", "Bypassing branch protection checks is supported for GitHub pull requests only.");
    }
    const gitlab = readSharedGitLabPrFetcher?.() ?? new GitLabPrFetcher();
    const directories = params.checkStackOrder && params.thread
      ? await readMergeDirectories?.(params.thread) : params.cwd ? [params.cwd] : [];
    if (!directories) throw new ForgeReadError("unavailable", "Could not verify linked checkouts for the merge.");
    const stackEvidence = params.checkStackOrder
      ? await readLiveStackCatalogs(directories, undefined, "merge-preflight") : [];
    if (stackEvidence.some(({ status }) => status === "unavailable")) {
      throw new ForgeReadError("unavailable", "Could not verify local stack evidence. Retry the merge when the checkout is available.");
    }
    const stackCatalogs = stackEvidence.flatMap((entry) => entry.status === "ok" ? [entry.catalog] : []);
    return await gitlab.mergeMergeRequest({
      pullRequest: params.pullRequest,
      method: params.method,
      ...(params.thread ? { thread: params.thread } : {}),
      ...(params.assertCanMerge ? { assertCanMerge: params.assertCanMerge } : {}),
      ...(params.beforeConditionalMerge ? { beforeConditionalMerge: params.beforeConditionalMerge } : {}),
      ...(params.checkStackOrder !== undefined ? { checkStackOrder: params.checkStackOrder } : {}),
      ...(stackCatalogs.length ? { stackCatalogs } : {}),
      ...(params.expectedHeadSha ? { expectedHeadSha: params.expectedHeadSha } : {}),
      ...(params.commitTitle ? { commitTitle: params.commitTitle } : {}),
      ...(params.commitMessage !== undefined ? { commitMessage: params.commitMessage } : {}),
      ...(params.deadlineAt !== undefined ? { deadlineAt: params.deadlineAt } : {}),
    });
  }
  return await new GithubPrFetcher().mergePullRequest(params);
}
