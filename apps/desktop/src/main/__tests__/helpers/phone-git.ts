import { vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { GitLabPrFetcher } from "../../pr-status/gitlab-pr-fetcher";
import { GithubPrFetcher } from "../../pr-status/github-pr-fetcher";
import { mergeThreadPullRequest, type ThreadMergeOptions } from "../../pr-status/thread-pull-request-merge";
import { mergeThreadPullRequestForPeer } from "../../pr-status/thread-pull-request-merge-federation";

export const gitThread = { backend: "codex", threadId: "same" } as const;
export const mergeTarget = { gitThread, url: "https://github.com/fixture/git/pull/7" };

/** The first-party owner and provider adapters with only GitHub's output
 * controlled. No CLI processes, network requests or user repositories. */
export function ownerGit(backend: object, thread: { backend: "codex"; threadId: string } = gitThread) {
  const pr: PrSummary = {
    provider: "github.com", org: "fixture", repo: "git", number: 7, url: mergeTarget.url, title: "Work",
    headSha: "a".repeat(40), baseSha: "b".repeat(40), headRefName: "work", baseRefName: "main",
    state: "passing", checkState: "passing", reviewState: "ready_for_review", mergeState: "mergeable",
    lifecycleState: "open", viewerCanMerge: true, allowedMergeMethods: ["merge", "squash", "rebase"],
  };
  const state = {
    pr, attached: true, held: false, queue: false, loseAnswer: false, alreadyMerged: false,
    others: [] as PrSummary[], gitlab: undefined as GitLabPrFetcher | undefined,
    pause: async (_at: "refresh" | "gate" | "write") => {},
  };
  const writes: string[][] = [];
  const fetcher = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/fake-gh" }) as never,
    runGhCommand: async (_command, args) => {
      if (args[0] === "api" && args.some(arg => arg.includes("isMergeQueueEnabled"))) {
        await state.pause("gate");
        return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
          id: "fixture", state: "OPEN", headRefOid: state.pr.headSha, baseRefName: state.pr.baseRefName,
          isMergeQueueEnabled: state.queue,
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
        } } } }) };
      }
      if (args[0] !== "pr" || args[1] !== "merge") throw new Error("Unexpected forge call " + args.slice(0, 2).join(" "));
      writes.push([...args]);
      await state.pause("write");
      if (state.loseAnswer) throw new Error("Lost forge reply");
      return { stdout: state.alreadyMerged ? `#${state.pr.number} was already merged` : "" };
    },
  });
  const refresh = vi.fn(async () => {
    await state.pause("refresh");
    return { ...thread, provider: state.pr.provider, ghAvailable: true, prs: [...state.others, { ...state.pr }] };
  });
  const merge = vi.fn((input: unknown, options?: ThreadMergeOptions) =>
    mergeThreadPullRequestForPeer(input, owned => mergeThreadPullRequest({
      readThreadPullRequestUrls: () => state.attached ? [state.pr.url] : [],
      defaultMethod: () => "squash", readPreference: async () => ({}),
      assertNotHeld() { if (state.held) throw new Error("Wait for #9"); },
      resolveCwd: async () => undefined,
      merge: params => state.gitlab ? state.gitlab.mergeMergeRequest(params) : fetcher.mergePullRequest(params),
      refresh: async () => undefined,
    }, owned, options)));
  Object.assign(backend, {
    readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
    refreshThreadPullRequests: refresh, mergeThreadPullRequestV1: merge,
  });
  return { state, refresh, merge, writes };
}
