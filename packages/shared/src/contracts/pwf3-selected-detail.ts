// Selected configuration and one independently paged history resource. Keep
// owner-local state (including shell environment and agent instructions) off
// the wire. Additions to the desktop types do not expand these records.
import {
  array, bool, enumeration as one, integer, literal, optional as opt, pair, refine, SchemaError,
  struct as row, text, u32, u53, union, type Schema,
} from "./pwf3-schema";
import { backend, directory, mergeQueue, pullRequest, summaryFields, scheduledReturn, compatibleScheduledReturn } from "./pwf3-navigation-fields";

const id = text(1024, 1);
const label = text(4096);
const content = text(252 * 1024);
const signed = integer(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
const yes = literal(true);

// String-indexed settings and questionnaire answers use sorted pairs. Only
// the declared value type is accepted, including during reverse projection.
export function keyed<T>(value: Schema<T>): Schema<Record<string, T>> {
  const entries = refine(array(pair(id, value), 1024), "ordered unique keys",
    rows => rows.every(([key], i) => i === 0 || rows[i - 1][0] < key));
  return {
    describe: entries.describe,
    parse(input, mode, path) {
      if (mode === "encode" && (!input || typeof input !== "object" || Array.isArray(input))) {
        throw new SchemaError("type", path, "keyed settings");
      }
      const pairs = mode === "encode" ? Object.entries(input ?? {}).sort(([a], [b]) => a < b ? -1 : 1) : input;
      const parsed = entries.parse(pairs, mode, path);
      return { wire: parsed.wire, value: Object.fromEntries(parsed.value) };
    },
  };
}

const action = row({ shell: opt(literal("powershell")), id, name: label, icon: opt(label), command: content });
const actionStatus = one("started", "exited", "failed");
const actionRun = row({
  runId: id, actionId: id, actionName: label, environmentId: opt(id), environmentName: opt(label),
  command: content, status: actionStatus, pid: opt(u53), startedAt: u53, exitedAt: opt(u53),
  exitCode: opt(signed), exitSignal: opt(label), durationMs: opt(u53), output: opt(content),
  terminationRequestedAt: opt(u53), terminationMode: opt(one("stop", "terminate")),
});
export const runtime = row({
  environmentId: opt(id), environmentName: opt(label), executionTarget: one("local", "remote"),
  selectedActionIdByEnvironmentId: opt(keyed(id)), cwd: opt(label), setupStatus: opt(one("skipped", "completed", "failed")),
  setupCommand: opt(content), setupOutput: opt(content), setupExitCode: opt(signed), setupDurationMs: opt(u53),
  setupStartedAt: opt(u53), setupFinishedAt: opt(u53), setupFailureAcknowledgedAt: opt(u53),
  actions: opt(array(action, 1024)), actionRuns: opt(array(actionRun, 100)), sourcePath: opt(label),
  actionId: opt(id), actionName: opt(label), actionCommand: opt(content), actionStatus: opt(actionStatus),
  actionPid: opt(u53), actionStartedAt: opt(u53), actionExitedAt: opt(u53), actionExitCode: opt(signed),
  actionExitSignal: opt(label), actionDurationMs: opt(u53),
});
export const acpRuntime = row({
  configValues: opt(keyed(label)), currentModeId: opt(id), currentModelId: opt(id),
  reasoningEffort: opt(label), updatedAt: opt(u53),
});
const branch = row({ name: label, lastCommitAt: opt(u53), inUse: opt(bool) });
const workspace = row({
  key: label, label, path: opt(label), gitStatus: opt(row({
    currentBranch: opt(label), defaultBranch: opt(label), upstreamBranch: opt(label),
    worktreeCreationAvailable: opt(bool), worktreeCreationUnavailableReason: opt(label),
    ahead: opt(u53), behind: opt(u53), branches: opt(array(label, 8192)), branchDetails: opt(array(branch, 8192)),
    baseBranches: opt(array(label, 8192)), baseBranchDetails: opt(array(branch, 8192)),
    recentCommits: opt(array(row({ sha: id, shortSha: id, committedAt: opt(u53), subject: content }), 1024)),
    handoffBranches: opt(array(label, 8192)), originRepository: opt(label), remoteRepositories: opt(array(label, 1024)),
    syncState: opt(one("in-sync", "ahead", "behind", "diverged", "untracked", "status-unavailable")),
    directoryMissing: opt(bool), statusUnavailableReason: opt(label),
  })),
});
const activeCard = {
  monitorId: id, attemptId: opt(id), task: content, displayTitle: opt(label),
  status: one("pending", "running", "cancelling", "blocked", "failed", "success", "failure", "cancelled"),
  createdAt: u53, updatedAt: u53, agentName: opt(label), monitorThreadId: opt(id), monitorTurnId: opt(id),
};
const terminal = one("completed", "failed", "cancelled");
const reviewPr = row({
  provider: id, org: id, repo: id, number: u32, url: label, title: opt(label), headRefName: opt(label), baseRefName: opt(label),
});
// The owner distinguishes an unobserved PR (absent) from a checked
// branch without a PR (null). The latter has a dedicated wire tag.
function nullable<T extends object>(item: Schema<T>): Schema<T | null> {
  const choice = union(literal(false), item);
  return {
    describe: choice.describe,
    parse(input, mode, path) {
      const parsed = choice.parse(mode === "encode" && input === null ? false : input, mode, path);
      return { wire: parsed.wire, value: parsed.value === false ? null : parsed.value };
    },
  };
}
const snapshot = row({
  pullRequest: reviewPr, baseCommit: id, headCommit: id, mergeBaseCommit: id, capturedAt: u53,
  changedPaths: opt(array(label, 4096)),
});
export const usd: Schema<number> = {
  describe: () => ({ kind: "refine", name: "nonnegative USD", type: text(32).describe() }),
  parse(input, mode, path) {
    const amount = mode === "encode" ? input : typeof input === "string" ? Number(input) : undefined;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || mode === "decode" && String(amount) !== input) {
      throw new SchemaError("range", path, "nonnegative USD");
    }
    return { value: amount, wire: String(amount) };
  },
};
const subAgent = row({
  ...activeCard, ownerRuntimeInstanceId: opt(id), ownerRegistrySessionId: opt(id), backend: opt(backend),
  agentRole: opt(label), preferredModel: opt(id), preferredReasoningEffort: opt(id), preferredFastMode: opt(bool),
  parentTurnId: opt(id), triggeringMonitorId: opt(id), lastMessage: opt(content),
  outcome: opt(one("success", "failure", "cancelled")), completedAt: opt(u53),
  pollIntervalSeconds: opt(u53), heartbeatIntervalSeconds: opt(u53), startupTimeoutSeconds: opt(u53),
  causalMessagingAmbiguous: opt(bool), causalMessagingSource: opt(row({
    ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(id),
  })),
  reviewContext: opt(row({
    workspacePath: label, projectLabel: opt(label), repositoryPath: opt(label), gitBranch: opt(label), baseBranch: opt(label),
    headCommit: opt(id), reviewedTree: opt(id), baseCommit: opt(id), pullRequestSnapshot: opt(snapshot),
    pullRequest: opt(nullable(reviewPr)), pullRequests: opt(array(reviewPr, 100)), pullRequestSnapshots: opt(array(snapshot, 100)),
  })),
  completionSource: opt(union(
    row({ type: literal("monitor_tool"), recoveredAfter: opt(terminal) }),
    row({ type: literal("parent_cancel") }),
    row({ type: literal("pwragent_fallback"), reason: content, recoveryAttempted: bool, terminalStatus: opt(terminal) }),
  )),
  monitorUsage: opt(row({
    cost: opt(row({ model: label, pricingBasis: opt(literal("provider-reported")), totalUsd: usd })),
    fastMode: opt(bool), model: opt(label), serviceTier: opt(label), summary: content,
    tokenUsage: row({ cacheWriteInputTokens: opt(u53), cachedInputTokens: opt(u53), inputTokens: opt(u53),
      outputTokens: opt(u53), reasoningOutputTokens: opt(u53), totalTokens: opt(u53), uncachedInputTokens: opt(u53) }),
  })),
  tokenMiserAccounting: opt(row({
    currency: literal("USD"), disposition: opt(one("summarized", "passed_through")), decisionSource: opt(one("helper", "policy")),
    originalModel: label, originalServiceTier: opt(label), baselineParentTokens: u53, baselineParentCostMicros: u53,
    cachedReplayCount: opt(u53), cachedBaselineTokens: opt(u53), cachedBaselineCostMicros: opt(u53),
    gateModel: label, gateTotalTokens: u53, gateCostMicros: u53, revealedParentTokens: u53, revealedParentCostMicros: u53,
    cachedRevealedTokens: opt(u53), cachedRevealedCostMicros: opt(u53), savingsMicros: signed,
  })),
});
const binding = {
  bindingId: id, platform: one("telegram", "discord", "slack", "mattermost", "feishu", "googlechat", "msteams",
    "matrix", "irc", "imessage", "signal", "whatsapp", "line", "zalo", "nextcloud-talk", "synology-chat", "twitch",
    "nostr", "qqbot", "bluebubbles", "tlon", "voice-call", "custom"),
  conversationKind: opt(one("dm", "channel", "thread", "topic")), conversationTitle: opt(label),
  parentTitle: opt(label), ancestorTitle: opt(label),
};

const watchMark = {
  watchId: id, prKey: id, notifyOn: array(one("success", "failure", "merged", "closed"), 4),
  createdAt: u53, runAttempt: opt(u32),
};
const watch = row({
  ...watchMark, backend, threadId: id, prUrl: label, prNumber: u32, prTitle: opt(label), headSha: label,
  failureHandledByAutoFix: bool, kind: opt(one("checks", "terminal")), runId: opt(u53),
  createdBy: opt(one("agent", "operator")), followedFrom: opt(id),
  baseline: opt(row({ outcome: one("success", "failure"), observedAt: u53, failedCheckUrl: opt(label),
    rerunRequestedAt: opt(u53), runAttempt: opt(u32) })),
  causalMessagingAmbiguous: opt(bool), causalMessagingSource: opt(row({
    ownerId: id, requestId: id, connectionId: opt(id), surfaceSelector: opt(label), instanceId: opt(id),
  })),
});
const handoff = row({
  sourceBackend: backend, sourceThreadId: id, sourceTurnId: opt(id), sourceTitle: opt(content), taskTitle: opt(content),
  seedMode: one("clean", "fork"), groupingMode: one("none", "subthread"), createdAt: u53,
  workspace: row({
    mode: one("same", "same_workspace", "project_local", "new_worktree", "none"),
    cwd: opt(label), branch: opt(label), linkedDirectory: opt(directory),
    git: union(
      row({ kind: one("none", "non_git", "unavailable"), worktreeCreationAvailable: literal(false), unavailableReason: label }),
      row({ kind: one("git_local", "git_worktree"), repositoryState: opt(one("unborn", "bare", "git_directory")),
        worktreeCreationAvailable: bool, unavailableReason: opt(label) }),
    ),
  }),
});

export const configurationFields = {
  ...summaryFields, title: content, linkedDirectories: array(directory, 4096), prs: opt(array(pullRequest, 2048)),
  isPinned: opt(bool), summary: opt(content), archiveRetentionStartedAt: opt(u53), archiveRetentionProtectedReason: opt(label),
  jobMonitorCreationControl: opt(yes), tokenMiserEnabled: opt(bool), monitorJobSuggestionsEnabled: opt(bool),
  jobMonitorCreationEnabled: opt(bool), forkSourceThreadId: opt(id), queuedExecutionModeAt: opt(u53),
  modelMigrationRevision: opt(id), modelSettingsManuallyUpdatedAt: opt(u53),
  handoffOrigin: opt(handoff),
  scheduledStart: opt(row({ actionId: id, scheduledFor: u53, state: one("scheduled", "cancelled", "failed") })),
  activePrWatches: opt(array(watch, 1024)), prCiWatches: opt(array(row(watchMark), 1024)),
  prAutoDispatchPending: opt(row({
    fingerprint: id, prKey: id, prNumber: u32, prTitle: opt(label), prUrl: label, failedCheckUrl: opt(label),
    headSha: label, eventKinds: array(one("ci-failure", "merge-conflict"), 2), createdAt: u53, scheduledAt: u53,
  })),
  threadSpendAlertPending: opt(row({ alertId: id, createdAt: u53, currency: literal("USD"),
    kind: one("active-turn-spend", "thread-spend"), spendMicros: u53, threadId: id, thresholdMicros: u53, turnId: opt(id) })),
  codexSkillProfile: opt(row({ profileId: id, profileName: label, hiddenSkills: array(label, 4096) })),
  codexNativeSubAgent: opt(row({ parentThreadId: id, depth: opt(u32), agentPath: opt(label),
    agentNickname: opt(label), agentRole: opt(label) })),
  codexInternalSubAgent: opt(row({ kind: one("guardian_review", "subAgentReview"), parentThreadId: opt(id) })),
  acpRuntime: opt(acpRuntime),
  workspaceMissing: opt(row({
    worktreePath: label, repositoryPath: label, repositoryAvailable: bool, branch: opt(label), mainCheckoutBranch: opt(label),
    checkpoint: opt(row({ snapshotRef: id, snapshotCommit: id, sourceHead: opt(id), archivedAt: opt(u53) })),
  })),
  workspaceHibernated: opt(row({
    worktreePath: label, repositoryPath: label, hibernatedAt: u53, branch: opt(label), changedFileCount: opt(u53),
    changedBytes: opt(u53), removedOutput: opt(array(label, 4096)), restoring: opt(bool), restorePhase: opt(one("checkout", "setup")),
    runsSetup: opt(bool), keepAwake: opt(bool),
  })),
  codexEnvironmentRuntime: opt(runtime), codexEnvironmentOptions: opt(array(row({
    id, name: label, sourcePath: label, setupScript: opt(content), cleanupScript: opt(content),
    shell: opt(literal("powershell")), actions: array(action, 1024),
  }), 1024)),
  activeSubAgents: opt(array(row(activeCard), 32)), activeSubAgentsIncomplete: opt(yes), activeSubAgentsMoreInPanel: opt(yes),
  messagingBindings: opt(array(row({ ...binding, connectionId: opt(id), activeAt: opt(u53) }), 1024)),
  scheduledReturn,
};

const unsettled = one("stack operation in flight", "merging", "repair in progress", "merge conflict", "needs sync",
  "needs restack", "needs push", "remote head changed", "CI failing", "CI running", "stack base unverified", "settlement unknown");
const stackLayer = row({
  stackKey: id, position: u32,
  stack: opt(row({ key: id, name: label, repository: label, inferred: bool, trunk: label, githubStack: opt(u32), journalHeld: opt(yes) })),
  layer: row({
    branch: label, parent: label, localHead: opt(id), activeBase: opt(label),
    health: one("in_sync", "needs_restack", "parent_merged", "needs_push", "drift", "remote_ahead", "held",
      "ambiguous", "base_unverified", "unknown"),
    heldBy: opt(row({ branch: label, number: opt(u32), reason: unsettled })), unsettled: opt(unsettled),
    pullRequest: opt(row({
      number: u32, lifecycleState: opt(one("open", "merged", "closed")), title: opt(label), url: opt(label),
      state: opt(one("failing", "passing", "pending", "unknown", "merged", "draft", "closed")),
      checkState: opt(one("failing", "passing", "pending", "unknown")), checksStillRunning: opt(bool),
      reviewState: opt(one("draft", "ready_for_review")), mergeState: opt(one("mergeable", "conflicting", "unknown")),
      mergeQueue: opt(mergeQueue), mergedAt: opt(u53),
    })),
    thread: opt(row({ key: id, title: label })), role: one("layer", "holder", "remote", "ambiguous", "unbound"),
  }),
});
const historyNames = [
  "subAgents", "codexNativeSubAgents", "permissionTransitionLog", "messagingBindingTransitionLog",
  "turnFailureLog", "questionnaireActivityLog", "rewindLog", "launchedThreadLog", "worktreeSnapshots",
  "retainedBranchDriftPairs", "subthreadOrder", "environmentActionRuns",
] as const;
const collectionName = one(...historyNames, "prs", "workspaceDirectories", "stackLayers");
const mode = one("default", "auto", "full-access");
const pageValues = row({
  subAgents: opt(array(subAgent, 100)),
  codexNativeSubAgents: opt(array(row({
    threadId: id, title: content, createdAt: opt(u53), updatedAt: opt(u53), threadStatus: summaryFields.threadStatus,
    depth: opt(u32), agentNickname: opt(label), agentRole: opt(label),
  }), 100)),
  permissionTransitionLog: opt(array(row({
    id, fromExecutionMode: mode, toExecutionMode: mode, fromLabel: opt(label), toLabel: opt(label),
    status: one("queued", "applied", "cancelled"), occurredAt: u53, queueId: opt(id), note: opt(content),
  }), 100)),
  messagingBindingTransitionLog: opt(array(row({ id, action: one("bound", "unbound"), ...binding, occurredAt: u53 }), 100)),
  turnFailureLog: opt(array(row({
    id, turnId: id, error: content, occurredAt: u53, errorCode: opt(union(label, signed)),
    codexErrorInfo: opt(content), httpStatusCode: opt(u32),
    codexInvalidIdRecovery: opt(row({ attemptId: id, attemptedAt: u53, repairedAt: opt(u53), retrySubmittedAt: opt(u53),
      retryTurnId: opt(id), failedAt: opt(u53), failure: opt(content), backupPath: opt(label), removedMessageIdCount: opt(u32) })),
  }), 100)),
  questionnaireActivityLog: opt(array(row({
    id, requestId: id, threadId: id, turnId: opt(id), itemId: opt(id), status: one("pending", "submitted", "cancelled"),
    questions: array(row({ id, header: label, question: content, isOther: bool, isSecret: opt(bool),
      options: opt(array(row({ label, description: opt(content) }), 1024)) }), 1024),
    answers: opt(keyed(row({ answers: array(content, 1024) }))), createdAt: u53, updatedAt: u53,
  }), 100)),
  rewindLog: opt(array(row({ id, occurredAt: u53, removedTurnCount: opt(u32), restoredFileCount: opt(u32),
    undoable: opt(bool), undoneAt: opt(u53) }), 100)),
  launchedThreadLog: opt(array(row({
    id, source: one("handoff_task", "create_instance_thread", "todo"), occurredAt: u53, title: content,
    detail: opt(content), projectLabel: opt(label), steps: opt(array(content, 1024)),
    startedThread: row({ backend, threadId: id, instanceId: opt(id), instanceLabel: opt(label), setupFailure: opt(content) }),
    seedMode: opt(one("clean", "fork")), groupingMode: opt(one("subthread", "none")), workspaceMode: opt(label),
    turnStartFailure: opt(content), todoId: opt(id),
  }), 100)),
  worktreeSnapshots: opt(array(row({
    id, backend, threadId: id, worktreePath: label, repositoryPath: label, snapshotRef: id, snapshotCommit: id,
    sourceBranch: opt(label), sourceHead: opt(id), createdAt: u53, archivedAt: opt(u53), hibernatedAt: opt(u53),
    changedFileCount: opt(u53), changedBytes: opt(u53), removedOutput: opt(array(content, 4096)), restoredAt: opt(u53),
    detachedFrom: opt(row({ branch: label, head: id, reason: one("in-use", "moved", "missing"), checkedOutAt: opt(label) })),
    restoredCheckoutIdentity: opt(row({ device: id, inode: id, birthtimeNs: id, gitDirectory: label })),
    state: one("present", "archived", "hibernated", "restored", "unavailable"),
    ignoredFilesExcluded: bool, unavailableReason: opt(label),
  }), 100)),
  retainedBranchDriftPairs: opt(array(row({ expectedBranch: label, observedBranch: label, retainedAt: u53 }), 100)),
  subthreadOrder: opt(array(id, 100)), environmentActionRuns: opt(array(actionRun, 100)),
  prs: opt(array(pullRequest, 100)), workspaceDirectories: opt(array(workspace, 100)), stackLayers: opt(array(stackLayer, 100)),
});

export const selectionRequest = row({
  includeWorkspaceConfiguration: opt(bool), workspaceDirectoryScope: opt(one("primary", "all")),
  probeWorkingStates: opt(bool), knownRevision: opt(id), collection: opt(row({ name: collectionName, cursor: opt(id) })),
  inspection: opt(yes),
});
export const selection = row({
  identity: one("present", "archived", "unresolved", "deleted", "denied"), readiness: one("ready", "failed"),
  revision: id, unchanged: opt(yes), configuration: opt(compatibleScheduledReturn(row(configurationFields))),
  collections: opt(array(row({ name: one(...historyNames), revision: id, count: u32 }), historyNames.length)),
  workspaceDirectories: opt(array(workspace, 100)), workspaceDirectoriesIncomplete: opt(yes),
  collectionPage: opt(refine(row({
    name: collectionName, revision: id, complete: bool, nextCursor: opt(id), values: pageValues,
  }), "one matching collection and continuation", p =>
    Object.keys(p.values).length === 1 && Object.hasOwn(p.values, p.name) && p.complete === !p.nextCursor)),
  // Only on explicit metadata reads. Never transmit the pending prompt or a failure log.
  inspection: opt(row({
    pending: bool,
    lastError: opt(row({
      turnId: id, message: text(16384), occurredAt: opt(u53), errorCode: opt(union(label, signed)),
      codexErrorInfo: opt(label), httpStatusCode: opt(u32),
    })),
  })),
});
