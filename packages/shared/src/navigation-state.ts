import { threadCyberProgram } from "./codex-daybreak.js";
import type {
  DirectoryLaunchpadOverlayState,
  DirectoryOverlayState,
  CodexEnvironmentOption,
  NavigationDirectoryGitStatus,
  MessagingThreadBindingSummary,
  NavigationSnapshot,
  NavigationThreadSummary,
  NavigationLaunchpadDefaults,
  ProjectCheckoutGroup,
  ProjectPathRedirect,
  ThreadOverlayState,
} from "./contracts/navigation.js";
import type { AutomationThreadSummary } from "./contracts/automations.js";
import type {
  AppServerBackendScope,
  AppServerThreadSummary,
  LinkedDirectorySummary,
} from "./contracts/normalized-app-server.js";
import {
  buildThreadIdentityKey,
  isAcpBackendId,
} from "./contracts/navigation.js";
import {
  isToolManagedWorktreeRootPath,
} from "./worktree-paths.js";
import { deriveInboxState, rankInboxThreadKeys } from "./inbox";
import { isThreadCheckoutHibernated } from "./checkout-hibernation-policy";
import { buildDirectorySummaries, canonicalizeNavigationPath, findConfiguredScratchProjectsRoot } from "./directory-navigation";

type AppServerThreadSummaryWithEnvironmentOptions = AppServerThreadSummary & {
  codexEnvironmentOptions?: CodexEnvironmentOption[];
};

/** Check whether a linked directory was created by the handoff service. */
export function isWorkspaceHandoffDirectory(directory: LinkedDirectorySummary): boolean {
  return (
    directory.id.startsWith("pwragent-handoff:") ||
    directory.id.startsWith("pwragnt-handoff:")  // legacy prefix from pre-rebrand data
  );
}

/** Find the linked checkout that owns the thread's working directory. */
export function findPrimaryThreadLinkedDirectory(
  directories: readonly LinkedDirectorySummary[],
  projectKey: string | undefined,
): LinkedDirectorySummary | undefined {
  const handoff = directories.find(isWorkspaceHandoffDirectory);
  if (handoff) return handoff;
  if (!projectKey?.trim()) return undefined;

  const cwd = canonicalizeNavigationPath(projectKey.trim());
  let primary: LinkedDirectorySummary | undefined;
  let primaryPathLength = -1;
  for (const directory of directories) {
    const checkout = (directory.worktreePath ?? directory.path).trim();
    if (!checkout) continue;
    const checkoutPath = canonicalizeNavigationPath(checkout);
    if (checkoutPath.length > primaryPathLength
      && (cwd === checkoutPath || cwd.startsWith(`${checkoutPath}/`))) {
      primary = directory;
      primaryPathLength = checkoutPath.length;
    }
  }
  return primary;
}

/** Provider directories first, persisted overlay directories last. */
export function mergeThreadLinkedDirectories(
  directories: LinkedDirectorySummary[],
): LinkedDirectorySummary[] {
  const normalizedDirectories = directories.map(normalizeLinkedDirectoryKind);
  let overlayWorkspace: LinkedDirectorySummary | undefined;
  for (const directory of normalizedDirectories) {
    if (isWorkspaceHandoffDirectory(directory)) {
      overlayWorkspace = directory;
    }
  }
  const filteredDirectories = overlayWorkspace
    ? normalizedDirectories.filter(
        (directory) =>
          directory.id === overlayWorkspace.id ||
          (directory.kind !== "local" && directory.kind !== "worktree"),
      )
    : normalizedDirectories;
  // Directory IDs remain stable while provider Git enrichment catches up with
  // an attachment overlay (local -> worktree, or a corrected worktree path).
  // Resolve that identity first: otherwise both spellings survive under
  // different workspace keys and every downstream consumer sees duplicate IDs.
  // Later overlay metadata wins, as it does for workspace aliases below.
  const byId = new Map(filteredDirectories.map((directory) => [directory.id, directory]));
  const byWorkspaceIdentity = new Map<string, LinkedDirectorySummary>();

  for (const directory of byId.values()) {
    const worktreePath = directory.kind === "worktree"
      ? directory.worktreePath?.trim()
      : undefined;
    const identity = worktreePath
      ? `worktree:${worktreePath.replace(/\\/g, "/").replace(/\/+$/, "")}`
      : `directory:${directory.id}`;
    // Overlay directories are appended after provider directories. Prefer
    // their persisted repository spelling when both describe one worktree.
    byWorkspaceIdentity.set(identity, directory);
  }

  return [...byWorkspaceIdentity.values()];
}

function normalizeLinkedDirectoryKind(
  directory: LinkedDirectorySummary,
): LinkedDirectorySummary {
  if (
    directory.kind === "local" &&
    (directory.worktreePath?.trim() || isToolManagedWorktreeRootPath(directory.path))
  ) {
    const worktreePath = directory.worktreePath?.trim() || directory.path;
    return {
      ...directory,
      kind: "worktree",
      worktreePath,
    };
  }

  return directory;
}

function hasHandoffWorkspace(directories: LinkedDirectorySummary[]): boolean {
  return directories.map(normalizeLinkedDirectoryKind).some(isWorkspaceHandoffDirectory);
}

function resolveNavigationGitBranch(params: {
  overlay?: ThreadOverlayState;
  thread: AppServerThreadSummary;
}): string | undefined {
  const overlayBranch = params.overlay?.gitBranch?.trim();
  if (overlayBranch) {
    return overlayBranch;
  }

  const overlayObservedBranch = params.overlay?.observedGitBranch?.trim();
  const threadObservedBranch = params.thread.observedGitBranch?.trim();
  if (
    overlayObservedBranch &&
    threadObservedBranch &&
    overlayObservedBranch !== threadObservedBranch
  ) {
    return overlayObservedBranch;
  }

  if (
    overlayObservedBranch &&
    hasHandoffWorkspace(params.overlay?.extraLinkedDirectories ?? [])
  ) {
    return overlayObservedBranch;
  }

  return params.thread.gitBranch;
}

function resolveNavigationObservedBranch(params: {
  overlay?: ThreadOverlayState;
  thread: AppServerThreadSummary;
}): string | undefined {
  const overlayBranch = params.overlay?.gitBranch?.trim();
  const overlayObservedBranch = params.overlay?.observedGitBranch?.trim();

  if (overlayBranch && overlayObservedBranch) {
    return overlayObservedBranch;
  }

  return params.thread.observedGitBranch ?? params.overlay?.observedGitBranch;
}

function resolveNavigationExecutionMode(params: {
  overlay?: ThreadOverlayState;
  thread: AppServerThreadSummary;
}): NavigationThreadSummary["executionMode"] {
  if (params.thread.source === "claude") {
    return params.thread.executionMode ?? params.overlay?.executionMode ?? "default";
  }
  if (isAcpBackendId(params.thread.source)) {
    const overlayIsAtLeastAsFresh =
      params.overlay?.executionModeUpdatedAt !== undefined
      && (
        params.thread.updatedAt === undefined
        || params.overlay.executionModeUpdatedAt >= params.thread.updatedAt
      );
    return (
      (overlayIsAtLeastAsFresh ? params.overlay?.executionMode : undefined)
      ?? params.thread.executionMode
      ?? params.overlay?.executionMode
      ?? "default"
    );
  }

  return (
    params.overlay?.executionMode
    ?? params.thread.executionMode
    ?? "default"
  );
}

function resolveNavigationParentThread(params: {
  overlay?: ThreadOverlayState;
  overlayByThreadKey: Record<string, ThreadOverlayState | undefined>;
  source: AppServerThreadSummary["source"];
  threadId: string;
}): Pick<
  NavigationThreadSummary,
  "parentThreadBackend" | "parentThreadId" | "parentThreadInstanceId"
> {
  const directParentThreadId = params.overlay?.parentThreadId?.trim();
  if (!directParentThreadId) {
    return {};
  }

  let parentThreadId = directParentThreadId;
  const directParentThreadBackend = params.overlay?.parentThreadBackend;
  const directParentThreadInstanceId = params.overlay?.parentThreadInstanceId;
  let parentThreadBackend = directParentThreadBackend ?? params.source;
  const seen = new Set([buildThreadIdentityKey(params.source, params.threadId)]);
  // Overlays are keyed locally. A peer's parent has none here, and a local
  // row that shares its id is a different thread.
  if (directParentThreadInstanceId) {
    return {
      ...(directParentThreadBackend ? { parentThreadBackend: directParentThreadBackend } : {}),
      parentThreadInstanceId: directParentThreadInstanceId,
      parentThreadId: directParentThreadId,
    };
  }
  let parentKey = buildThreadIdentityKey(parentThreadBackend, parentThreadId);
  while (!seen.has(parentKey)) {
    seen.add(parentKey);
    const parentOverlay =
      params.overlayByThreadKey[parentKey];
    const nextParentThreadId = parentOverlay?.parentThreadId?.trim();
    // Stop at the last local ancestor. Walking on to its peer parent would
    // drop that parent's owner and name a local thread that does not exist.
    if (!nextParentThreadId || parentOverlay?.parentThreadInstanceId) {
      // A legacy overlay without a backend still names the ancestor's
      // backend once the walk has crossed onto another provider.
      return {
        ...(directParentThreadBackend || parentThreadBackend !== params.source
          ? { parentThreadBackend }
          : {}),
        parentThreadId,
      };
    }
    parentThreadId = nextParentThreadId;
    parentThreadBackend =
      parentOverlay?.parentThreadBackend ?? parentThreadBackend;
    parentKey = buildThreadIdentityKey(parentThreadBackend, parentThreadId);
  }

  return {
    ...(directParentThreadBackend
      ? { parentThreadBackend: directParentThreadBackend }
      : {}),
    ...(directParentThreadInstanceId
      ? { parentThreadInstanceId: directParentThreadInstanceId }
      : {}),
    parentThreadId: directParentThreadId,
  };
}

/** Provider fields admitted by the compact owner navigation index. */
export function compactNavigationProviderRow(thread: AppServerThreadSummary): AppServerThreadSummary {
  return {
    id: thread.id, source: thread.source, title: thread.title, titleSource: thread.titleSource,
    threadStatus: thread.threadStatus, projectKey: thread.projectKey, createdAt: thread.createdAt,
    updatedAt: thread.updatedAt, archivedAt: thread.archivedAt, linkedDirectories: thread.linkedDirectories,
    gitBranch: thread.gitBranch, gitOriginUrl: thread.gitOriginUrl, observedGitBranch: thread.observedGitBranch,
    gitWorkingState: thread.gitWorkingState, executionMode: thread.executionMode, model: thread.model,
    serviceTier: thread.serviceTier, reasoningEffort: thread.reasoningEffort, fastMode: thread.fastMode,
    cyberAccessProgram: thread.cyberAccessProgram,
    workspaceHandoff: thread.workspaceHandoff, codexNativeSubAgent: thread.codexNativeSubAgent,
    ...(thread.contextWindow ? { contextWindow: thread.contextWindow } : {}),
  };
}

export function materializeNavigationThreads(params: {
  firstSnapshot: boolean;
  now?: number;
  /** Bounded owner navigation keeps the actual tree. Legacy trays use the local root. */
  parentResolution?: "immediate";
  overlayByThreadKey: Record<string, ThreadOverlayState | undefined>;
  /**
   * Active messaging bindings per thread, keyed by thread identity key.
   * Sourced from the desktop's messaging store (sqlite). When omitted,
   * threads have no `messagingBindings` field — non-desktop callers
   * (tests, server-side use) don't need to wire it.
   */
  messagingBindingsByThreadKey?: Record<string, MessagingThreadBindingSummary[] | undefined>;
  automationsByThreadKey?: Record<string, AutomationThreadSummary | undefined>;
  previousKnownThreadKeys: string[] | ReadonlySet<string>;
  threads: AppServerThreadSummaryWithEnvironmentOptions[];
  workspaceRoots?: string[];
}): NavigationThreadSummary[] {
  const previousKnownThreadKeys = Array.isArray(params.previousKnownThreadKeys) ? new Set(params.previousKnownThreadKeys) : params.previousKnownThreadKeys;
  const workspaceRoots = params.workspaceRoots?.map((root) => canonicalizeNavigationPath(root.trim()));

  return params.threads.map((thread) => {
    const threadKey = buildThreadIdentityKey(thread.source, thread.id);
    const overlay = params.overlayByThreadKey[threadKey];
    const linkedDirectories = mergeThreadLinkedDirectories([
      ...thread.linkedDirectories,
      ...(overlay?.extraLinkedDirectories ?? []),
    ]).map((directory) => {
      if (directory.kind !== "local" || !workspaceRoots?.length) return directory;
      const scratchWorkspaceRoot = findConfiguredScratchProjectsRoot(directory.path, workspaceRoots);
      return scratchWorkspaceRoot && workspaceRoots.includes(scratchWorkspaceRoot)
        ? { ...directory, scratchWorkspaceRoot } : directory;
    });
    const gitBranch = resolveNavigationGitBranch({ overlay, thread });
    const observedGitBranch = resolveNavigationObservedBranch({ overlay, thread });
    const parentThread = params.parentResolution === "immediate"
      ? { parentThreadId: overlay?.parentThreadId, parentThreadBackend: overlay?.parentThreadBackend,
          parentThreadInstanceId: overlay?.parentThreadInstanceId }
      : resolveNavigationParentThread({
          overlay,
          overlayByThreadKey: params.overlayByThreadKey,
          source: thread.source,
          threadId: thread.id,
        });
    const messagingBindings = params.messagingBindingsByThreadKey?.[threadKey];
    const automationSummary = params.automationsByThreadKey?.[threadKey];

    return {
      ...thread,
      agent: overlay?.agent,
      agentChange: summarizeThreadAgentChange(overlay?.queuedAgentChange),
      gitBranch,
      observedGitBranch,
      retainedBranchDriftPairs: overlay?.retainedBranchDriftPairs,
      executionMode: resolveNavigationExecutionMode({ overlay, thread }),
      queuedExecutionMode: overlay?.queuedExecutionMode,
      queuedNativeMode: overlay?.queuedNativeMode,
      queuedExecutionModeAt: overlay?.queuedExecutionModeAt,
      permissionTransitionLog: overlay?.permissionTransitionLog,
      messagingBindingTransitionLog: overlay?.messagingBindingTransitionLog,
      turnFailureLog: overlay?.turnFailureLog,
      questionnaireActivityLog: overlay?.questionnaireActivityLog,
      rewindLog: overlay?.rewindLog,
      launchedThreadLog: overlay?.launchedThreadLog,
      model: overlay?.model ?? thread.model,
      reasoningEffort: overlay?.reasoningEffort ?? thread.reasoningEffort,
      modelMigrationRevision: overlay?.modelMigrationRevision,
      modelSettingsManuallyUpdatedAt:
        overlay?.modelSettingsManuallyUpdatedAt,
      ...(overlay?.threadSpendAlertPending
        ? { threadSpendAlertPending: overlay.threadSpendAlertPending }
        : {}),
      serviceTier: overlay?.serviceTier ?? thread.serviceTier,
      fastMode: overlay?.fastMode ?? thread.fastMode,
      cyberAccessProgram: threadCyberProgram(overlay, thread),
      tokenMiserEnabled: overlay?.tokenMiserEnabled,
      codexSkillProfile: overlay?.codexSkillProfile,
      monitorJobSuggestionsEnabled: overlay?.monitorJobSuggestionsEnabled,
      jobMonitorCreationEnabled: thread.source === "codex" || thread.source === "claude" || thread.jobMonitorCreationControl
        || (isAcpBackendId(thread.source) && overlay?.jobMonitorCreationEnabled === false)
        ? overlay?.jobMonitorCreationEnabled : undefined,
      prAutoDispatchEnabled: overlay?.prAutoDispatchEnabled ?? false,
      prAutoDispatchPending: overlay?.prAutoDispatchPending,
      codexEnvironmentRuntime:
        overlay?.codexEnvironmentRuntime ?? thread.codexEnvironmentRuntime,
      codexEnvironmentOptions: thread.codexEnvironmentOptions,
      linkedDirectories,
      worktreeSnapshots: overlay?.worktreeSnapshots ?? thread.worktreeSnapshots ?? [],
      reactions: overlay?.reactions ?? [],
      lock: overlay?.lock,
      ...(isThreadCheckoutHibernated({ linkedDirectories, worktreeSnapshots: overlay?.worktreeSnapshots ?? thread.worktreeSnapshots,
        archivedAt: thread.archivedAt }) ? { checkoutHibernated: true } : {}),
      ...(overlay?.keepCheckoutAwake ? { keepCheckoutAwake: true } : {}),
      scheduledStart: overlay?.scheduledStart,
      pinnedRank: overlay?.pinnedRank,
      ...(overlay?.settledAt !== undefined ? { settledAt: overlay.settledAt } : {}),
      ...(overlay?.snoozedUntil !== undefined ? { snoozedUntil: overlay.snoozedUntil } : {}),
      ...(overlay?.snoozedAt !== undefined ? { snoozedAt: overlay.snoozedAt } : {}),
      ...(() => {
        const latestFailureAt = overlay?.lastTurnFailedAt
          ?? overlay?.turnFailureLog?.reduce((max, entry) => Math.max(max, entry.occurredAt), 0);
        return latestFailureAt ? { lastTurnFailedAt: latestFailureAt } : {};
      })(),
      ...parentThread,
      forkSourceThreadId: overlay?.forkSourceThreadId,
      subthreadOrder: overlay?.subthreadOrder,
      subthreadsCollapsed: overlay?.subthreadsCollapsed,
      prs: overlay?.prs ?? [],
      messagingBindings: messagingBindings && messagingBindings.length > 0
        ? messagingBindings
        : undefined,
      automationSummary,
      inbox: deriveInboxState({
        firstSnapshot: params.firstSnapshot,
        isNewThread: !previousKnownThreadKeys.has(threadKey),
        now: params.now,
        overlay,
        thread,
      }),
    };
  });
}

export function buildNavigationSnapshot(params: {
  backend: AppServerBackendScope;
  fetchedAt: number;
  firstSnapshot: boolean;
  now?: number;
  gitStatusByDirectoryKey?: Record<string, NavigationDirectoryGitStatus | undefined>;
  launchpadDefaults?: NavigationLaunchpadDefaults;
  launchpadsByKey?: Record<string, DirectoryLaunchpadOverlayState | undefined>;
  /**
   * Per-directory pin and display preferences — see
   * `buildDirectorySummaries` for the contract. Plumbed through here
   * so the caller (SqliteOverlayStore.reconcileNavigationSnapshot)
   * doesn't have to call the builder twice.
   */
  directoryOverlayByKey?: Record<string, DirectoryOverlayState | undefined>;
  checkoutGroups?: readonly ProjectCheckoutGroup[];
  pathRedirects?: readonly ProjectPathRedirect[];
  messagingBindingsByThreadKey?: Record<string, MessagingThreadBindingSummary[] | undefined>;
  automationsByThreadKey?: Record<string, AutomationThreadSummary | undefined>;
  overlayByThreadKey: Record<string, ThreadOverlayState | undefined>;
  previousKnownThreadKeys: string[];
  threads: AppServerThreadSummaryWithEnvironmentOptions[];
  unchanged: boolean;
  workspaceRoots?: string[];
}): NavigationSnapshot {
  const threads = materializeNavigationThreads({
    firstSnapshot: params.firstSnapshot,
    now: params.now,
    overlayByThreadKey: params.overlayByThreadKey,
    messagingBindingsByThreadKey: params.messagingBindingsByThreadKey,
    automationsByThreadKey: params.automationsByThreadKey,
    previousKnownThreadKeys: params.previousKnownThreadKeys,
    threads: params.threads,
    workspaceRoots: params.workspaceRoots,
  });

  return {
    backend: params.backend,
    fetchedAt: params.fetchedAt,
    unchanged: params.unchanged,
    threads,
    inboxThreadKeys: rankInboxThreadKeys(threads),
    directories: buildDirectorySummaries({
      threads,
      launchpadsByKey: params.launchpadsByKey,
      gitStatusByKey: params.gitStatusByDirectoryKey,
      directoryOverlayByKey: params.directoryOverlayByKey,
      checkoutGroups: params.checkoutGroups,
      pathRedirects: params.pathRedirects,
      workspaceRoots: params.workspaceRoots,
    }),
    launchpadDefaults: params.launchpadDefaults ?? {
      backend: "codex",
      executionMode: "auto",
    },
  };
}

export function serializeNavigationSnapshotForHash(params: {
  backend: AppServerBackendScope;
  directories?: NavigationSnapshot["directories"];
  launchpadDefaults?: NavigationLaunchpadDefaults;
  threads: NavigationThreadSummary[];
}): string {
  return JSON.stringify({
    backend: params.backend,
    threads: params.threads.map((thread) => ({
      source: thread.source,
      id: thread.id,
      title: thread.title,
      titleSource: thread.titleSource,
      agentChange: thread.agentChange,
      agent: thread.agent
        ? {
            name: thread.agent.name,
            instructions: thread.agent.instructions ?? null,
            instructionLineCount: thread.agent.instructionLineCount,
            instructionsTooLong: thread.agent.instructionsTooLong,
            updatedAt: thread.agent.updatedAt,
          }
        : null,
      summary: thread.summary ?? null,
      projectKey: thread.projectKey ?? null,
      updatedAt: thread.updatedAt ?? null,
      gitBranch: thread.gitBranch ?? null,
      gitOriginUrl: thread.gitOriginUrl ?? null,
      primaryGitRepository: thread.primaryGitRepository ?? null,
      observedGitBranch: thread.observedGitBranch ?? null,
      retainedBranchDriftPairs: (thread.retainedBranchDriftPairs ?? []).map((pair) => ({
        expectedBranch: pair.expectedBranch,
        observedBranch: pair.observedBranch,
        retainedAt: pair.retainedAt,
      })),
      subAgents: (thread.subAgents ?? []).map((subAgent) => ({
        monitorId: subAgent.monitorId,
        task: subAgent.task,
        status: subAgent.status,
        backend: subAgent.backend ?? null,
        agentName: subAgent.agentName ?? null,
        createdAt: subAgent.createdAt,
        updatedAt: subAgent.updatedAt,
        preferredModel: subAgent.preferredModel ?? null,
        preferredReasoningEffort: subAgent.preferredReasoningEffort ?? null,
        preferredFastMode: subAgent.preferredFastMode ?? null,
        monitorThreadId: subAgent.monitorThreadId ?? null,
        monitorTurnId: subAgent.monitorTurnId ?? null,
        lastMessage: subAgent.lastMessage ?? null,
        outcome: subAgent.outcome ?? null,
        completedAt: subAgent.completedAt ?? null,
        completionSource: subAgent.completionSource ?? null,
        monitorUsage: subAgent.monitorUsage ?? null,
        pollIntervalSeconds: subAgent.pollIntervalSeconds ?? null,
        heartbeatIntervalSeconds: subAgent.heartbeatIntervalSeconds ?? null,
        startupTimeoutSeconds: subAgent.startupTimeoutSeconds ?? null,
      })),
      codexNativeSubAgents: (thread.codexNativeSubAgents ?? []).map((subAgent) => ({
        threadId: subAgent.threadId,
        title: subAgent.title,
        createdAt: subAgent.createdAt ?? null,
        updatedAt: subAgent.updatedAt ?? null,
        threadStatus: subAgent.threadStatus ?? null,
        depth: subAgent.depth ?? null,
        agentNickname: subAgent.agentNickname ?? null,
        agentRole: subAgent.agentRole ?? null,
      })),
      executionMode: thread.executionMode ?? "default",
      queuedExecutionMode: thread.queuedExecutionMode ?? null,
      ...(thread.queuedNativeMode !== undefined ? { queuedNativeMode: thread.queuedNativeMode } : {}),
      queuedExecutionModeAt: thread.queuedExecutionModeAt ?? null,
      permissionTransitionLog: (thread.permissionTransitionLog ?? []).map(
        (entry) => ({
          id: entry.id,
          fromExecutionMode: entry.fromExecutionMode,
          toExecutionMode: entry.toExecutionMode,
          status: entry.status,
          occurredAt: entry.occurredAt,
          queueId: entry.queueId ?? null,
          note: entry.note ?? null,
        }),
      ),
      messagingBindingTransitionLog: (
        thread.messagingBindingTransitionLog ?? []
      ).map((entry) => ({
        id: entry.id,
        action: entry.action,
        bindingId: entry.bindingId,
        platform: entry.platform,
        conversationKind: entry.conversationKind ?? null,
        conversationTitle: entry.conversationTitle ?? null,
        parentTitle: entry.parentTitle ?? null,
        ancestorTitle: entry.ancestorTitle ?? null,
        occurredAt: entry.occurredAt,
      })),
      turnFailureLog: (thread.turnFailureLog ?? []).map((entry) => ({
        id: entry.id,
        turnId: entry.turnId,
        error: entry.error,
        occurredAt: entry.occurredAt,
        codexInvalidIdRecovery: entry.codexInvalidIdRecovery
          ? {
              attemptId: entry.codexInvalidIdRecovery.attemptId,
              attemptedAt: entry.codexInvalidIdRecovery.attemptedAt,
              repairedAt: entry.codexInvalidIdRecovery.repairedAt ?? null,
              retrySubmittedAt:
                entry.codexInvalidIdRecovery.retrySubmittedAt ?? null,
              retryTurnId: entry.codexInvalidIdRecovery.retryTurnId ?? null,
              failedAt: entry.codexInvalidIdRecovery.failedAt ?? null,
              failure: entry.codexInvalidIdRecovery.failure ?? null,
              backupPath: entry.codexInvalidIdRecovery.backupPath ?? null,
              removedMessageIdCount:
                entry.codexInvalidIdRecovery.removedMessageIdCount ?? null,
            }
          : null,
      })),
      questionnaireActivityLog: (thread.questionnaireActivityLog ?? []).map(
        (entry) => ({
          id: entry.id,
          requestId: entry.requestId,
          threadId: entry.threadId,
          turnId: entry.turnId ?? null,
          itemId: entry.itemId ?? null,
          status: entry.status,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          questions: entry.questions.map((question) => ({
            id: question.id,
            header: question.header,
            question: question.question,
            isOther: question.isOther,
            isSecret: question.isSecret ?? null,
            options: (question.options ?? []).map((option) => ({
              label: option.label,
              description: option.description ?? null,
            })),
          })),
          answers: Object.fromEntries(
            Object.entries(entry.answers ?? {}).map(([questionId, answer]) => [
              questionId,
              answer
                ? {
                    answers: answer.answers,
                  }
                : null,
            ]),
          ),
        }),
      ),
      rewindLog: (thread.rewindLog ?? []).map((entry) => ({
        id: entry.id,
        occurredAt: entry.occurredAt,
        removedTurnCount: entry.removedTurnCount ?? null,
        restoredFileCount: entry.restoredFileCount ?? null,
        undoable: entry.undoable ?? null,
        undoneAt: entry.undoneAt ?? null,
      })),
      launchedThreadLog: (thread.launchedThreadLog ?? []).map((entry) => ({
        id: entry.id,
        source: entry.source,
        occurredAt: entry.occurredAt,
        title: entry.title,
        detail: entry.detail ?? null,
        projectLabel: entry.projectLabel ?? null,
        steps: entry.steps ?? null,
        startedThread: {
          backend: entry.startedThread.backend,
          threadId: entry.startedThread.threadId,
          instanceId: entry.startedThread.instanceId ?? null,
          instanceLabel: entry.startedThread.instanceLabel ?? null,
          setupFailure: entry.startedThread.setupFailure ?? null,
        },
        seedMode: entry.seedMode ?? null,
        groupingMode: entry.groupingMode ?? null,
        workspaceMode: entry.workspaceMode ?? null,
        turnStartFailure: entry.turnStartFailure ?? null,
        todoId: entry.todoId ?? null,
      })),
      model: thread.model ?? null,
      reasoningEffort: thread.reasoningEffort ?? null,
      serviceTier: thread.serviceTier ?? null,
      fastMode: thread.fastMode ?? null,
      cyberAccessProgram: thread.cyberAccessProgram ?? null,
      tokenMiserEnabled: thread.tokenMiserEnabled ?? null,
      monitorJobSuggestionsEnabled: thread.monitorJobSuggestionsEnabled ?? null,
      jobMonitorCreationEnabled: thread.jobMonitorCreationEnabled ?? null,
      jobMonitorCreationControl: thread.jobMonitorCreationControl ?? null,
      scheduledStart: thread.scheduledStart
        ? {
            actionId: thread.scheduledStart.actionId,
            scheduledFor: thread.scheduledStart.scheduledFor,
            state: thread.scheduledStart.state,
          }
        : null,
      prAutoDispatchEnabled: thread.prAutoDispatchEnabled ?? false,
      prAutoDispatchPending: thread.prAutoDispatchPending
        ? {
            fingerprint: thread.prAutoDispatchPending.fingerprint,
            scheduledAt: thread.prAutoDispatchPending.scheduledAt,
          }
        : null,
      codexEnvironmentRuntime: thread.codexEnvironmentRuntime
        ? {
            environmentId: thread.codexEnvironmentRuntime.environmentId,
            environmentName: thread.codexEnvironmentRuntime.environmentName,
            executionTarget: thread.codexEnvironmentRuntime.executionTarget,
            selectedActionIdByEnvironmentId:
              thread.codexEnvironmentRuntime.selectedActionIdByEnvironmentId ?? null,
            cwd: thread.codexEnvironmentRuntime.cwd ?? null,
            setupStatus: thread.codexEnvironmentRuntime.setupStatus ?? null,
            setupCommand: thread.codexEnvironmentRuntime.setupCommand ?? null,
            setupOutput: thread.codexEnvironmentRuntime.setupOutput ?? null,
            setupExitCode: thread.codexEnvironmentRuntime.setupExitCode ?? null,
            setupDurationMs: thread.codexEnvironmentRuntime.setupDurationMs ?? null,
            setupStartedAt: thread.codexEnvironmentRuntime.setupStartedAt ?? null,
            setupFinishedAt: thread.codexEnvironmentRuntime.setupFinishedAt ?? null,
            setupFailureAcknowledgedAt:
              thread.codexEnvironmentRuntime.setupFailureAcknowledgedAt ?? null,
            actions: (thread.codexEnvironmentRuntime.actions ?? []).map(
              (action) => ({
                id: action.id,
                name: action.name,
                icon: action.icon ?? null,
                command: action.command,
              }),
            ),
            actionId: thread.codexEnvironmentRuntime.actionId ?? null,
            actionName: thread.codexEnvironmentRuntime.actionName ?? null,
            actionCommand: thread.codexEnvironmentRuntime.actionCommand ?? null,
            actionStatus: thread.codexEnvironmentRuntime.actionStatus ?? null,
            actionPid: thread.codexEnvironmentRuntime.actionPid ?? null,
            // Multi-instance env-action runs (PR #505). Each run's
            // identity + lifecycle fields contribute to the hash so the
            // navigation snapshot invalidates when any run starts, gets
            // a new output snapshot, or exits.
            actionRuns: (thread.codexEnvironmentRuntime.actionRuns ?? []).map(
              (run) => ({
                runId: run.runId,
                actionId: run.actionId,
                actionName: run.actionName,
                command: run.command,
                status: run.status,
                pid: run.pid ?? null,
                startedAt: run.startedAt,
                exitedAt: run.exitedAt ?? null,
                exitCode: run.exitCode ?? null,
                exitSignal: run.exitSignal ?? null,
                durationMs: run.durationMs ?? null,
                // Hash the output's length only — the actual bytes can
                // be megabytes and hashing them on every snapshot would
                // be wasteful. Length still flips the hash on each new
                // chunk's overlay write so live-output renders refresh.
                outputLength: run.output?.length ?? 0,
              }),
            ),
            sourcePath: thread.codexEnvironmentRuntime.sourcePath ?? null,
          }
        : null,
      codexEnvironmentOptions: (thread.codexEnvironmentOptions ?? []).map(
        (environment) => ({
          id: environment.id,
          name: environment.name,
          sourcePath: environment.sourcePath,
          setupScript: environment.setupScript ?? null,
          cleanupScript: environment.cleanupScript ?? null,
          actions: environment.actions.map((action) => ({
            id: action.id,
            name: action.name,
            icon: action.icon ?? null,
            command: action.command,
          })),
        }),
      ),
      linkedDirectories: thread.linkedDirectories.map((directory) => ({
        id: directory.id,
        gitBranch: directory.gitBranch ?? null,
        kind: directory.kind,
        path: directory.path,
        worktreePath: directory.worktreePath ?? null,
        worktreeOwnership: directory.worktreeOwnership ?? null,
        ...(directory.scratchWorkspaceRoot ? { scratchWorkspaceRoot: directory.scratchWorkspaceRoot } : {}),
      })),
      worktreeSnapshots: (thread.worktreeSnapshots ?? []).map((snapshot) => ({
        id: snapshot.id,
        worktreePath: snapshot.worktreePath,
        repositoryPath: snapshot.repositoryPath,
        snapshotRef: snapshot.snapshotRef,
        snapshotCommit: snapshot.snapshotCommit,
        state: snapshot.state,
        archivedAt: snapshot.archivedAt ?? null,
        restoredAt: snapshot.restoredAt ?? null,
        unavailableReason: snapshot.unavailableReason ?? null,
      })),
      inbox: {
        inInbox: thread.inbox.inInbox,
        reason: thread.inbox.reason ?? null,
        lastSeenUpdatedAt: thread.inbox.lastSeenUpdatedAt ?? null,
      },
      reactions: thread.reactions ?? [],
      lock: thread.lock ?? null,
      keepCheckoutAwake: thread.keepCheckoutAwake ?? false,
      pinnedRank: thread.pinnedRank ?? null,
      settledAt: thread.settledAt ?? null,
      snoozedUntil: thread.snoozedUntil ?? null,
      snoozedAt: thread.snoozedAt ?? null,
      parentThreadId: thread.parentThreadId ?? null,
      parentThreadBackend: thread.parentThreadBackend ?? null,
      parentThreadInstanceId: thread.parentThreadInstanceId ?? null,
      forkSourceThreadId: thread.forkSourceThreadId ?? null,
      subthreadOrder: thread.subthreadOrder ?? [],
      subthreadsCollapsed: thread.subthreadsCollapsed ?? null,
      // Include prs in the hash so refreshThreadPullRequests writes to
      // the overlay actually propagate to the renderer. Without this,
      // the next snapshot tick computes an identical hash, gets marked
      // unchanged, and the renderer keeps the stale empty thread.prs.
      prs: (thread.prs ?? []).map((pr) => ({
        provider: pr.provider,
        number: pr.number,
        org: pr.org,
        repo: pr.repo,
        title: pr.title ?? null,
        labels: pr.labels ?? null,
        autoFixOff: pr.autoFixOff ?? null,
        additions: pr.additions ?? null,
        deletions: pr.deletions ?? null,
        changedFiles: pr.changedFiles ?? null,
        commitCount: pr.commitCount ?? null,
        createdAt: pr.createdAt ?? null,
        mergedAt: pr.mergedAt ?? null,
        closedAt: pr.closedAt ?? null,
        state: pr.state,
        checkState: pr.checkState ?? null,
        checksStillRunning: pr.checksStillRunning ?? null,
        lifecycleState: pr.lifecycleState ?? null,
        reviewState: pr.reviewState ?? null,
        mergeState: pr.mergeState ?? null,
        mergeQueue: pr.mergeQueue ?? null,
        allowedMergeMethods: pr.allowedMergeMethods ?? null,
        viewerCanMerge: pr.viewerCanMerge ?? null,
        mergeProtectionBlocked: pr.mergeProtectionBlocked ?? null,
        viewerCanMergeAsAdmin: pr.viewerCanMergeAsAdmin ?? null,
        githubStack: pr.githubStack ?? null,
        url: pr.url,
      })),
      // Include the breadcrumb fields (parentTitle / ancestorTitle) in
      // the hash so the controller's `refreshBindingFromInbound`
      // self-heal — which fills these in lazily when the first inbound
      // event after a bind carries fresher ancestry — actually
      // propagates to the renderer. Without them the next snapshot tick
      // computes an identical hash, marks it unchanged, and the chip
      // tooltip stays on the stale value (issue #191).
      messagingBindings: (thread.messagingBindings ?? []).map((binding) => ({
        bindingId: binding.bindingId,
        platform: binding.platform,
        conversationTitle: binding.conversationTitle ?? null,
        parentTitle: binding.parentTitle ?? null,
        ancestorTitle: binding.ancestorTitle ?? null,
      })),
      automationSummary: thread.automationSummary
        ? {
            totalCount: thread.automationSummary.totalCount,
            enabledCount: thread.automationSummary.enabledCount,
            pausedCount: thread.automationSummary.pausedCount,
            nextRunAt: thread.automationSummary.nextRunAt ?? null,
            lastRunAt: thread.automationSummary.lastRunAt ?? null,
            pendingRunCount: thread.automationSummary.pendingRunCount,
            coalescedWindowCount: thread.automationSummary.coalescedWindowCount,
            skippedSinceLastCompletedCount:
              thread.automationSummary.skippedSinceLastCompletedCount,
            automations: thread.automationSummary.automations.map((automation) => ({
              id: automation.id,
              name: automation.name,
              status: automation.status,
              scheduleSummary: automation.scheduleSummary,
              backlogPolicy: automation.backlogPolicy,
              nextRunAt: automation.nextRunAt ?? null,
              lastRunAt: automation.lastRunAt ?? null,
              lastRunStatus: automation.lastRunStatus ?? null,
              pendingRunCount: automation.pendingRunCount ?? null,
              coalescedWindowCount: automation.coalescedWindowCount ?? null,
              updatedAt: automation.updatedAt,
            })),
          }
        : null,
    })),
    directories: (params.directories ?? []).map((directory) => ({
      key: directory.key,
      kind: directory.kind,
      label: directory.label,
      path: directory.path ?? null,
      threadKeys: directory.threadKeys,
      needsAttentionCount: directory.needsAttentionCount,
      latestUpdatedAt: directory.latestUpdatedAt ?? null,
      // Unit E (plan 2026-05-09-002): directory pinning. Include
      // `pinnedRank` in the hash so pin mutations invalidate the
      // unchanged-snapshot short-circuit. Without this, the renderer
      // never sees the new pin state.
      pinnedRank: directory.pinnedRank ?? null,
      // Sticky Directory-threads disclosure state is persisted in
      // the same overlay and must invalidate the snapshot cache too.
      directoryThreadsCollapsed:
        directory.directoryThreadsCollapsed ?? null,
      settledCollapsed: directory.settledCollapsed ?? null,
      snoozedCollapsed: directory.snoozedCollapsed ?? null,
      // Forge Automation lives in the same overlay; a Save must get past
      // the unchanged-snapshot short-circuit too.
      forgeAutomation: directory.forgeAutomation ?? null,
      launchpad: directory.launchpad
        ? {
            backend: directory.launchpad.backend,
            executionMode: directory.launchpad.executionMode,
            prompt: directory.launchpad.prompt,
            imageAttachments: (directory.launchpad.imageAttachments ?? []).map((attachment) => ({
              id: attachment.id,
              height: attachment.height ?? null,
              name: attachment.name,
              size: attachment.size,
              type: attachment.type,
              url: attachment.url,
              width: attachment.width ?? null,
            })),
            workMode: directory.launchpad.workMode,
            branchName: directory.launchpad.branchName ?? null,
            registeredAt: directory.launchpad.registeredAt ?? null,
            codexEnvironmentId:
              directory.launchpad.codexEnvironmentId ?? null,
            codexEnvironmentExecutionTarget:
              directory.launchpad.codexEnvironmentExecutionTarget ?? null,
            codexEnvironmentActionId:
              directory.launchpad.codexEnvironmentActionId ?? null,
            codexEnvironmentOptions: (
              directory.launchpad.codexEnvironmentOptions ?? []
            ).map((environment) => ({
              id: environment.id,
              name: environment.name,
              sourcePath: environment.sourcePath,
              setupScript: environment.setupScript ?? null,
              cleanupScript: environment.cleanupScript ?? null,
              actions: environment.actions.map((action) => ({
                id: action.id,
                name: action.name,
                icon: action.icon ?? null,
                command: action.command,
              })),
            })),
            settingsTouchedAt: directory.launchpad.settingsTouchedAt ?? null,
            updatedAt: directory.launchpad.updatedAt,
          }
        : null,
      gitStatus: directory.gitStatus
        ? {
            currentBranch: directory.gitStatus.currentBranch ?? null,
            defaultBranch: directory.gitStatus.defaultBranch ?? null,
            upstreamBranch: directory.gitStatus.upstreamBranch ?? null,
            ahead: directory.gitStatus.ahead ?? null,
            behind: directory.gitStatus.behind ?? null,
            branches: directory.gitStatus.branches ?? [],
            handoffBranches: directory.gitStatus.handoffBranches ?? [],
            syncState: directory.gitStatus.syncState ?? null,
          }
        : null,
    })),
    launchpadDefaults: params.launchpadDefaults ?? {
      backend: "codex",
      executionMode: "auto",
    },
  });
}

export function summarizeThreadAgentChange(
  change: ThreadOverlayState["queuedAgentChange"],
): NavigationThreadSummary["agentChange"] {
  return change
    ? {
      enabled: change.agent !== null,
      requestedAt: change.requestedAt,
      ...(change.error ? { error: change.error } : {}),
    }
    : undefined;
}
