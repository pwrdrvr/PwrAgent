import {
  array, bool, decodeValue, encodeValue, enumeration as one, literal, optional as opt, refine, struct as row,
  text, u32, u53, type Infer, type Schema,
} from "./pwf3-schema";
import { PWF3_SCHEDULED_RETURN_VERSION, type DetCbor } from "./pwf3";
import type { AppServerBackendKind } from "./normalized-app-server";

const id = text(512, 1);
const label = text(1024);
const path = text(4096);
export const backend = refine(id, "backend", v => v === "codex" || v === "claude" || /^acp:[A-Za-z0-9._-]+$/.test(v)) as Schema<AppServerBackendKind>;
const mode = one("default", "auto", "full-access");
const identity = row({ backend, threadId: id, ownerInstanceId: opt(id) });
export const directory = row({
  id, label, path, worktreePath: opt(path), worktreeOwnership: opt(literal("external")),
  scratchWorkspaceRoot: opt(path), gitBranch: opt(id), kind: one("local", "worktree"),
  repositoryKey: opt(id), repositoryKeys: opt(array(id, 32)),
});
export const inbox = row({
  inInbox: bool, reason: opt(one("new-thread", "updated-since-seen")),
  lastSeenAt: opt(u53), lastSeenUpdatedAt: opt(u53),
});
export const lock = row({
  note: opt(path), lockedAt: u53, source: one("operator", "agent_tool", "peer", "messaging", "handoff"),
  sourceInstanceId: opt(id), continuation: opt(row({
    instanceId: id, backend, threadId: id, handoffId: id, instanceLabel: opt(label), title: opt(label), movedAt: u53,
  })),
});

export const gitWorkingState = row({
  dirtyFiles: u32, dirtyAdditions: u32, dirtyDeletions: u32, untrackedFiles: u32, unpushedCommits: u32,
  baseBranch: opt(id), baseRepository: opt(id), baseCommit: opt(id), baseTipCommit: opt(id),
  baseBehindCommitCount: opt(u32), baseAheadCommitCount: opt(u32), baseDiffFiles: opt(u32),
  baseDiffAdditions: opt(u32), baseDiffDeletions: opt(u32), isBehindBase: opt(bool),
  upstreamBranch: opt(id), upstreamBehindCommitCount: opt(u32),
  prBaseDrifts: opt(array(row({ baseSha: id, headSha: id, behind: u32, ahead: u32 }), 64)),
  headCommit: opt(id),
});
export const forgeAutomation = row({
  paused: bool, pausedAt: opt(u53), autoFixMergeConflicts: bool, autoFixCiFailures: bool, prWatches: bool,
  mergeBuildWatches: opt(one("default", "on", "off")), prOffers: bool, neverMerge: opt(literal(true)),
  mergeBranches: opt(array(id, 128)), handsOff: opt(array(row({ repository: id, label: opt(label) }), 128)),
  refuseThreadMessages: bool, wakeupPolicy: one("hold", "discard"),
});
const homeProject = row({ directoryKey: path, forgeAutomation: opt(forgeAutomation) });
export const mergeQueue = row({
  kind: one("merge_queue", "merge_train"), state: one("not_queued", "queued", "group_checks_running",
    "merging", "unmergeable", "removed", "merged_by_queue"), position: opt(u32), enqueuedAt: opt(u53),
  removedAt: opt(u53), removedReason: opt(one("checks_failed", "checks_timed_out", "merge_conflict", "other")),
  removedReasonText: opt(label),
});
// Keys 36-37 (mergeProtectionBlocked, viewerCanMergeAsAdmin) were added in
// THREADS_CORE v11. Closed <= v10 decoders reject unknown integer keys, so
// omit them whenever encoding for a link or viewer below v11.
const PULL_REQUEST_V11_THREADS_VERSION = 11;
let encodingThreadsVersion: number | undefined;

export function withPullRequestThreadsVersion<T>(threadsVersion: number | undefined, run: () => T): T {
  const outer = encodingThreadsVersion;
  encodingThreadsVersion = threadsVersion;
  try {
    return run();
  } finally {
    encodingThreadsVersion = outer;
  }
}

const pullRequestBase = row({
  provider: id, number: u32, org: id, repo: id, sourceRepository: opt(row({ provider: id, org: id, repo: id })),
  title: opt(path), labels: opt(array(label, 128)), baseRefName: opt(id), baseSha: opt(id), headRefName: opt(id),
  linkedDirectoryPaths: opt(array(path, 64)), explicitlyAttached: opt(literal(true)), autoFixOff: opt(literal(true)),
  state: one("failing", "passing", "pending", "unknown", "merged", "draft", "closed"),
  checkState: opt(one("failing", "passing", "pending", "unknown")), checksStillRunning: opt(bool),
  checksAllSkipped: opt(literal(true)), lifecycleState: opt(one("open", "merged", "closed")),
  reviewState: opt(one("draft", "ready_for_review")), mergeState: opt(one("mergeable", "conflicting", "unknown")),
  mergeQueue: opt(mergeQueue),
  allowedMergeMethods: opt(array(one("squash", "rebase", "merge"), 3)), viewerCanMerge: opt(bool),
  githubStack: opt(row({ number: u32, position: u32, size: u32 })), headSha: opt(id), failedCheckUrl: opt(path),
  commitShas: opt(array(id, 256)), additions: opt(u32), deletions: opt(u32), changedFiles: opt(u32),
  commitCount: opt(u32), createdAt: opt(u53), mergedAt: opt(u53), closedAt: opt(u53), url: path,
  mergeProtectionBlocked: opt(bool), viewerCanMergeAsAdmin: opt(bool),
});

export const pullRequest: Schema<Infer<typeof pullRequestBase>> = {
  describe: () => pullRequestBase.describe(),
  parse(input, mode, path) {
    if (mode === "encode" && encodingThreadsVersion !== undefined
      && encodingThreadsVersion < PULL_REQUEST_V11_THREADS_VERSION
      && input && typeof input === "object" && !Array.isArray(input)
      && ("mergeProtectionBlocked" in input || "viewerCanMergeAsAdmin" in input)) {
      const { mergeProtectionBlocked: _blocked, viewerCanMergeAsAdmin: _admin, ...compat } =
        input as Record<string, unknown>;
      return pullRequestBase.parse(compat, mode, path);
    }
    return pullRequestBase.parse(input, mode, path);
  },
};

// Closed, ordered fields shared by the sidebar and the detail header. A new
// local summary property must never become visible to a viewer by accident.
export const summaryFields = {
  titleSource: one("explicit", "derived", "fallback"), inbox, linkedDirectories: array(directory, 64),
  createdAt: opt(u53), updatedAt: opt(u53), archivedAt: opt(u53), threadStatus: opt(one("active", "idle", "notLoaded", "systemError", "unknown")),
  hasActiveSubAgent: opt(bool), hasBackgroundTasks: opt(bool), hasAgentCommands: opt(bool),
  projectKey: opt(path), checkoutProject: opt(row({ key: path, label, repositoryKey: opt(id) })),
  gitBranch: opt(id), gitOriginUrl: opt(path), observedGitBranch: opt(id), primaryGitRepository: opt(id),
  pinnedRank: opt(id), settledAt: opt(u53), snoozedUntil: opt(u53), snoozedAt: opt(u53), lastTurnFailedAt: opt(u53),
  hasOpenQuestion: opt(bool), queueHeld: opt(literal(true)), dependencyWaiting: opt(literal(true)),
  dependencyReview: opt(literal(true)), dependencyBlocked: opt(literal(true)), parentThreadId: opt(id),
  parentThreadBackend: opt(backend), parentThreadInstanceId: opt(id), nativeSubAgentCount: opt(u32),
  subthreadsCollapsed: opt(bool), reactions: opt(array(label, 128)), lock: opt(lock),
  checkoutHibernated: opt(bool), keepCheckoutAwake: opt(bool), stackLeadPrKey: opt(label),
  agent: opt(row({ name: label, instructionLineCount: u32, instructionsTooLong: bool, updatedAt: u53 })),
  agentChange: opt(row({ enabled: bool, error: opt(path), requestedAt: opt(u53) })),
  executionMode: opt(mode), model: opt(id), serviceTier: opt(id), reasoningEffort: opt(id), fastMode: opt(bool),
  cyberAccessProgram: opt(one("standard", "daybreakBlue", "daybreakRed")),
  contextWindow: opt(row({ totalTokens: u53, modelContextWindow: u53 })),
  workspaceHandoff: opt(row({ available: bool, unavailableReason: opt(path) })),
  queuedExecutionMode: opt(mode), queuedNativeMode: opt(label),
  prAutoDispatchEnabled: opt(bool), prAutoDispatchActive: opt(literal(true)),
  gitWorkingState: opt(gitWorkingState), gitWorkingStateFetchedAt: opt(u53),
  homeProject: opt(homeProject), prs: opt(array(pullRequest, 64)),
};
// Append to each final shape. Inserting into summaryFields would renumber
// every later key on existing links.
export const scheduledReturn = opt(row({ at: opt(u53), recurring: bool, waiting: bool }));

export function compatibleScheduledReturn<T>(schema: Schema<T>): Schema<T> {
  return {
    describe: () => schema.describe(),
    parse(input, mode, path) {
      if (mode === "encode" && encodingThreadsVersion !== undefined
        && encodingThreadsVersion < PWF3_SCHEDULED_RETURN_VERSION
        && input && typeof input === "object" && "scheduledReturn" in input) {
        const { scheduledReturn: _return, ...compatible } = input;
        return schema.parse(compatible, mode, path);
      }
      return schema.parse(input, mode, path);
    },
  };
}

export const entryFields = {
  ...summaryFields, rowRevision: id, linkedDirectoriesTruncated: opt(bool), ordinaryChildCount: u32,
  viewerChildCount: opt(u32), settledChildCount: opt(u32), snoozedChildCount: opt(u32),
  nativeSubAgentGroupPresent: bool, reactionsTruncated: opt(bool), prCount: opt(u32), prsTruncated: opt(bool),
  messagingBindingsTruncated: opt(bool), needsInput: opt(bool), queueCount: u32, queueState: one("unknown", "ready"), scheduledReturn,
};
export const desktopEntry = row({
  fields: compatibleScheduledReturn(row(entryFields)), orderKey: path, siblingOrder: opt(u53), attentionRank: opt(u53),
  parent: opt(identity), directoryAncestors: opt(array(identity, 64)),
});

/** Re-encode cached rows only when the receiving link needs a downgrade. */
export function compatibleDesktopEntry(entry: DetCbor, version: number): DetCbor {
  const decoded = decodeValue(desktopEntry, entry);
  if (!(version < PWF3_SCHEDULED_RETURN_VERSION && decoded.fields.scheduledReturn)
    && !(version < PULL_REQUEST_V11_THREADS_VERSION
      && decoded.fields.prs?.some(pr => pr.mergeProtectionBlocked !== undefined || pr.viewerCanMergeAsAdmin !== undefined))) {
    return entry;
  }
  return withPullRequestThreadsVersion(version, () => encodeValue(desktopEntry, decoded));
}
export const selectedSummary = compatibleScheduledReturn(row({ title: label, ...summaryFields, scheduledReturn }));
const facet = row({ emoji: text(128), count: u32 });
export const lensMetadata = row({
  counts: row({
    total: u32, active: u32, activeRemote: opt(u32), pinned: opt(u32), unread: u32, review: u32,
    approval: opt(u32), input: opt(u32), question: opt(u32), failed: opt(u32), held: opt(u32),
    delivery: opt(u32), blocked: opt(u32), waiting: opt(u32),
  }),
  coverage: row({ state: one("checking", "degraded", "complete"), failedProviders: opt(u32), pendingProviders: opt(u32) }),
  collectionSize: opt(u32), attentionReactionFacets: opt(array(facet, 64)), lensReactionFacets: opt(array(facet, 64)),
});
export const lensSelector = row({
  lensId: id, filter: opt(id), attentionLease: opt(id), roots: opt(one("pinned", "unpinned")),
  attention: opt(one("active", "active-local", "active-remote", "review", "approval", "input", "question",
    "failed", "held", "delivery", "blocked", "waiting")),
  reactions: opt(row({ include: opt(array(text(128), 32)), exclude: opt(array(text(128), 32)) })),
  backend: opt(backend), promoteOnTurnEnd: opt(bool),
});
export const queueMetadata = row({ queuedExecutionMode: opt(mode), queuedNativeMode: opt(label) });
export const queueOptions = row({
  model: opt(id), manualReleaseRequired: opt(bool), holdReason: opt(path), pauseRevision: opt(u53),
  concurrencyWait: opt(row({
    provider: backend, inFlightCount: u32, effectiveCap: u32, position: u32,
    tier: one("interactive", "background"), canStartNow: bool,
  })),
  title: opt(label), explicitPause: opt(bool),
});
