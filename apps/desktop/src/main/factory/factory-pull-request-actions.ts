import { isFactoryProjectKey } from "@pwragent/shared/factory-federation";
import {
  classifyFactoryRollback,
  summarizeFactoryBlastRadius,
  type FactoryActionFailure,
  type FactoryMergeRequest,
  type FactoryMergeResult,
  type FactoryPullRequestAction,
  type FactoryReadyResult,
} from "@pwragent/shared/factory-proof";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher";
import type { GitHubRepoRef } from "../pr-status/git-remote";
import { fetchGithubPrLiveSnapshot, type GithubRequestFn } from "./factory-autopilot-live-pr";

export function mergeFactoryGithubHead(
  prUrl: string, expectedHeadSha: string, method: NonNullable<FactoryMergeRequest["method"]>,
  assertCanMerge?: (url: string) => void,
  beforeConditionalMerge?: (url: string) => Promise<void>,
) {
  return new GithubPrFetcher().mergePullRequest({
    pullRequest: prUrl, method, expectedHeadSha, checkStackOrder: true,
    assertCanMerge,
    beforeConditionalMerge,
  });
}

interface ActionPorts {
  enabled: () => boolean;
  origin: (projectKey: string) => Promise<GitHubRepoRef | undefined>;
  alwaysHumanPatterns?: (projectKey: string) => Promise<readonly string[] | undefined>;
  requestGithub: GithubRequestFn;
  merge: typeof mergeFactoryGithubHead;
  ready: (url: string) => Promise<void>;
  invalidate: (origin: GitHubRepoRef, number: number) => void;
}

function failure(code: Exclude<FactoryActionFailure["code"], "head_changed">, message: string): FactoryActionFailure {
  return { ok: false, code, message };
}

function changedHead(currentHeadOid: string): FactoryActionFailure {
  return { ok: false, code: "head_changed", currentHeadOid, message: "Pull request head changed." };
}

export function performFactoryPullRequestAction(action: "merge", request: FactoryMergeRequest, ports: ActionPorts): Promise<FactoryMergeResult>;
export function performFactoryPullRequestAction(action: "ready", request: FactoryPullRequestAction, ports: ActionPorts): Promise<FactoryReadyResult>;
export async function performFactoryPullRequestAction(
  action: "merge" | "ready", request: FactoryMergeRequest, ports: ActionPorts,
): Promise<FactoryMergeResult | FactoryReadyResult> {
  try {
    if (!ports.enabled()) return failure("unavailable", "GitHub mutations are disabled in Settings.");
    if (!request || typeof request.projectKey !== "string" || !isFactoryProjectKey(request.projectKey)
      || !Number.isSafeInteger(request.prNumber) || request.prNumber <= 0 || typeof request.prUrl !== "string"
      || typeof request.expectedHeadOid !== "string" || !/^[a-f0-9]{40}$/i.test(request.expectedHeadOid)
      || (request.method !== undefined && !["merge", "squash", "rebase"].includes(request.method))
      || (request.acknowledgeCantUndo !== undefined && typeof request.acknowledgeCantUndo !== "boolean")) {
      return failure("invalid_request", "Invalid Factory pull request action.");
    }
    const { prNumber, expectedHeadOid } = request;
    const origin = await ports.origin(request.projectKey);
    const repository = origin && `${origin.owner}/${origin.repo}`;
    const url = `https://github.com/${repository}/pull/${prNumber}`;
    if (!origin || origin.host !== "github.com" || !repository || request.prUrl.toLowerCase() !== url.toLowerCase()) {
      return failure("invalid_request", "Pull request does not match the registered project origin.");
    }
    const read = () => fetchGithubPrLiveSnapshot({ repository, prNumber, requestGithub: ports.requestGithub });
    const live = await read();
    if (!live?.headOid) return failure("unavailable", "GitHub could not confirm the pull request head.");
    const headOid = live.headOid;
    if (headOid.toLowerCase() !== expectedHeadOid.toLowerCase()) return changedHead(headOid);
    if (live.lifecycle !== "open") return failure("closed", `Pull request is ${live.lifecycle}.`);
    if (action === "ready") {
      if (!live.draft) return failure("not_draft", "Pull request is already ready for review.");
      await ports.ready(url);
      ports.invalidate(origin, prNumber);
      return { ok: true, prNumber, headOid };
    }
    if (live.draft) return failure("draft", "Pull request is a draft.");
    if (live.mergeableState === "conflicting" || live.mergeableState === "dirty") return failure("conflicts", "Pull request has conflicts.");
    if (request.acknowledgeCantUndo !== true) {
      const alwaysHumanPatterns = await ports.alwaysHumanPatterns?.(request.projectKey);
      const blast = summarizeFactoryBlastRadius({
        changedFiles: live.changedFiles,
        alwaysHumanPatterns,
      });
      const rollback = classifyFactoryRollback({
        changedFiles: live.changedFiles,
        body: live.body,
      });
      if (blast.alwaysHumanMatches.length > 0 || rollback.kind !== "clean_revert" || live.changedFilesTruncated) {
        const reason = blast.alwaysHumanMatches.length > 0
          ? `touches always-human path ${blast.alwaysHumanMatches[0]}`
          : rollback.kind !== "clean_revert"
            ? rollback.label.toLowerCase()
            : "has an incomplete changed-file list";
        return failure(
          "requires_ack",
          `Pull request ${reason} and requires explicit single-PR acknowledgement before merging.`,
        );
      }
    }
    let result;
    try {
      result = await ports.merge(url, headOid, request.method ?? "squash", (target) => {
        if (target.toLowerCase() !== url.toLowerCase()) throw new Error("Pull request repository changed before merge.");
      });
    } catch (error) {
      const latest = await read().catch(() => undefined);
      if (latest?.headOid && latest.headOid.toLowerCase() !== headOid.toLowerCase()) {
        return changedHead(latest.headOid);
      }
      throw error;
    }
    ports.invalidate(origin, prNumber);
    if (result.queued) return failure("queued", result.summary);
    const merged = await read().catch(() => undefined);
    if (merged?.lifecycle !== "merged" || !merged.mergeCommitSha || merged.headOid !== headOid) {
      return failure("merge_unconfirmed", "Refresh the pull request to confirm the merge commit.");
    }
    return { ok: true, prNumber, headOid, mergeCommitSha: merged.mergeCommitSha };
  } catch (error) {
    return failure("unavailable", error instanceof Error ? error.message : String(error));
  }
}
