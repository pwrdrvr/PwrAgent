import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type {
  FactoryDeliveryLoopDispatchHold,
  FactoryDeliveryLoopExternalThread,
  FactoryDeliveryLoopIssueInput,
  FactoryRepoPullRequest,
  FactoryRepoThread,
} from "@pwragent/shared/factory-delivery-loop";

export type { FactoryRepoPullRequest, FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";

export function extractLinearIssueReferences(text: string | undefined): string[] {
  if (!text) return [];
  return [...text.matchAll(/https:\/\/linear\.app\/[^/\s]+\/issue\/([a-z][a-z0-9]*-\d+)(?![a-z0-9])/gi)]
    .map((match) => match[1]!.toUpperCase());
}

export function extractLocalGithubIssueReferences(text: string): string[] {
  return text.match(/(?<![a-z0-9])#\d+(?![a-z0-9])/gi) ?? [];
}

export function factoryOwnershipThreadKey(ref: string): string {
  const parsed = parseThreadUrl(ref);
  return JSON.stringify([parsed?.instanceId ?? "", parsed?.backend ?? "codex", parsed?.threadId ?? ref]);
}

function addIssueKeys(keys: Set<string>, text: string | undefined, includeLocalGithub = true): void {
  if (!text) return;
  for (const match of text.matchAll(/(?<![a-z0-9])[a-z][a-z0-9]*-\d+(?![a-z0-9])/gi)) {
    keys.add(match[0].toUpperCase());
  }
  if (includeLocalGithub) for (const key of extractLocalGithubIssueReferences(text)) keys.add(key);
}

function pullRequestIssueKeys(pr: FactoryRepoPullRequest): Set<string> {
  const keys = new Set<string>();
  addIssueKeys(keys, pr.title);
  addIssueKeys(keys, pr.headBranch);
  for (const reference of pr.issueReferences ?? []) {
    if (/^(?:[\w.-]+\/[\w.-]+)?#\d+$/.test(reference)) keys.add(reference.toUpperCase());
    else addIssueKeys(keys, reference);
  }
  return keys;
}

type ThreadMatches = [FactoryRepoThread, FactoryRepoThread?];
type ThreadMatchIndex = Map<string, ThreadMatches>;

// Keep a second match so an adopted thread can exclude itself in O(1).
function rememberThread(
  index: ThreadMatchIndex,
  key: string,
  thread: FactoryRepoThread,
): void {
  const matches = index.get(key);
  if (!matches) index.set(key, [thread]);
  else if (thread.threadRef !== matches[0].threadRef) {
    if (thread.status === "active" && matches[0].status !== "active") index.set(key, [thread, matches[0]]);
    else matches[1] ??= thread;
  }
}

function matchingThread(matches: ThreadMatches | undefined, owningThreadRef?: string): FactoryRepoThread | undefined {
  return matches?.[0].threadRef === owningThreadRef ? matches?.[1] : matches?.[0];
}

function outsideThreadHold(thread: FactoryRepoThread): FactoryDeliveryLoopDispatchHold {
  return {
    kind: "external_thread",
    threadRef: thread.threadRef,
    reason: `Active in thread ${thread.title} (managed outside Factory)`,
  };
}

export function canAdoptFactoryIssue(issue: FactoryDeliveryLoopIssueInput): boolean {
  return (issue.state === "todo" || issue.state === "in_progress")
    && !issue.owningThreadId && !issue.liveTask && !issue.executionLease && !issue.claimedBy;
}

/**
 * Walk each input and each match signal once. Use independent key and branch
 * maps so an ambiguous forge match still fences intake, even when it cannot
 * safely supply a single authoritative PR to the review pipeline.
 */
export function projectFactoryDeliveryOwnership(input: {
  issues: readonly FactoryDeliveryLoopIssueInput[];
  threads: readonly FactoryRepoThread[];
  openPullRequests: readonly FactoryRepoPullRequest[];
  trackUnownedInProgress: boolean;
}): {
  threads: FactoryDeliveryLoopExternalThread[];
  holds: ReadonlyMap<string, FactoryDeliveryLoopDispatchHold>;
} {
  const spawned = new Set<string>();
  const adoptedKeys = new Map<string, Set<string>>();
  for (const issue of input.issues) {
    const owningKey = issue.owningThreadId ? factoryOwnershipThreadKey(issue.owningThreadId) : undefined;
    if (owningKey) {
      if (!issue.adoptedThread) spawned.add(owningKey);
      else {
        const keys = adoptedKeys.get(owningKey) ?? new Set<string>();
        keys.add(issue.key.toUpperCase());
        adoptedKeys.set(owningKey, keys);
      }
    }
    for (const task of [issue.liveTask, issue.lastCompletedTask]) {
      if (!task) continue;
      const taskKey = factoryOwnershipThreadKey(task.taskId);
      if (!issue.adoptedThread || taskKey !== owningKey) spawned.add(taskKey);
    }
  }

  const byThreadKey = new Map<string, FactoryRepoThread>();
  const forgePrByRef = new Map<string, FactoryRepoPullRequest>();
  for (const pr of input.openPullRequests) {
    if (pr.repositoryKey) forgePrByRef.set(`${pr.repositoryKey}#${pr.number}`, pr);
  }
  const threadByIssueKey: ThreadMatchIndex = new Map();
  const threadByBranch: ThreadMatchIndex = new Map();
  const displayByRef = new Map<string, { thread: FactoryRepoThread; keys: Set<string>; adoptable: Set<string> }>();
  for (const thread of input.threads) {
    const threadKey = factoryOwnershipThreadKey(thread.threadRef);
    byThreadKey.set(threadKey, thread);
    if (spawned.has(threadKey)) continue;
    const keys = new Set<string>();
    // The owner scopes title references like #17 before projecting them into issueReferences.
    addIssueKeys(keys, thread.title, false);
    for (const ref of thread.issueReferences) addIssueKeys(keys, ref);
    for (const branch of thread.branches) addIssueKeys(keys, branch);
    for (const pr of thread.pullRequests) {
      for (const key of pullRequestIssueKeys(pr)) keys.add(key);
      const forgePr = pr.repositoryKey ? forgePrByRef.get(`${pr.repositoryKey}#${pr.number}`) : undefined;
      if (forgePr) for (const key of pullRequestIssueKeys(forgePr)) keys.add(key);
    }
    const adopted = adoptedKeys.get(threadKey);
    for (const key of adopted ?? []) keys.delete(key);
    for (const key of keys) rememberThread(threadByIssueKey, key, thread);
    for (const branch of thread.branches) rememberThread(threadByBranch, branch, thread);
    for (const pr of thread.pullRequests) {
      if (pr.headBranch) rememberThread(threadByBranch, pr.headBranch, thread);
    }
    displayByRef.set(thread.threadRef, { thread, keys, adoptable: new Set() });
  }

  const prByIssueKey = new Map<string, FactoryRepoPullRequest>();
  const prByBranch = new Map<string, FactoryRepoPullRequest>();
  for (const pr of input.openPullRequests) {
    for (const key of pullRequestIssueKeys(pr)) prByIssueKey.set(key, pr);
    if (pr.headBranch) prByBranch.set(pr.headBranch, pr);
  }

  const holds = new Map<string, FactoryDeliveryLoopDispatchHold>();
  for (const issue of input.issues) {
    const key = issue.key.toUpperCase();
    const branch = issue.branchName?.trim();
    if (issue.adoptedThread && issue.liveTask?.status !== "running") {
      const thread = issue.owningThreadId ? byThreadKey.get(factoryOwnershipThreadKey(issue.owningThreadId)) : undefined;
      const workspaceChanged = thread?.adoptionAllowed === false
        || Boolean(thread?.worktreePath && issue.owningWorktreePath && thread.worktreePath !== issue.owningWorktreePath);
      const reason = workspaceChanged
        ? "Waiting for the adopted thread to return to its Factory checkout."
        : !thread || thread.status === "offline"
        ? "Waiting for the adopted thread to be available."
        : thread.status === "active"
          ? `Waiting for the active turn in ${thread.title}.`
          : undefined;
      if (reason) holds.set(issue.id, {
        kind: "adopted_thread", reason,
        ...(thread?.status === "active" && !workspaceChanged ? { active: true } : {}),
      });
      else {
        const competingThread = matchingThread(threadByIssueKey.get(key), thread?.threadRef)
          ?? (branch ? matchingThread(threadByBranch.get(branch), thread?.threadRef) : undefined);
        if (competingThread) holds.set(issue.id, outsideThreadHold(competingThread));
        else if (thread?.offlineHoldReason) holds.set(issue.id, { kind: "adopted_thread", reason: thread.offlineHoldReason });
      }
    }
    const pr = (issue.pr?.state === "open" ? issue.pr : undefined)
      ?? (branch ? prByBranch.get(branch) : undefined) ?? prByIssueKey.get(key);
    if (!canAdoptFactoryIssue(issue)) {
      if (pr && issue.adoptedThread && issue.pr?.state !== "open" && !holds.has(issue.id)
        && (issue.state === "todo" || issue.state === "in_progress")) {
        holds.set(issue.id, {
          kind: "adopted_thread",
          reason: "Waiting for an unambiguous open pull request match for the adopted work item.",
        });
      }
      if (pr && issue.state === "todo" && !issue.adoptedThread && issue.liveTask?.status !== "running") {
        holds.set(issue.id, openPrHold(issue, pr));
      }
      continue;
    }
    const thread = threadByIssueKey.get(key)?.[0] ?? (branch ? threadByBranch.get(branch)?.[0] : undefined);
    if (thread) {
      const display = displayByRef.get(thread.threadRef)!;
      display.keys.add(key);
      if (thread.status !== "offline" && thread.adoptionAllowed !== false && !thread.offlineHoldReason) display.adoptable.add(key);
      holds.set(issue.id, outsideThreadHold(thread));
      continue;
    }

    if (pr) {
      holds.set(issue.id, openPrHold(issue, pr));
    } else if (input.trackUnownedInProgress && issue.state === "in_progress") {
      holds.set(issue.id, {
        kind: "tracker_in_progress",
        reason: "Already In Progress in the tracker (managed outside Factory)",
      });
    }
  }

  const threads: FactoryDeliveryLoopExternalThread[] = [];
  for (const { thread, keys, adoptable } of displayByRef.values()) {
    if (keys.size === 0 && adoptedKeys.has(factoryOwnershipThreadKey(thread.threadRef))) continue;
    threads.push({
      threadRef: thread.threadRef,
      title: thread.title,
      hostLabel: thread.hostLabel,
      status: thread.status,
      issueKeys: [...keys],
      adoptableIssueKeys: [...adoptable],
    });
  }
  return { threads, holds };
}

function openPrHold(issue: FactoryDeliveryLoopIssueInput, pr: FactoryRepoPullRequest): FactoryDeliveryLoopDispatchHold {
  return {
    kind: "open_pr",
    prNumber: pr.number,
    ...(pr.url ? { prUrl: pr.url } : {}),
    reason: `Open PR #${pr.number} already owns ${issue.key} (managed outside Factory)`,
  };
}
