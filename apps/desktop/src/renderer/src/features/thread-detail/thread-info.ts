import {
  type AppServerBackendKind,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { type ReadThreadFamilyPricingResponse } from "@pwragent/shared/thread-family-pricing";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkRow } from "../../lib/thread-link-rows";
import type { OpenItemSummary } from "../thread-todos/open-item-summary";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import type { ThreadDependencyIndicator } from "../thread-dependencies/useThreadDependencyIndicators";
import { isThreadWoken } from "@pwragent/shared/contracts/thread-snooze";
import { resolveLandedPullRequest } from "@pwragent/shared/landed-pull-request";
import {
  type MessagingThreadBindingSummary,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  formatBindingCardFact,
  formatBindingDetails,
  type BindingCardFact,
} from "../../lib/messaging-binding-display";
import { getThreadNamedBranch, getThreadPrimaryDirectory } from "../../lib/subthread-launchpads";
import { formatTranscriptTime } from "../../lib/transcript-time";
import { resolveThreadLeadPr } from "../stacks/stack-pr-data";
export { readThreadInfoRow } from "../../lib/thread-link-rows";

/** What a thread's hover card shows, from a loaded row or an owner's row. */
export type ThreadInfoFacts = {
  title?: string;
  createdAt?: number;
  updatedAt?: number;
  archived: boolean;
  running: boolean;
  subAgentWorking: boolean;
  /** The thread's folders by name, its primary (the project) first. */
  folders?: readonly { label: string; kind: "local" | "worktree" }[];
  /** The owner capped the folders: the thread has more than `folders` lists. */
  foldersTruncated?: true;
  gitBranch?: string;
  executionMode?: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  /** The owner's last known rows, while the owner cannot be reached. */
  ownerOffline: boolean;
};

export type ThreadInfoCost =
  | { state: "loading" }
  | { state: "unavailable" }
  | {
      state: "ready";
      ownMicros: number;
      totalMicros: number;
      subThreadCount: number;
      /** An unpriced or unreachable member makes the total a floor. */
      partial: boolean;
    };

export type ThreadInfoTarget = {
  backend: AppServerBackendKind;
  threadId: string;
  instanceId?: string;
};

const OFFLINE_PEER_STATES = new Set(["disabled", "rejected", "revoked", "disconnected"]);

export function threadInfoFacts(row: ThreadLinkRow): ThreadInfoFacts {
  const peerStatus = row.federation?.peerStatus;
  // A peer's row can predate linked directories; the card still opens.
  const folders = Array.isArray(row.linkedDirectories) ? threadFolders(row) : [];
  // An owner caps a row's folders. When the project's folder fell past the
  // cap, the first listed folder is not the project, so name none.
  const truncated = folderListTruncated(row);
  const projectCut = truncated
    && Boolean(row.projectKey)
    && !folders.some((directory) => (directory.worktreePath ?? directory.path) === row.projectKey);
  return {
    ...(row.title.trim() ? { title: row.title } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    archived: row.archiveIdentity ? row.archiveIdentity === "archived" : Boolean(row.archivedAt),
    running: row.threadStatus === "active"
      || row.hasActiveSubAgent === true
      || row.hasBackgroundTasks === true,
    subAgentWorking: row.hasActiveSubAgent === true,
    ...(folders.length && !projectCut ? {
      folders: folders.map(({ label, kind }) => ({ label, kind })),
      ...(truncated ? { foldersTruncated: true as const } : {}),
    } : {}),
    ...(row.gitBranch ? { gitBranch: row.gitBranch } : {}),
    ...(row.executionMode ? { executionMode: row.executionMode } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort } : {}),
    ownerOffline: peerStatus !== undefined && OFFLINE_PEER_STATES.has(peerStatus),
  };
}

/**
 * An owner sends at most 16 folders per row and marks the rest as cut, so a
 * card counts what it lists as a floor, never as the thread's total.
 */
export function folderListTruncated(thread: object): boolean {
  return "linkedDirectoriesTruncated" in thread && thread.linkedDirectoriesTruncated === true;
}

/** "1 folder", "3 folders", or "16+ folders" when the owner cut the list. */
export function folderCountLabel(count: number, truncated: boolean | undefined): string {
  if (truncated) return `${count.toLocaleString()}+ folders`;
  return count === 1 ? "1 folder" : `${count.toLocaleString()} folders`;
}

/**
 * What follows the project's name on a chip's card: " + pwragent.ai",
 * then ", 2 more", or ", 14+ more" when the owner cut the list.
 */
export function folderAside(
  folders: readonly { label: string }[],
  truncated: boolean | undefined,
): string | undefined {
  const [, next, ...rest] = folders;
  if (!next) return undefined;
  const more = rest.length || truncated
    ? `, ${rest.length.toLocaleString()}${truncated ? "+" : ""} more`
    : "";
  return ` + ${next.label}${more}`;
}

/** A row card's folder tooltip: each path, then a note when the owner cut the list. */
export function folderTooltipText(paths: readonly string[], truncated: boolean | undefined): string {
  return [...paths, ...(truncated ? ["More folders not listed"] : [])].join("\n");
}

/** The primary folder first, so the chip card and the row card lead with the same project. */
function threadFolders(thread: Pick<NavigationThreadSummary, "linkedDirectories" | "projectKey">) {
  const primary = getThreadPrimaryDirectory(thread);
  return primary
    ? [primary, ...thread.linkedDirectories.filter((directory) => directory !== primary)]
    : [];
}

export function threadInfoCost(family: ReadThreadFamilyPricingResponse): ThreadInfoCost {
  const self = family.members.find((member) => member.self);
  if (!self || self.unavailable) return { state: "unavailable" };
  const totalMicros = family.members.reduce((sum, member) => sum + member.totalCostMicros, 0);
  return {
    state: "ready",
    ownMicros: self.totalCostMicros,
    totalMicros,
    subThreadCount: family.members.length - 1,
    partial: family.members.some(
      (member) =>
        member.unavailable
        || member.unpricedUsageLineCount > 0
        || (member.omittedSubAgentCount ?? 0) > 0,
    ),
  };
}

/**
 * Where a read about this thread goes. A link without an owner names a
 * thread of the instance this window serves, which in a remote window is
 * that window's peer.
 */
export function threadInfoOwner(
  target: ThreadInfoTarget,
  windowTarget: FederationRemoteTarget | undefined,
): FederationRemoteTarget | undefined {
  return target.instanceId ? { scope: "remote", instanceId: target.instanceId } : windowTarget;
}

const COST_TTL_MS = 30_000;
const costCache = new Map<string, { at: number; cost: Promise<ThreadInfoCost> }>();

/** One stored-totals read per thread at most every 30 seconds. */
export function readThreadInfoCost(
  api: Pick<DesktopApi, "readThreadFamilyPricing">,
  target: ThreadInfoTarget,
  owner: FederationRemoteTarget | undefined,
  now = Date.now(),
): Promise<ThreadInfoCost> {
  const read = api.readThreadFamilyPricing;
  if (!read) return Promise.resolve({ state: "unavailable" });
  const key = `${owner?.instanceId ?? "local"}:${target.backend}:${target.threadId}`;
  const cached = costCache.get(key);
  if (cached && now - cached.at < COST_TTL_MS) return cached.cost;
  for (const [entryKey, entry] of costCache) {
    if (now - entry.at >= COST_TTL_MS) costCache.delete(entryKey);
  }
  const cost: Promise<ThreadInfoCost> = read({
    backend: target.backend, threadId: target.threadId, ...(owner ? { federationTarget: owner } : {}),
  }).then(threadInfoCost, (): ThreadInfoCost => {
    // A newer read may have replaced this one; keep that entry.
    if (costCache.get(key)?.cost === cost) costCache.delete(key);
    return { state: "unavailable" };
  });
  costCache.set(key, { at: now, cost });
  return cost;
}

export function clearThreadInfoCostCache(): void {
  costCache.clear();
}

/**
 * What a sidebar row's card shows beyond a chip's card: the row's own
 * folders, machine, branch, Git state, lead PR and model, as icon rows.
 * An open thread can also supply its session reading while waiting for a row.
 */
export type ThreadInfoRowFacts = {
  backendLabel: string;
  folders: readonly { label: string; path: string; kind: "local" | "worktree" }[];
  /** The owner capped the folders: the thread has more than `folders` lists. */
  foldersTruncated?: true;
  machine: { label: string; local: boolean };
  branch?: { name: string; kind: "local" | "worktree" };
  /**
   * HEAD against its base branch: commits each way, and the lines its commits
   * change since the merge-base (the diff a PR would show, before one exists).
   */
  base?: {
    name?: string;
    ahead: number;
    behind: number;
    /** Git measured both counts and both are 0: the card says "Even with" the base. */
    even?: true;
    diff?: { additions: number; deletions: number };
    /** A fork's parent branch, when it has commits this one lacks. */
    upstream?: { name: string; behind: number };
    /** Commits on no remote; on a detached HEAD they are reachable from nothing named. */
    unpushed?: { count: number; detached: boolean };
  };
  /** Uncommitted changes in the checkout; `files` counts untracked ones too. */
  dirty?: { additions: number; deletions: number; files: number; untracked: number };
  /** What the row's to-dos chip counts: waits on the operator, then open cards. */
  todos?: OpenItemSummary;
  pr?: { pr: PrSummary; more: number };
  /** Each messaging conversation the thread is bound to, as its row chips list them. */
  messaging?: readonly ThreadInfoMessagingFact[];
  model?: string;
  context?: ThreadInfoContext;
  settled?: boolean;
  snoozed?: boolean;
  /**
   * Continue After on this thread, as its row chip shows it: the lead
   * prerequisite and the chip's progress; `details` is the chip's old tooltip.
   */
  continueAfter?: {
    after: boolean;
    lead: string;
    more: number;
    status: string;
    alert: boolean;
    details: string;
  };
  /** The thread's next message waits to send, or is held for the operator. */
  queue?: ThreadQueuedMessageState;
  /** The agent set a timer to resume its own work. */
  checkIn?: string;
  /** This window's composer holds text not yet sent. */
  draft?: boolean;
  /**
   * Woke from Snooze, unseen since. A snoozed thread needs no row: the card's
   * settle row already says when it wakes.
   */
  woke?: boolean;
  /** The lock's note, when it has one. */
  lock?: { note?: string };
  /** Where a moved thread's work continues. */
  movedTo?: string;
  /** An agent command outlived its turn. */
  commandRunning?: boolean;
};

/** A row of a sidebar row's card, named so the chip it answers for can point at it. */
export type ThreadInfoFact =
  | "folder"
  | "machine"
  | "branch"
  | "base"
  | "dirty"
  | "todos"
  | "pr"
  | `messaging:${string}`
  | "model"
  | "context"
  | "lock"
  | "moved"
  | "continueAfter"
  | "queue"
  | "checkIn"
  | "draft"
  | "woke";

export type ThreadInfoMessagingFact = BindingCardFact & {
  bindingId: string;
  platform: MessagingThreadBindingSummary["platform"];
  /** Platform, type and each named level, one per line: the row's tooltip. */
  details: string;
};

export type ThreadInfoContext = NonNullable<NavigationThreadSummary["contextWindow"]> & {
  /** Compaction threshold as a percent of the effective window, when an auto-compaction rule applies. */
  compactAtPercent?: number;
};

/** The chip's text, and the full phrase for its name, its tooltip and the row's card. */
export type ThreadCheckIn = { label: string; detail: string };

/** The last time a `Date` holds. A peer's timestamp can be any safe integer. */
const MAX_DATE_MS = 8.64e15;

/**
 * When the agent's own timer resumes the thread. A peer that is not connected
 * cannot vouch for its timer, so its rows show none.
 */
export function threadCheckIn(
  thread: Pick<NavigationThreadSummary, "federation" | "scheduledReturn">,
  now: number,
): ThreadCheckIn | undefined {
  const scheduled = thread.scheduledReturn;
  const peerStatus = thread.federation?.peerStatus;
  if (!scheduled || (peerStatus && peerStatus !== "connected")) return undefined;
  if (scheduled.at !== undefined && scheduled.at <= MAX_DATE_MS) {
    const time = formatTranscriptTime(scheduled.at, now);
    if (scheduled.at <= now) return { label: "Check-in due", detail: `Check-in due since ${time}` };
    return { label: `Check-in ${time}`, detail: `Check-in around ${time}` };
  }
  return scheduled.recurring
    ? { label: "Recurring check-in", detail: "Recurring check-in scheduled" }
    : { label: "Check-in", detail: "Check-in scheduled" };
}

export function threadInfoRowFacts(
  thread: NavigationThreadSummary,
  options: {
    backendLabel: string;
    machine: ThreadInfoRowFacts["machine"];
    context?: ThreadInfoContext;
    queue?: ThreadQueuedMessageState;
    draft?: boolean;
    commandRunning?: boolean;
  },
): ThreadInfoRowFacts {
  const folders = threadFolders(thread);
  const primary = folders[0];
  const branchName = getThreadNamedBranch(thread);
  const git = thread.gitWorkingState;
  const prs = thread.prs ?? [];
  const lead = resolveThreadLeadPr(thread);
  const landedPr = resolveLandedPullRequest({
    prs,
    gitWorkingState: git,
    branch: thread.observedGitBranch?.trim() || thread.gitBranch?.trim(),
    repositoryKey: thread.primaryGitRepository ?? primary?.repositoryKey,
  });
  const ahead = landedPr ? 0 : (git?.baseAheadCommitCount ?? 0);
  const behind = landedPr ? 0 : (git?.baseBehindCommitCount ?? 0);
  // A resolved base with no drift still gets the row ("Even with main"):
  // an empty card reads the same as counts that never arrived. Once the
  // checkout's HEAD landed in a merged PR, suppress base drift altogether:
  // the merged PR row directly below already tells the whole story, and raw
  // squash/rebase ahead counts would read as new unmerged work.
  const baseResolved = !landedPr
    && Boolean(git?.baseBranch)
    && git?.baseAheadCommitCount !== undefined
    && git?.baseBehindCommitCount !== undefined;
  // Files, not lines: a branch of only binary changes still has a diff.
  const baseDiff = !landedPr && git && ahead > 0 && (git.baseDiffFiles ?? 0) > 0
    ? { additions: git.baseDiffAdditions ?? 0, deletions: git.baseDiffDeletions ?? 0 }
    : undefined;
  const upstreamBehind = !landedPr && git?.upstreamBranch ? git.upstreamBehindCommitCount ?? 0 : 0;
  const unpushed = landedPr ? 0 : (git?.unpushedCommits ?? 0);
  const detached = (thread.observedGitBranch?.trim() || thread.gitBranch?.trim()) === "HEAD";
  const model = thread.model
    ? [thread.model, thread.reasoningEffort, thread.fastMode ? "Fast" : undefined].filter(Boolean).join(" · ")
    : undefined;
  return {
    backendLabel: options.backendLabel,
    folders: folders.map((directory) => ({
      label: directory.label,
      path: directory.worktreePath ?? directory.path,
      kind: directory.kind,
    })),
    ...(folderListTruncated(thread) ? { foldersTruncated: true as const } : {}),
    machine: options.machine,
    ...(branchName ? { branch: { name: branchName, kind: primary?.kind ?? "local" } } : {}),
    ...(baseResolved || ahead > 0 || behind > 0 || upstreamBehind > 0 || unpushed > 0
      ? {
          base: {
            ...(git?.baseBranch ? { name: git.baseBranch } : {}),
            ahead,
            behind,
            ...(baseResolved && ahead === 0 && behind === 0 ? { even: true as const } : {}),
            ...(baseDiff ? { diff: baseDiff } : {}),
            ...(git?.upstreamBranch && upstreamBehind > 0
              ? { upstream: { name: git.upstreamBranch, behind: upstreamBehind } }
              : {}),
            ...(unpushed > 0 ? { unpushed: { count: unpushed, detached } } : {}),
          },
        }
      : {}),
    // Files as well as lines: new or binary files change no line count.
    ...(git && (git.dirtyFiles > 0 || git.untrackedFiles > 0 || git.dirtyAdditions > 0 || git.dirtyDeletions > 0)
      ? {
          dirty: {
            additions: git.dirtyAdditions,
            deletions: git.dirtyDeletions,
            files: Math.max(git.dirtyFiles, git.untrackedFiles),
            untracked: git.untrackedFiles,
          },
        }
      : {}),
    ...(lead ? { pr: { pr: lead, more: prs.length - 1 } } : {}),
    ...(thread.messagingBindings?.length
      ? {
          messaging: thread.messagingBindings.map((binding) => ({
            bindingId: binding.bindingId,
            platform: binding.platform,
            details: formatBindingDetails(binding),
            ...formatBindingCardFact(binding),
          })),
        }
      : {}),
    ...(model ? { model } : {}),
    ...(options.context && options.context.modelContextWindow > 0 ? { context: options.context } : {}),
    ...(thread.lock ? { lock: thread.lock.note ? { note: thread.lock.note } : {} } : {}),
    ...(thread.lock?.continuation
      ? { movedTo: thread.lock.continuation.instanceLabel?.trim() || "another machine" }
      : {}),
    ...(options.queue ? { queue: options.queue } : {}),
    ...(options.draft ? { draft: true } : {}),
    ...(options.commandRunning ? { commandRunning: true } : {}),
  };
}

/**
 * "2 ahead of main", "2 ahead of main · 1 behind", "1 behind main", then a
 * fork's parent ("4 behind upstream/main") and commits on no remote
 * ("1 not pushed", or "1 unpublished on a detached HEAD"). A base measured
 * with no drift either way reads "Even with main".
 */
export function formatBaseDrift(base: NonNullable<ThreadInfoRowFacts["base"]>): string {
  let drift: string | undefined;
  if (base.ahead > 0) {
    const ahead = `${base.ahead.toLocaleString()} ahead${base.name ? ` of ${base.name}` : ""}`;
    drift = base.behind > 0 ? `${ahead} · ${base.behind.toLocaleString()} behind` : ahead;
  } else if (base.behind > 0) {
    drift = `${base.behind.toLocaleString()} behind${base.name ? ` ${base.name}` : " its base"}`;
  } else if (base.even && base.name) {
    // Only when Git measured both ways: missing counts read as 0 above.
    drift = `Even with ${base.name}`;
  }
  const upstream = base.upstream
    ? `${base.upstream.behind.toLocaleString()} behind ${base.upstream.name}`
    : undefined;
  const unpushed = base.unpushed
    ? base.unpushed.detached
      ? `${base.unpushed.count.toLocaleString()} unpublished on a detached HEAD`
      : `${base.unpushed.count.toLocaleString()} not pushed`
    : undefined;
  return [drift, upstream, unpushed].filter(Boolean).join(" · ");
}

/**
 * The card rows for row marks whose state lives outside the row summary:
 * Continue After (the owner's registrations), a wake from Snooze and the
 * agent's check-in (the card's clock).
 */
export function threadInfoMarkFacts(
  thread: Pick<NavigationThreadSummary, "snoozedUntil" | "settledAt" | "inbox">,
  options: { dependency?: ThreadDependencyIndicator; checkIn?: ThreadCheckIn; now: number },
): Pick<ThreadInfoRowFacts, "continueAfter" | "checkIn" | "woke"> {
  const { dependency, checkIn } = options;
  return {
    ...(dependency
      ? {
          continueAfter: {
            ...dependency.card,
            status: dependency.label,
            alert: dependency.alert,
            details: dependency.tooltip,
          },
        }
      : {}),
    ...(checkIn ? { checkIn: checkIn.detail } : {}),
    ...(isThreadWoken(thread, options.now) ? { woke: true } : {}),
  };
}

/** Token counts at card density: 212k, 1.2M. */
export function formatCompactTokens(value: number): string {
  // 999,600 rounds to a thousand thousands: that is 1M, not 1000k.
  if (value >= 999_500) return `${Math.round(value / 100_000) / 10}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}
