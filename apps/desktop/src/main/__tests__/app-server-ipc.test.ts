import { Pwf3CollectionId, WireErrorCode, wireRetryable, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { requestMap, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { unwrapNavigationRead } from "../../shared/navigation-ipc-result";
import fc from "fast-check";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  ArchiveWorktreeRequest,
  ArchiveThreadRequest,
  AppServerBackendKind,
  AppServerListThreadsRequest,
  AppServerReadThreadResponse,
  AppServerNotification,
  AppServerReviewContext,
  AppServerThreadSummary,
  HandoffThreadWorkspaceRequest,
  RenameThreadRequest,
  RestoreWorktreeRequest,
  RestoreThreadRequest,
  ThreadGitWorkingState,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FederationJumpSearchProgress,
  FederationJumpSearchRequest,
  GetNavigationSnapshotRequest,
  MarkThreadSeenRequest,
  NavigationThreadSummary,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationRemoteOwner,
  PrSummary,
  RefreshThreadPullRequestsRequest,
  RefreshThreadPullRequestsResponse,
  SetDirectoryPinRequest,
  ReorderDirectoryPinsRequest,
  SetThreadParentRequest,
} from "@pwragent/shared/contracts/navigation";
import type {
  FederationRemoteTarget,
  FederationCapability,
  FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type { PrActivitySnapshot } from "@pwragent/shared/contracts/pr-activity";
import type {
  PullRequestTerminalDetails,
  ThreadPullRequestWatchEvent,
  PwrAgentThreadInspectionResponse,
  WatchThreadPullRequestToolArgs,
} from "@pwragent/shared/contracts/thread-tools";
import type { ThreadPrWatchesResponse } from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import { buildPullRequestStatusKey, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries, canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { PrStatusObservations } from "../app-server/thread-pull-request-summaries";
import { DEFAULT_PROJECT_FORGE_AUTOMATION } from "@pwragent/shared/project-forge-automation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import {
  getProjectForgeAutomationIndex,
  resetProjectForgeAutomationIndexForTests,
} from "../app-server/project-forge-automation-index";
import type { ThreadSearchService } from "../thread-search/thread-search-service";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import {
  BACKGROUND_WORKTREE_WORKING_STATE_BATCH_SIZE,
  selectStaleWorktreeWorkingStatePaths,
} from "../app-server/thread-working-state-refresh-policy";
import { expectPendingWakeReadBudget } from "./fixtures/pending-wake-read-budget";
import { isolateProcessGitEnvironment } from "./helpers/isolated-git";
import { resolvePwragentRoot } from "../profile";
import type { DirectoryGitStatusEntry } from "../app-server/git-directory-service";

// `resolveScratchProjectsRoots` anchors the first two workspace roots at the
// PwrAgent root, which vitest redirects to a disposable directory; only the
// legacy `.pwragnt` root stays anchored at the real home. Reading the root the
// same way production does keeps these assertions about *which* roots are
// scanned rather than about where the suite happens to be pointed.
const PWRAGENT_ROOT = resolvePwragentRoot();

const mockAppServerLog = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
const backendRegistryLifecycle = vi.hoisted(() => {
  // The registry is built inside its vi.mock factory. `get` reads it here, so
  // the mock's own implementation survives vi.resetAllMocks().
  const lifecycle = {
    existing: true,
    registry: undefined as unknown,
    get: vi.fn((): unknown => lifecycle.registry),
  };
  return lifecycle;
});
const withThreadLifecycleMutation = vi.hoisted(() => vi.fn(
  async (_identity: unknown, work: () => Promise<unknown>) => await work(),
));
/** Restore on open, which the owner runs only for its own threads. */
const wakeHibernatedCheckoutOnOpen = vi.hoisted(() => vi.fn(async (_identity: unknown) => false));
const overlayStoreFixture = vi.hoisted(() => ({ stable: undefined as unknown }));
const watchMergeBuilds = vi.hoisted(() => ({ enabled: false }));
const federationMock = vi.hoisted(() => {
  const remoteBackend = {
    setDirectoryPin: vi.fn(async (request: SetDirectoryPinRequest) => ({ directoryKey: request.directoryKey,
      pinnedRank: request.pinned ? "4096" : undefined })),
    reorderDirectoryPins: vi.fn(async (request: ReorderDirectoryPinsRequest) => ({ pinnedRanks: { [request.move!.key]: "512" } })),
    manageThreadPrWatchesV1: vi.fn(async (): Promise<ThreadPrWatchesResponse> => ({ ok: true, cancelled: true })),
    continueThreadEnvironmentStartup: vi.fn(async (request: { backend: string; threadId: string }) => ({ ...request, turnId: "owner-turn" })),
    acknowledgeThreadEnvironmentFailure: vi.fn(async (request: { backend: string; threadId: string }) => ({ ...request, acknowledged: true })),
    setThreadAgent: vi.fn(),
    setThreadTokenMiser: vi.fn(),
    inspectTokenMiserOutput: vi.fn(async () => ({ available: false })),
    readTranscriptPdfBytes: vi.fn(
      async (
        _request?: { path: string },
        _options?: { signal?: AbortSignal },
      ): Promise<{ data: Uint8Array }> => ({ data: new Uint8Array([37, 80, 68, 70, 45]) }),
    ),
    readThread: vi.fn(),
    readThreadFamilyPricing: vi.fn(),
    archiveThread: vi.fn(async (request: ArchiveThreadRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      archivedAt: 6_000,
      cleanup: [],
    })),
    markThreadSeen: vi.fn(async (request: MarkThreadSeenRequest) => ({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      seenAt: request.seenAt ?? 6_000,
      seenUpdatedAt: request.seenUpdatedAt,
    })),
    setThreadReaction: vi.fn(async (request: {
      backend?: "codex" | "acp:grok";
      threadId: string;
    }) => ({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      reactions: ["✋", "👀"],
    })),
    setThreadParent: vi.fn(async (request: SetThreadParentRequest) => ({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      parentThreadId: request.parentThreadId ?? undefined,
      parentThreadBackend: request.parentThreadBackend ?? undefined,
      parentThreadInstanceId: request.parentThreadInstanceId ?? undefined,
    })),
    protocolEngine() { return this; },
    renameThread: vi.fn(async (request: RenameThreadRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      renamedAt: 6_000,
    })),
    refreshThreadPullRequests: vi.fn(async (request: RefreshThreadPullRequestsRequest) => ({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      provider: request.provider ?? "github.com",
      ghAvailable: true,
      prs: [],
    })),
    refreshDirectoryGitStatuses: vi.fn(async () => ({ scheduledCount: 1 })),
    refreshThreadGitWorkingState: vi.fn(async () => ({ scheduled: true })),
    ensureDirectoryLaunchpad: vi.fn(),
    listBackends: vi.fn(),
    listRecentFileReferences: vi.fn(async () => ({
      files: [] as Array<{ label: string; path: string }>,
    })),
    recordRecentFileReferences: vi.fn(async () => undefined),
    attachDirectoryToThread: vi.fn(),
    detachDirectoryFromThread: vi.fn(),
    listWorktreeUnpublishedCommits: vi.fn(async () => ({
      commits: [],
      totalCommits: 0,
      truncated: false,
      maxCommits: 20,
      maxFilesPerCommit: 50,
    })),
    getWorktreeUnpublishedCommitDiff: vi.fn(async () => ({})),
  };
  let nextThreadNameObservation = 0;
  const remoteThreadSummaries = {
    resolvePinnedThreads: vi.fn(
      async (): Promise<{
        threads: unknown[];
        refreshed: unknown[];
        archived: unknown[];
      }> => ({
        threads: [],
        refreshed: [],
        archived: [],
      }),
    ),
    searchForJump: vi.fn(
      async (
        _request: FederationJumpSearchRequest,
        _onProgress?: (progress: FederationJumpSearchProgress) => void,
      ) => ({ results: [] }),
    ),
    threadFromPeer: vi.fn(async (): Promise<unknown> => undefined),
    resolveWatchedThreads: vi.fn((_refs: unknown[]): unknown[] => []),
    rememberThreadNames: vi.fn(),
    reserveThreadNameObservation: vi.fn(() => (nextThreadNameObservation += 1)),
    invalidate: vi.fn(),
  };
  return {
    remoteBackend,
    remoteThreadSummaries,
    runtime: {
      readPwf3Collection: vi.fn(),
      connectedPeerTargets: vi.fn((): Array<{
        target: { scope: "remote"; instanceId: string };
        label: string;
        capabilities: string[];
      }> => []),
      health: vi.fn(async () => ({ instanceId: "pwr_local" })),
      knownLocalInstanceId: vi.fn(() => "pwr_local"),
      searchThreadContent: vi.fn<DesktopFederationRuntime["searchThreadContent"]>(),
      hydrateThreadMessageOrigins: vi.fn(async (response) => response),
      remoteBackend: vi.fn(() => remoteBackend),
      remoteTargetSupportsCapability: vi.fn(() => true),
      connectedOwnerGrants: vi.fn<DesktopFederationRuntime["connectedOwnerGrants"]>(),
      setEventSubscriptions: vi.fn(),
      remoteNavigationSnapshot: vi.fn(),
      remoteNavigationQueryPage: vi.fn(),
      // The owner's page as it arrived. Tests supply it through
      // `remoteNavigationQueryPage`, which the service no longer calls.
      remoteNavigationReader: (target: FederationRemoteTarget, _request: unknown, options: unknown) => (page: unknown) =>
        (federationMock.runtime.remoteNavigationQueryPage as (...sent: unknown[]) => unknown)(target, page, options),
      remoteNavigationOwner: vi.fn((target: FederationRemoteTarget): NavigationRemoteOwner =>
        ({ instanceId: target.instanceId, instanceLabel: target.instanceId })),
      remoteMarkNavigationDirectorySeen: vi.fn(),
      navigationActionOwnerLabel: vi.fn(),
      stampRemoteNavigationQueryPage: vi.fn((_target: FederationRemoteTarget, page: NavigationQueryPage) => page),
      remoteNavigationSelectedDetail: vi.fn(),
      remoteNavigationQueueProjection: vi.fn(),
      onRemoteBackendEvent: vi.fn(() => () => {}),
      onPeerStatusChanged: vi.fn(() => () => {}),
      setFactoryPeerHandler: vi.fn(),
      factoryRevision: vi.fn(),
      remoteThreadSummaries: vi.fn(() => remoteThreadSummaries),
      ungroupRemoteChildrenOfArchivedThread: vi.fn(async () => undefined),
    },
  };
});

const prAutoDispatchBudgetStatusSend = vi.hoisted(() => vi.fn());

const prAutomationSettings = vi.hoisted(() => {
  const state = {
    backgroundPrPollingEnabled: true,
    budgetPaused: false,
    budgetPausedAt: 1_000,
    pauseWhenBudgetEmpty: true,
    prAutoDispatchAllowed: true,
    budgetCapacity: 30,
    budgetRefillPerMinute: 1,
  };
  const configDomainListeners = new Set<() => void>();
  const read = vi.fn(() => ({
    backgroundPrPolling: state.backgroundPrPollingEnabled,
    prAutoDispatchAllowed: state.prAutoDispatchAllowed,
    prAutoDispatchBudgetCapacity: state.budgetCapacity,
    prAutoDispatchBudgetRefillPerMinute: state.budgetRefillPerMinute,
    pausePrAutoDispatchWhenBudgetEmpty: state.pauseWhenBudgetEmpty,
  }));
  return {
    state,
    read,
    subscribe: vi.fn((_domains: readonly string[], listener: () => void) => {
      configDomainListeners.add(listener);
      return () => configDomainListeners.delete(listener);
    }),
    emitConfigWritten: () => {
      for (const listener of configDomainListeners) {
        listener();
      }
    },
    resetConfigWrittenListeners: () => configDomainListeners.clear(),
    readSettings: vi.fn(async () => ({
      git: {
        backgroundPrPolling: {
          value: state.backgroundPrPollingEnabled,
        },
        prAutoDispatchAllowed: {
          value: state.prAutoDispatchAllowed,
        },
        prAutoDispatchBudgetCapacity: {
          value: state.budgetCapacity,
        },
        prAutoDispatchBudgetRefillPerMinute: {
          value: state.budgetRefillPerMinute,
        },
        pausePrAutoDispatchWhenBudgetEmpty: {
          value: state.pauseWhenBudgetEmpty,
        },
      },
    })),
  };
});

const resolveGitHubRepoForDirectory = vi.hoisted(() =>
  vi.fn(
    async (_cwd?: string, _options?: import("../pr-status/git-remote").ResolveGitHubRepoOptions): Promise<
      { host: string; owner: string; repo: string } | undefined
    > => undefined,
  ),
);
const resolveGitHubReposForDirectory = vi.hoisted(() =>
  vi.fn(
    async (): Promise<
      Array<{ host: string; owner: string; repo: string }>
    > => [],
  ),
);
// The thread's checkout head past the cached PR head, after a push. Git is
// never run here: tests that need a pushed head set it.
const readLocalHeadPastPrHead = vi.hoisted(() =>
  vi.fn(async (_params: unknown): Promise<string | undefined> => undefined),
);

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
function navigationReadHandler(method: string): (...args: unknown[]) => Promise<unknown> {
  return async (event, params, consumerId) =>
    unwrapNavigationRead(await handlers.get("owner:request")!(event, { method, params }, consumerId));
}

const getStartupProviderRefreshStatus = vi.fn();
const readStartupNavigationThreads = vi.fn<() => Promise<AppServerThreadSummary[]> | undefined>();
const isIncompleteThreadList = vi.fn((_threads: unknown) => false);
const listThreads = vi.fn(async (request?: {
  archived?: boolean;
  backend?: "codex" | "acp:grok";
  filter?: string;
  forceRefresh?: boolean;
  limit?: number;
  maxPages?: number;
  skipArchivedMetadataRefresh?: boolean;
}) =>
  request?.archived
    ? [
        {
          id: "thread-archived",
          title: "Archived thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          updatedAt: 500,
        },
      ]
    : [
        {
          id: "thread-1",
          title: "Thread one",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          updatedAt: 2000,
        },
        {
          id: "thread-1",
          title: "Thread one (Grok)",
          titleSource: "explicit" as const,
          source: "acp:grok" as const,
          linkedDirectories: [],
          updatedAt: 1000,
        },
      ]
);
const readThread = vi.fn(async ({ threadId }: { threadId: string }) => ({
  messages: [{ id: `${threadId}-message`, role: "assistant" as const, text: "Loaded" }],
  pagination: {
    supportsPagination: false,
    hasPreviousPage: false,
  },
}));
const getThreadTranscriptImageRoots = vi.fn(async () => [] as string[]);
const archiveThread = vi.fn(async (request: ArchiveThreadRequest) => ({
  backend: request.backend ?? "codex",
  threadId: request.threadId,
  archivedAt: 3000,
  cleanup: [],
}));
const restoreThread = vi.fn(async (request: RestoreThreadRequest) => ({
  backend: request.backend ?? "codex",
  threadId: request.threadId,
  restoredAt: 3000,
}));
const archiveWorktree = vi.fn(async (request: ArchiveWorktreeRequest) => ({
  backend: request.backend,
  threadId: request.threadId,
  archivedAt: 3000,
  snapshot: {
    id: "snapshot-1",
    backend: request.backend,
    threadId: request.threadId,
    worktreePath: request.worktreePath,
    repositoryPath: request.repositoryPath ?? "/repo",
    snapshotRef: "refs/codex/snapshots/snapshot-1",
    snapshotCommit: "abc123",
    createdAt: 3000,
    archivedAt: 3000,
    state: "archived" as const,
    ignoredFilesExcluded: true,
  },
}));
const restoreWorktree = vi.fn(async (request: RestoreWorktreeRequest) => ({
  backend: request.backend,
  threadId: request.threadId,
  restoredAt: 4000,
  snapshot: {
    id: "snapshot-1",
    backend: request.backend,
    threadId: request.threadId,
    worktreePath: request.worktreePath,
    repositoryPath: request.repositoryPath ?? "/repo",
    snapshotRef: request.snapshotRef ?? "refs/codex/snapshots/snapshot-1",
    snapshotCommit: "abc123",
    createdAt: 3000,
    archivedAt: 3000,
    restoredAt: 4000,
    state: "restored" as const,
    ignoredFilesExcluded: true,
  },
}));
const handoffThreadWorkspace = vi.fn(async (request: HandoffThreadWorkspaceRequest) => ({
  backend: request.backend,
  threadId: request.threadId,
  direction: request.direction,
  workMode: request.direction === "local-to-worktree" ? "worktree" as const : "local" as const,
  branch: request.sourceBranch ?? "feature/handoff",
  repositoryPath: request.repositoryPath ?? "/repo",
  targetPath: "/repo/.worktrees/app-feature-handoff",
  linkedDirectory: {
    id: "pwragent-handoff:codex:thread-1",
    label: "app",
    path: request.repositoryPath ?? "/repo",
    worktreePath: "/repo/.worktrees/app-feature-handoff",
    kind: "worktree" as const,
  },
  warnings: [],
  completedAt: 5000,
}));
const renameThread = vi.fn(async (request: RenameThreadRequest) => ({
  backend: request.backend ?? "codex",
  threadId: request.threadId,
  renamedAt: 3000,
}));
const reconcileNavigationSnapshot = vi.fn(async (params: unknown) => ({
  backend: (params as { backend: "all" | "codex" | "acp:grok" }).backend,
  fetchedAt: 1234,
  unchanged: false,
  // Mirror the real reconcile: every materialized row carries a derived
  // inbox state, consistent with the inboxThreadKeys below. The remote-pin
  // merge re-ranks the combined local + remote rows from these states.
  threads: (params as { threads: Array<{ source: string; id: string }> }).threads.map(
    (thread) => ({
      inbox:
        `${thread.source}:${thread.id}` === "acp:grok:thread-1"
          ? { inInbox: true, reason: "updated-since-seen" as const }
          : { inInbox: false },
      ...thread,
    }),
  ) as unknown[],
  inboxThreadKeys: ["acp:grok:thread-1"],
  directories: [
    {
      key: "directory:/repo/app",
      kind: "directory" as const,
      label: "app",
      path: "/repo/app",
      threadKeys: ["codex:thread-1"],
      needsAttentionCount: 1,
      latestUpdatedAt: 2000,
    },
  ],
  launchpadDefaults: {
    backend: "codex" as const,
    executionMode: "default" as const,
  },
}));
const readNavigationQueryIndex = vi.fn((params: { backend: string; threads: Array<{ source: string; id: string }> }) => ({
  threads: params.threads.map((thread) => ({ inbox: { inInbox: false }, ...thread })),
  directories: [{ key: "directory:/repo/app", kind: "directory", label: "app", path: "/repo/app",
    threadKeys: params.threads.map((thread) => `${thread.source}:${thread.id}`), needsAttentionCount: 0 }],
}));
const rememberCompleteNavigationSnapshot = vi.fn();
const listRemoteThreadPins = vi.fn(async (): Promise<unknown[]> => []);
const readRemoteThreadPinNavigationRows = vi.fn(async (): Promise<NavigationThreadSummary[]> => []);
const updateRemoteThreadPinSnapshots = vi.fn(async () => false);
const removeRemoteThreadPinStore = vi.fn(async () => true);
const addRemoteThreadPinStore = vi.fn(
  async (params: { ref: unknown; instanceLabel: string }) => ({
    ref: params.ref,
    addedAt: 1_000,
    instanceLabel: params.instanceLabel,
  }),
);
const hasRemoteThreadPin = vi.fn(async () => false);
const setRemoteThreadLocalPin = vi.fn(
  async (params: { pinnedRank?: string | null }) => ({
    ...(params.pinnedRank ? { pinnedRank: params.pinnedRank } : {}),
  }),
);
const setThreadPinOverlay = vi.fn(
  async (params: { backend: string; threadId: string; pinnedRank?: string | null }) => ({
    backend: params.backend,
    threadId: params.threadId,
    executionMode: "default" as const,
    extraLinkedDirectories: [],
    pinnedRank: params.pinnedRank ?? undefined,
  }),
);
const setDirectoryThreadsCollapsedOverlay = vi.fn(async (params: {
  directoryKey: string;
  collapsed: boolean;
}) => ({
  directoryKey: params.directoryKey,
  directoryThreadsCollapsed: params.collapsed,
}));
const setRemoteDirectoryThreadsCollapsedOverlay = vi.fn(async (params: {
  instanceId: string;
  directoryKey: string;
  collapsed: boolean;
}) => ({
  directoryKey: params.directoryKey,
  directoryThreadsCollapsed: params.collapsed,
}));
const readRemoteDirectoryOverlays = vi.fn(async (): Promise<
  Record<string, { directoryKey: string; directoryThreadsCollapsed?: boolean }>
> => ({}));
const listPinnedThreadOverlayRanks = vi.fn(
  async (): Promise<Array<{ pinnedRank: string; parentThreadId?: string }>> => [],
);
const reorderThreadPinsStore = vi.fn(
  async (params: { threadKeys: string[] }): Promise<Record<string, string>> =>
    Object.fromEntries(
      params.threadKeys.map((threadKey, index) => [
        threadKey,
        String((index + 1) * 1024),
      ]),
    ),
);
const readDirectoryStatuses = vi.fn(async () => ({
  "directory:/repo/app": {
    currentBranch: "main",
    upstreamBranch: "origin/main",
    ahead: 0,
    behind: 0,
    syncState: "in-sync" as const,
    branches: ["main"],
  },
}));
const directoryGitStatus = {
  currentBranch: "main",
  upstreamBranch: "origin/main",
  ahead: 0,
  behind: 0,
  syncState: "in-sync" as const,
  branches: ["main"],
};
const readDirectoryStatusEntries = vi.fn((directories: Array<{ key: string }>): AsyncIterable<DirectoryGitStatusEntry> =>
  (async function* () {
    for (const directory of directories) {
      yield {
        directoryKey: directory.key,
        gitStatus: directoryGitStatus,
      };
    }
  })(),
);
const readDirectoryGitStatusCache = vi.fn(async () => ({}));
const writeDirectoryGitStatusCacheEntry = vi.fn(async () => undefined);
const invalidateDirectoryStatus = vi.fn((_directoryPath?: string) => undefined);
const readThreadGitWorkingStateCache = vi.fn(async () => ({}));
const writeThreadGitWorkingStateCacheEntry = vi.fn(async (_entry?: {
  worktreePath: string;
  fetchedAt: number;
  gitWorkingState?: ThreadGitWorkingState;
}) => undefined);
const hydrateThreadGitWorkingStates = vi.fn(
  async (threads: AppServerThreadSummary[]) => threads,
);
// The registry owns the one working-state cache both refresh lanes read, so
// this mock has to behave like it: keep a real map, stamp monotonically, and
// publish. The IPC lane's freshness and rotation tests below select against
// this map for real.
type WorktreeWorkingStateCacheEntry = {
  worktreePath: string;
  fetchedAt: number;
  gitWorkingState?: ThreadGitWorkingState;
};
const threadGitWorkingStateCache = new Map<
  string,
  WorktreeWorkingStateCacheEntry
>();
let threadGitWorkingStateCacheLoaded = false;
const loadThreadGitWorkingStateCache = vi.fn(async () => {
  if (threadGitWorkingStateCacheLoaded) {
    return;
  }
  threadGitWorkingStateCacheLoaded = true;
  for (const entry of Object.values(await readThreadGitWorkingStateCache())) {
    const cached = entry as WorktreeWorkingStateCacheEntry;
    threadGitWorkingStateCache.set(cached.worktreePath, cached);
  }
});
const getThreadGitWorkingStateCache = vi.fn(
  (): ReadonlyMap<string, WorktreeWorkingStateCacheEntry> =>
    threadGitWorkingStateCache,
);
const rememberThreadGitWorkingStateCacheEntry = vi.fn(
  async (entry: WorktreeWorkingStateCacheEntry) => {
    await loadThreadGitWorkingStateCache();
    const previous = threadGitWorkingStateCache.get(entry.worktreePath);
    const fetchedAt = Math.max(
      entry.fetchedAt,
      (previous?.fetchedAt ?? entry.fetchedAt - 1) + 1,
    );
    const stored = { ...entry, fetchedAt };
    threadGitWorkingStateCache.set(stored.worktreePath, stored);
    await writeThreadGitWorkingStateCacheEntry(stored);
    await publishLocalEvent({
      backend: "codex",
      notification: {
        method: "navigation/threadGitWorkingState/updated",
        params: {
          worktreePath: stored.worktreePath,
          gitWorkingState: stored.gitWorkingState ?? null,
          fetchedAt,
        },
      },
    } as never);
  },
);
type WorkingStateEntry = {
  worktreePath: string;
  gitWorkingState?: {
    dirtyFiles: number;
    dirtyAdditions: number;
    dirtyDeletions: number;
    untrackedFiles: number;
    unpushedCommits: number;
    baseBranch?: string;
  };
};
const readWorktreeWorkingStateEntries = vi.fn(
  (
    worktreePaths: string[],
    _options?: {
      acceptedPushedCommitShasByWorktreePath?: Record<string, string[] | undefined>;
    },
  ): AsyncGenerator<WorkingStateEntry> =>
    (async function* () {
      for (const worktreePath of worktreePaths) {
        yield { worktreePath } satisfies WorkingStateEntry;
      }
    })(),
);
const invalidateWorktreeWorkingState = vi.fn((_worktreePath?: string) => undefined);
let threadGitWorkingStateRefreshRound: Promise<void> | undefined;
function resolveWorkingStatePath(
  thread: AppServerThreadSummary,
): string | undefined {
  const projectKey = thread.projectKey?.trim();
  if (projectKey) {
    return projectKey;
  }
  for (const directory of thread.linkedDirectories) {
    const worktreePath = directory.worktreePath?.trim();
    if (worktreePath) {
      return worktreePath;
    }
  }
  return thread.linkedDirectories.find(
    (directory) => directory.kind === "local" && directory.path.trim(),
  )?.path.trim();
}

const refreshThreadGitWorkingStates = vi.fn(
  async (threads: AppServerThreadSummary[]): Promise<{ scheduledCount: number }> => {
    await loadThreadGitWorkingStateCache();
    if (threadGitWorkingStateRefreshRound) {
      return { scheduledCount: 0 };
    }
    const worktreePaths = selectStaleWorktreeWorkingStatePaths({
      cache: threadGitWorkingStateCache,
      limit: BACKGROUND_WORKTREE_WORKING_STATE_BATCH_SIZE,
      worktreePaths: threads.flatMap((thread) => {
        const worktreePath = resolveWorkingStatePath(thread);
        return worktreePath ? [worktreePath] : [];
      }),
    });
    if (worktreePaths.length === 0) {
      return { scheduledCount: 0 };
    }

    const overlayStates = await getThreadOverlayStates() as Record<
      string,
      { detachedPrs?: PrSummary[] }
    >;
    const acceptedPushedCommitShasByWorktreePath = Object.fromEntries(
      worktreePaths.map((worktreePath) => {
        const commitShas = threads
          .filter((thread) => resolveWorkingStatePath(thread) === worktreePath)
          .flatMap((thread) => [
            ...((thread as AppServerThreadSummary & { prs?: PrSummary[] }).prs ?? []),
            ...(overlayStates[thread.id]?.detachedPrs ?? []),
          ])
          .filter((pr) => pr.lifecycleState === "merged" || pr.state === "merged")
          .flatMap((pr) => pr.commitShas ?? [])
          .map((sha) => sha.trim().toLowerCase())
          .filter((sha) => /^[0-9a-f]{40}$/.test(sha));
        return [worktreePath, [...new Set(commitShas)].sort()];
      }),
    );
    const round = (async () => {
      for await (const entry of readWorktreeWorkingStateEntries(worktreePaths, {
        acceptedPushedCommitShasByWorktreePath,
      })) {
        await rememberThreadGitWorkingStateCacheEntry({
          ...entry,
          fetchedAt: Date.now(),
        });
      }
    })();
    threadGitWorkingStateRefreshRound = round;
    void round.finally(() => {
      if (threadGitWorkingStateRefreshRound === round) {
        threadGitWorkingStateRefreshRound = undefined;
      }
    });
    return { scheduledCount: worktreePaths.length };
  },
);
const pendingFocusedWorkingStatePaths = new Set<string>();
const scheduleWorktreeGitWorkingStateRefresh = vi.fn((params: {
  acceptedPushedCommitShas?: string[];
  worktreePath: string;
}): boolean => {
  if (pendingFocusedWorkingStatePaths.has(params.worktreePath)) {
    return false;
  }
  pendingFocusedWorkingStatePaths.add(params.worktreePath);
  void (async () => {
    try {
      for await (const entry of readWorktreeWorkingStateEntries(
        [params.worktreePath],
        {
          acceptedPushedCommitShasByWorktreePath: {
            [params.worktreePath]: params.acceptedPushedCommitShas,
          },
        },
      )) {
        await rememberThreadGitWorkingStateCacheEntry({
          ...entry,
          fetchedAt: Date.now(),
        });
      }
    } finally {
      pendingFocusedWorkingStatePaths.delete(params.worktreePath);
    }
  })();
  return true;
});
// Hold the result until the test releases it, so two concurrent IPC requests
// overlap and exercise the in-flight dedup.
let releaseEditCommitResolve: (() => void) | undefined;
const resolveEditCommitStates = vi.fn(
  async (): Promise<Record<string, unknown>> => {
    await new Promise<void>((resolve) => {
      releaseEditCommitResolve = resolve;
    });
    return { "g-1": { committed: false } };
  },
);
const registryEventListeners: Array<(event: unknown) => void> = [];
const codexRestartStatus = vi.hoisted(() => ({
  listeners: new Set<(status: unknown) => void>(),
  restart: vi.fn(async () => ({ status: { stopped: false } })),
}));
const archiveSweepStatus = vi.hoisted(() => ({
  listeners: new Set<(status: unknown) => void>(),
  current: { running: false, archived: 0, deleted: 0, failed: 0 },
  sweep: vi.fn(async () => undefined),
}));
const onEvent = vi.fn((listener: (event: unknown) => void) => {
  registryEventListeners.push(listener);
  return () => {
    const index = registryEventListeners.indexOf(listener);
    if (index >= 0) {
      registryEventListeners.splice(index, 1);
    }
  };
});
function emitRegistryEvent(event: unknown): void {
  for (const listener of [...registryEventListeners]) {
    listener(event);
  }
}
const publishLocalEvent = vi.fn(async (_event?: unknown) => undefined);
const withThreadWorkspaceMutation = vi.fn(async (_identity: unknown, work: () => Promise<unknown>) => await work());
const setForgeReadHandlers = vi.fn();
const setForgePrToolHandler = vi.fn();
const setForgeToolPolicyResolver = vi.fn();
const setForgeToolRuleWriter = vi.fn();
const setForgeProjectLabelResolver = vi.fn();
const setThreadPullRequestStatusToolHandler = vi.fn();
const setThreadPullRequestCanonicalizer = vi.fn();
const setReviewPullRequestLookup = vi.fn();
const setStackThreadActivityReader = vi.fn<(reader?: (key: string) => Promise<import("../stacks/stack-reader").StackThreadActivity>) => void>();
const canonicalizeNavigationThreadPullRequests = vi.fn(async (threads: NavigationThreadSummary[],
  _demand?: import("../pr-status/pr-metadata-process").PrMetadataDemand, _verify?: boolean) => threads);
const canonicalizeNavigationPullRequests = vi.fn(async (prs: PrSummary[], _demand?: unknown, _verifyAttachments?: boolean) => prs);
const setLocalPullRequestAuthorityResolver = vi.fn();
const setThreadPullRequestWatchToolHandler = vi.fn();
const setThreadDependencyToolHandler = vi.fn();
const setThreadDependenciesPeerHandler = vi.fn();
const setThreadMaintenanceToolHandler = vi.fn();
const setThreadPrAutoDispatchHandler = vi.fn();
const setThreadPullRequestDetachHandler = vi.fn();
const setThreadPrWatchesPeerHandler = vi.fn();
const setThreadPullRequestRefreshHandler = vi.fn();
const setProjectForgeAutomationHandler = vi.fn();
const listProjectHeldWakeupsRegistry = vi.fn((_directoryKey: string): unknown[] => []);
const resolveProjectHeldWakeupsRegistry = vi.fn(async (_request: unknown) => ({ results: [] as unknown[] }));
const setDirectoryForgeAutomationOverlay = vi.fn(async (params: { directoryKey: string; automation: unknown }) => ({
  directoryKey: params.directoryKey,
  forgeAutomation: params.automation,
}));
const setThreadGitWorkingStateRefreshHandler = vi.fn();
const setDirectoryGitStatusWriter = vi.fn();
const setThreadPrAutoDispatchBatch = vi.fn(async () => undefined);
const ensureDirectoryLaunchpad = vi.fn(async (request: {
  directoryKey: string;
  directoryKind: string;
  directoryLabel: string;
  directoryPath?: string;
  currentBranch?: string;
}) => ({
  launchpad: {
    directoryKey: request.directoryKey,
    directoryKind: request.directoryKind,
    directoryLabel: request.directoryLabel,
    directoryPath: request.directoryPath,
    backend: "codex",
    executionMode: "default",
    prompt: "",
    branchName: request.currentBranch,
    createdAt: 1000,
    updatedAt: 1000,
  },
  defaults: {
    backend: "codex",
    executionMode: "default",
  },
}));
const updateDirectoryLaunchpad = vi.fn(async (request: {
  directoryKey: string;
  patch: { branchName?: string };
}) => ({
  launchpad: {
    directoryKey: request.directoryKey,
    directoryKind: "directory" as const,
    directoryLabel: "app",
    directoryPath: "/repo/app",
    backend: "codex" as const,
    executionMode: "default" as const,
    prompt: "viewer draft",
    branchName: request.patch.branchName,
    createdAt: 1000,
    updatedAt: 1001,
  },
  defaults: {
    backend: "codex" as const,
    executionMode: "default" as const,
  },
}));
const resetDirectoryLaunchpad = vi.fn(async (request: { directoryKey: string }) => ({
  directoryKey: request.directoryKey,
  defaults: {
    backend: "codex" as const,
    executionMode: "default" as const,
  },
}));
const markThreadSeen = vi.fn(async (request: MarkThreadSeenRequest) => ({
  backend: request.backend ?? "codex",
  threadId: request.threadId,
  seenAt: request.seenAt ?? 2000,
  seenUpdatedAt: request.seenUpdatedAt,
}));
const setThreadReactionOverlay = vi.fn(async (request: {
  backend: "codex" | "acp:grok";
  threadId: string;
  emoji: string;
}) => ({
  backend: request.backend,
  threadId: request.threadId,
  executionMode: "default" as const,
  extraLinkedDirectories: [],
  reactions: [request.emoji],
}));
const registerDirectoryFromDiskService = vi.fn(async (request: { path: string }) => {
  const directoryPath = path.resolve(request.path);
  return {
    ok: true as const,
    directoryKey: `directory:${directoryPath}`,
    directoryPath,
    directoryLabel: path.basename(directoryPath) || directoryPath,
    currentBranch: "main",
    launchpad: {
      directoryKey: `directory:${directoryPath}`,
      directoryKind: "directory" as const,
      directoryLabel: path.basename(directoryPath) || directoryPath,
      directoryPath,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      branchName: "main",
      workMode: "local" as const,
      createdAt: 1000,
      updatedAt: 1000,
    },
    defaults: {
      backend: "codex" as const,
      executionMode: "default" as const,
    },
  };
});
const getThreadOverlayState = vi.fn();
const getThreadOverlayStates = vi.fn(async () => ({}));
const readNavigationPullRequests = vi.fn((refs: { threadId: string }[]): PrSummary[][] => refs.map(() => []));
const readDetachedThreadPullRequests = vi.fn(() => ({}));
const addLinkedDirectory = vi.fn(async (request: {
  backend: "codex" | "acp:grok";
  threadId: string;
  directory: unknown;
}) => ({
  backend: request.backend,
  threadId: request.threadId,
  executionMode: "default" as const,
  extraLinkedDirectories: [request.directory],
}));
const removeLinkedDirectory = vi.fn(async (request: {
  backend: "codex" | "acp:grok";
  threadId: string;
  directory: unknown;
}) => ({
  backend: request.backend,
  threadId: request.threadId,
  executionMode: "default" as const,
  extraLinkedDirectories: [],
}));
const setThreadPullRequests = vi.fn(async (request: {
  backend: "codex" | "acp:grok";
  threadId: string;
  prs: PrSummary[];
  fetchedAt?: number;
  refreshKey?: string;
}) => ({
  backend: request.backend,
  threadId: request.threadId,
  executionMode: "default" as const,
  extraLinkedDirectories: [],
  prs: request.prs,
  prsFetchedAt: request.fetchedAt ?? Date.now(),
  prsRefreshKey: request.refreshKey,
}));
const addThreadPullRequestReference = vi.fn(async (request: {
  backend: "codex" | "acp:grok";
  threadId: string;
  pr: PrSummary;
}) => ({
  backend: request.backend,
  threadId: request.threadId,
  executionMode: "default" as const,
  extraLinkedDirectories: [],
  prs: [request.pr],
}));
const getCachedThreadSummary = vi.fn((_params: { backend?: string; threadId: string }): AppServerThreadSummary | undefined => undefined);
const readPrStatusCache = vi.fn(async () => ({}));
const writePrStatusCacheEntries = vi.fn(async () => undefined);
const readPrLookupCache = vi.fn(async () => ({}));
const writePrLookupCacheEntry = vi.fn(async () => undefined);
const syncThreadPrAutoDispatchCandidatesBatch = vi.fn(async (_request: {
  threads: { threadId: string; prKeys: string[] }[];
}) => undefined);
const syncThreadPrAutoDispatchCandidates = vi.fn(
  async (_params?: unknown): Promise<Array<{ backend: "codex"; threadId: string; prKey: string }> | undefined> => undefined,
);
const getPrAutoDispatchCandidateWinner = vi.fn(async () => undefined);
const resetThreadPrAutoDispatchForOperator = vi.fn(async () => false);
const getPrAutoDispatchBudgetStatus = vi.fn(async (params: {
  config: {
    capacity: number;
    refillPerMinute: number;
    pauseWhenEmpty: boolean;
  };
}) => ({
  availableTokens: prAutomationSettings.state.budgetPaused ? 0 : params.config.capacity,
  capacity: params.config.capacity,
  refillPerMinute: params.config.refillPerMinute,
  paused: prAutomationSettings.state.budgetPaused,
  ...(prAutomationSettings.state.budgetPaused
    ? { pausedAt: prAutomationSettings.state.budgetPausedAt }
    : {}),
}));
const resumePrAutoDispatchBudget = vi.fn(async (params: {
  config: {
    capacity: number;
    refillPerMinute: number;
    pauseWhenEmpty: boolean;
  };
}) => {
  prAutomationSettings.state.budgetPaused = false;
  return {
    availableTokens: 0,
    capacity: params.config.capacity,
    refillPerMinute: params.config.refillPerMinute,
    paused: false,
  };
});
const scheduleThreadPrAutoDispatch = vi.fn(async () => ({
  status: "disabled" as const,
}));
const beginThreadPrAutoDispatch = vi.fn(async () => ({
  status: "disabled" as const,
}));
const refundThreadPrAutoDispatch = vi.fn(async () => undefined);
const renewThreadPrAutoDispatchLease = vi.fn(async () => false);
const finishThreadPrAutoDispatch = vi.fn(async () => undefined);
const cancelThreadPrAutoDispatch = vi.fn(async () => false);
const cancelPendingThreadPrAutoDispatchForPr = vi.fn(async () => false);
const resolveThreadPrAutoDispatchIncident = vi.fn(async () => undefined);
const getThreadPrAutoDispatchPending = vi.fn(async () => undefined);
const listPendingThreadPrAutoDispatches = vi.fn(async () => []);
const recoverOrphanedThreadPrAutoDispatches = vi.fn(async () => ({
  recoveredCount: 0,
}));
const registerThreadPrStatusWatch = vi.fn(async ({ watch }) => ({
  status: "watching" as const,
  existed: false,
  watch,
}));
const claimThreadPrStatusWatches = vi.fn(async () => ({ claims: [], threads: [] }));
const releaseThreadPrStatusWatch = vi.fn(async () => undefined);
const renewThreadPrStatusWatchLease = vi.fn(async () => false);
const finishThreadPrStatusWatch = vi.fn(async () => []);
const advanceThreadPrStatusWatches = vi.fn(async () => ({
  moved: 0,
  superseded: 0,
  baselinesCleared: 0,
  threads: [],
}));
const listActiveThreadPrStatusWatches = vi.fn(async () => []);
const cancelThreadPrStatusWatchesForPr = vi.fn(async () => 0);
const claimThreadPrTerminalWatches = vi.fn(async () => []);
const observeThreadPrTerminalWatches = vi.fn(async () => []);
const observeThreadPrQueueRemovalWatches = vi.fn(async () => []);
const listPendingPrTerminalWatchObservations = vi.fn(async () => []);
const finishThreadPrTerminalWatch = vi.fn(async () => undefined);
const listPendingPrTerminalWatchPrKeys = vi.fn(async () => [] as string[]);
const listAllActiveThreadPrStatusWatches = vi.fn(async () => []);
const canonicalizeThreadPrStatusWatchKeys = vi.fn(async () => 0);
const fetchPullRequestTerminalDetails = vi.fn(async (): Promise<PullRequestTerminalDetails | undefined> => undefined);
const isGhAvailable = vi.fn(async () => true);
const isProviderEnabled = vi.fn(() => true);
const invalidateGhCaches = vi.fn();
const getAuthStatus = vi.fn(async () => ({
  installed: true,
  loggedIn: true,
  scopes: ["repo"],
  hasRepoScope: true,
}));
const fetchPullRequestByUrl = vi.fn(
  async (_request: { cwd: string; url: string }): Promise<PrSummary | undefined> =>
    undefined,
);
const detectPullRequestsForThread = vi.fn(async (_params?: { onProviderFailure?: () => void }): Promise<PrSummary[]> => []);

function githubPr(
  pr: Omit<PrSummary, "provider" | "checkState" | "lifecycleState" | "reviewState" | "mergeState">
    & Partial<Pick<PrSummary, "checkState" | "lifecycleState" | "reviewState" | "mergeState">>,
): PrSummary {
  const checkState = pr.checkState ?? normalizeTestCheckState(pr.state);
  return {
    provider: "github.com",
    ...pr,
    state: checkState,
    checkState,
    lifecycleState: pr.lifecycleState ?? legacyTestLifecycleState(pr.state),
    reviewState: pr.reviewState ?? legacyTestReviewState(pr.state),
    mergeState: pr.mergeState ?? "unknown",
  };
}

function normalizeTestCheckState(state: PrSummary["state"]): NonNullable<PrSummary["checkState"]> {
  if (
    state === "passing"
    || state === "failing"
    || state === "pending"
    || state === "unknown"
  ) {
    return state;
  }
  return "unknown";
}

function legacyTestLifecycleState(state: PrSummary["state"]): NonNullable<PrSummary["lifecycleState"]> {
  if (state === "merged" || state === "closed") {
    return state;
  }
  return "open";
}

function legacyTestReviewState(state: PrSummary["state"]): NonNullable<PrSummary["reviewState"]> {
  return state === "draft" ? "draft" : "ready_for_review";
}

function buildThreadPrRequestKey(params: {
  backend: string;
  threadId: string;
  branch: string;
  directoryPaths: string[];
  provider?: string;
}): string {
  return JSON.stringify({
    lookupVersion: 3,
    backend: params.backend,
    threadId: params.threadId,
    provider: params.provider ?? "github.com",
    branch: params.branch,
    directoryPaths: params.directoryPaths,
  });
}

function buildPrLookupKey(params: {
  branch: string;
  directoryPaths: string[];
  provider?: string;
}): string {
  return JSON.stringify({
    lookupVersion: 2,
    provider: params.provider ?? "github.com",
    branch: params.branch,
    directoryPaths: params.directoryPaths,
  });
}

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/tmp/pwragent-userdata"),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
}));

vi.mock("../shell/window-channels", () => ({
  isFactoryWindowWebContents: (sender: { id?: number }) => sender?.id === 47,
  isLocalAutomationsWindowWebContents: (sender: { id?: number }) => sender?.id === 46,
  isLocalMainWindowWebContents: (sender: { id?: number } | undefined) => sender?.id === 44,
  federationTargetForChannelSubscriber: (sender?: { id?: number }) => sender?.id === 999
    ? { scope: "remote", instanceId: "window_owner" }
    : undefined,
  subscribersForChannel: vi.fn(() => [
    {
      isDestroyed: () => false,
      send: prAutoDispatchBudgetStatusSend,
    },
  ]),
}));

vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: (
    webContents: { id?: number } | undefined,
  ) => webContents?.id === 999,
  federationWindowTargetForWebContents: (
    webContents: { id?: number } | undefined,
  ) => webContents?.id === 999
    ? { scope: "remote", instanceId: "window_owner" }
    : undefined,
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => mockAppServerLog),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopConfigStore: () => ({
    read: prAutomationSettings.read,
    subscribe: prAutomationSettings.subscribe,
  }),
  getDesktopSettingsService: () => ({
    readSettings: prAutomationSettings.readSettings,
    isForgeEnabled: () => true,
    resolveWatchMergeBuilds: () => watchMergeBuilds.enabled,
  }),
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => overlayStoreFixture.stable ?? ({
    reconcileNavigationSnapshot,
    readNavigationQueryIndex,
    initializeNavigationUnreadBaseline: vi.fn(() => false),
    readDetachedThreadPullRequests,
    markThreadSeen,
    getThreadOverlayState,
    getThreadOverlayStates,
    readNavigationPullRequests,
    addLinkedDirectory,
    removeLinkedDirectory,
    setThreadPullRequests,
    addThreadPullRequestReference,
    readPrStatusCache,
    writePrStatusCacheEntries,
    readPrLookupCache,
    writePrLookupCacheEntry,
    syncThreadPrAutoDispatchCandidates,
    syncThreadPrAutoDispatchCandidatesBatch,
    getPrAutoDispatchCandidateWinner,
    listPrAutoDispatchCandidates: vi.fn(async () => []),
    resetThreadPrAutoDispatchForOperator,
    getPrAutoDispatchBudgetStatus,
    peekPrAutoDispatchBudgetStatus: (...args: Parameters<typeof getPrAutoDispatchBudgetStatus>) => getPrAutoDispatchBudgetStatus(...args),
    resumePrAutoDispatchBudget,
    hasPrAutoFixFingerprintBlockingSchedule: async () => false,
    scheduleThreadPrAutoDispatch,
    beginThreadPrAutoDispatch,
    refundThreadPrAutoDispatch,
    renewThreadPrAutoDispatchLease,
    finishThreadPrAutoDispatch,
    cancelThreadPrAutoDispatch,
    cancelPendingThreadPrAutoDispatchForPr,
    resolveThreadPrAutoDispatchIncident,
    getThreadPrAutoDispatchPending,
    listPendingThreadPrAutoDispatches,
    recoverOrphanedThreadPrAutoDispatches,
    registerThreadPrStatusWatch,
    retireArchivedThreadPrAutomation: async () => [],
    isThreadPrStatusWatchClaimActive: async () => true,
    hasActiveChecksWatch: async () => true,
    claimThreadPrStatusWatches,
    releaseThreadPrStatusWatch,
    renewThreadPrStatusWatchLease,
    finishThreadPrStatusWatch,
    advanceThreadPrStatusWatches,
    listActiveThreadPrStatusWatches,
    cancelThreadPrStatusWatchesForPr,
    claimThreadPrTerminalWatches,
    observeThreadPrTerminalWatches,
    observeThreadPrQueueRemovalWatches,
    listPendingPrTerminalWatchObservations,
    finishThreadPrTerminalWatch,
    listPendingPrTerminalWatchPrKeys,
    listAllActiveThreadPrStatusWatches,
    canonicalizeThreadPrStatusWatchKeys,
    readDirectoryGitStatusCache,
    writeDirectoryGitStatusCacheEntry,
    readThreadGitWorkingStateCache,
    writeThreadGitWorkingStateCacheEntry,
    listRemoteThreadPins,
    readRemoteThreadPinNavigationRows,
    readMountedRemoteThreadPinNavigationRows: async () => (await readRemoteThreadPinNavigationRows()).flatMap((summary) =>
      summary.federation ? [{ ref: summary.federation.ref, instanceLabel: summary.federation.instanceLabel,
        summary, localPinnedRank: summary.pinnedRank, addedAt: 1_000, mountToken: "A1" }] : []),
    updateRemoteThreadPinSnapshots,
    removeRemoteThreadPin: removeRemoteThreadPinStore,
    addRemoteThreadPin: addRemoteThreadPinStore,
    hasRemoteThreadPin,
    setRemoteThreadLocalPin,
    setThreadReaction: setThreadReactionOverlay,
    setThreadPin: setThreadPinOverlay,
    setDirectoryThreadsCollapsed: setDirectoryThreadsCollapsedOverlay,
    setDirectoryForgeAutomation: setDirectoryForgeAutomationOverlay,
    setRemoteDirectoryThreadsCollapsed:
      setRemoteDirectoryThreadsCollapsedOverlay,
    readRemoteDirectoryOverlays,
    listPinnedThreadOverlayRanks,
    reorderThreadPins: reorderThreadPinsStore,
  }),
}));

vi.mock(import("../app-server/directory-registration-service"), async (importOriginal) => ({
  ...await importOriginal(),
  registerDirectoryFromDisk: registerDirectoryFromDiskService,
}));

vi.mock("../app-server/backend-registry", () => {
  const registry = {
    archiveThread,
    threadArchiveBusy: vi.fn(() => undefined),
    restoreThread,
    archiveWorktree,
    restoreWorktree,
    handoffThreadWorkspace,
    renameThread,
    listThreads,
    getCachedThreadSummary,
    stackThreadHeld: () => false,
    getThreadInfo: () => undefined,
    observeArchivedThreads: async () => {},
    publishArchivedThreadAutomationRetirements: async () => {},
    readThread,
    getThreadTranscriptImageRoots,
    readDirectoryStatuses,
    readDirectoryStatusEntries,
    invalidateDirectoryStatus,
    readWorktreeWorkingStateEntries,
    hydrateThreadGitWorkingStates,
    canonicalizeNavigationThreadPullRequests,
    canonicalizeNavigationPullRequests,
    withNavigationPrimaryGitRepositories: (threads: NavigationThreadSummary[]) => threads,
    withNavigationSubAgentActivity: (threads: unknown[]) => threads,
    getNavigationInputRequestThreadKeys: () => new Set<string>(),
    refreshThreadGitWorkingStates,
    refreshThreadDirectoryRelationship: vi.fn(async () => undefined),
    scheduleWorktreeGitWorkingStateRefresh,
    getThreadGitWorkingStateCache,
    loadThreadGitWorkingStateCache,
    rememberThreadGitWorkingStateCacheEntry,
    invalidateWorktreeWorkingState,
    resolveEditCommitStates,
    onEvent,
    publishLocalEvent,
    withThreadWorkspaceMutation,
    withArchiveWorkspaceWrite: async (_paths: string[], work: () => Promise<unknown>) => await work(),
    setForgeReadHandlers,
    setForgePrToolHandler,
    setForgeToolPolicyResolver,
    setForgeToolRuleWriter,
    setForgeProjectLabelResolver,
    getLocalFilePrivateStorageRoots: () => [],
    setThreadPullRequestStatusToolHandler,
    setThreadPullRequestCanonicalizer,
    setReviewPullRequestLookup,
    setStackThreadActivityReader,
    readStackThreadActivity: (key: string) => setStackThreadActivityReader.mock.lastCall?.[0]?.(key) ?? Promise.resolve({}),
    setPullRequestReferenceResolver: vi.fn(),
    setThreadPrimaryGitRepositoryReader: vi.fn(),
    setThreadAutoCompactionReader: vi.fn(),
    setThreadTurnRecoveryReader: vi.fn(),
    setThreadTurnRecoveryController: vi.fn(),
    setThreadTurnRecoveryOperatorActivityHook: vi.fn(),
    setThreadProjectRepositoryResolver: vi.fn(),
    setLocalPullRequestAuthorityResolver,
    setThreadPullRequestWatchToolHandler,
    setThreadDependencyToolHandler,
    setResearchHandler: vi.fn(),
    setThreadDependenciesPeerHandler,
    setThreadMaintenanceToolHandler,
    setThreadPrAutoDispatchHandler,
    setThreadPullRequestDetachHandler,
    setThreadPrWatchesPeerHandler,
    setThreadPullRequestRefreshHandler,
    setProjectForgeAutomationHandler,
    listProjectHeldWakeups: listProjectHeldWakeupsRegistry,
    resolveProjectHeldWakeups: resolveProjectHeldWakeupsRegistry,
    setThreadGitWorkingStateRefreshHandler,
    setDirectoryGitStatusWriter,
    setThreadPrAutoDispatchBatch,
    ensureDirectoryLaunchpad,
    updateDirectoryLaunchpad,
    resetDirectoryLaunchpad,
    getQueuedExecutionModesSnapshot: () => ({}),
    getQueuedTurnsSnapshot: () => ({}),
    getQueuedTurnsForThread: () => [],
    iterateQueuedTurnSummaries: () => [],
    getQueuedExecutionModeForThread: () => undefined,
    getStartupProviderRefreshStatus,
    readStartupNavigationThreads,
    isIncompleteThreadList,
    rememberCompleteNavigationSnapshot,
    rememberNavigationVisibilityIndex: rememberCompleteNavigationSnapshot,
    getCodexAppServerRestartStatus: () => ({ stopped: false }),
    withThreadLifecycleMutation,
    wakeHibernatedCheckoutOnOpen,
    onCodexAppServerRestartStatusChanged: (listener: (status: unknown) => void) => {
      codexRestartStatus.listeners.add(listener);
      return () => codexRestartStatus.listeners.delete(listener);
    },
    restartCodexAppServer: codexRestartStatus.restart,
    getThreadArchiveSweepStatus: () => archiveSweepStatus.current,
    onThreadArchiveSweepStatusChanged: (listener: (status: unknown) => void) => {
      archiveSweepStatus.listeners.add(listener);
      return () => archiveSweepStatus.listeners.delete(listener);
    },
    sweepInactiveThreads: archiveSweepStatus.sweep,
  };
  backendRegistryLifecycle.registry = registry;
  return {
    disposeDesktopBackendRegistry: vi.fn(async () => undefined),
    getDesktopBackendRegistry: backendRegistryLifecycle.get,
    getExistingDesktopBackendRegistry: () =>
      backendRegistryLifecycle.existing ? registry : null,
  };
});

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => federationMock.runtime,
  getExistingDesktopFederationRuntime: () => federationMock.runtime,
}));

vi.mock("../pr-status/forge-pr-fetcher", async () => ({
  ...await vi.importActual<typeof import("../pr-status/forge-pr-fetcher")>("../pr-status/forge-pr-fetcher"),
  ForgePrFetcher: vi.fn(function GithubPrFetcher() {
    return {
      isGhAvailable,
      isProviderEnabled,
      getProviderAvailability: async () => [{ provider: "github.com", cli: "gh", available: await isGhAvailable() }],
      github: { invalidateGhCaches, getAuthStatus },
      fetchPullRequestByUrl,
      fetchPullRequestTerminalDetails,
    };
  }),
}));

vi.mock("../pr-status/pr-detection", async () => ({
  ...await vi.importActual<typeof import("../pr-status/pr-detection")>("../pr-status/pr-detection"),
  detectPullRequestsForThread,
}));

vi.mock("../pr-status/local-pr-head", () => ({ readLocalHeadPastPrHead }));

vi.mock("../pr-status/git-remote", async () => {
  const actual = await vi.importActual<typeof import("../pr-status/git-remote")>(
    "../pr-status/git-remote",
  );
  return {
    ...actual,
    resolveGitHubRepoForDirectory,
    resolveGitHubReposForDirectory,
    readForgeRepositoryRemotes: resolveGitHubReposForDirectory,
  };
});

// The service is one module singleton for the whole file, and the file runs
// in far less than the minute its PR request budget needs to refill. Every
// lookup or by-URL fetch spends a token, so with the real bucket a test only
// passes while fewer than PR_STATUS_TOKEN_BUCKET_CAPACITY spends precede it.
// No test here is about the budget; pr-status-token-bucket.test.ts covers it.
vi.mock("../pr-status/pr-status-token-bucket", async () => {
  const actual = await vi.importActual<typeof import("../pr-status/pr-status-token-bucket")>(
    "../pr-status/pr-status-token-bucket",
  );
  return {
    ...actual,
    PrStatusTokenBucket: class UnlimitedPrStatusTokenBucket extends actual.PrStatusTokenBucket {
      override tryTake(): boolean {
        return true;
      }
    },
  };
});

// Load the module under test while the file loads, not in a hook. A static
// import would run the mock factories before the helpers above exist, so this
// waits for them. A cold load takes 3.5 to 4.7 s on the CI runners, and a
// hook's 10 s timer failed the suite on a loaded macOS runner. File loading
// has no timer, as for every test file that imports its subject statically.
const {
  disposeAppServerIpcHandlers: disposeAppServerShellIpcHandlers,
  registerAppServerIpcHandlers: registerAppServerShellIpcHandlers,
  resetAppServerServiceForTests,
} = await import("../shell/ipc/app-server");

const { wireAppServerOwnerServices, disposeAppServerOwnerServices } = await import("../owner-services");

// The harness composes the owner before exposing its IPC transport.
function registerAppServerIpcHandlers(): void {
  wireAppServerOwnerServices();
  registerAppServerShellIpcHandlers();
}
async function disposeAppServerIpcHandlers(): Promise<void> {
  await disposeAppServerShellIpcHandlers();
  await disposeAppServerOwnerServices();
}

describe("app server ipc", () => {
  it("releases Scripts results only to the same local main or Automations frame", async () => {
    registerAppServerIpcHandlers();
    const { appServerService } = await import("../shell/ipc/app-server");
    const handler = handlers.get("app-server:script-workbench")!;
    const sender = { id: 44, mainFrame: {} };
    const request = { op: "list", actor: { backend: "codex", threadId: "local" } };
    const read = vi.spyOn(appServerService, "scriptWorkbench").mockResolvedValue({ op: "list", items: [] });
    try {
      for (const id of [999, 45]) {
        await expect(handler({ sender: { ...sender, id }, senderFrame: sender.mainFrame }, request)).rejects.toThrow("local main");
      }
      await expect(handler({ sender, senderFrame: {} }, request)).rejects.toThrow("local main");
      expect(read).not.toHaveBeenCalled();
      await expect(handler({ sender, senderFrame: sender.mainFrame }, request)).resolves.toEqual({ op: "list", items: [] });
      expect(read).toHaveBeenCalledWith(request);
      await expect(handler({ sender: { ...sender, id: 46 }, senderFrame: sender.mainFrame }, request)).resolves.toEqual({ op: "list", items: [] });
      const pending = handler({ sender, senderFrame: sender.mainFrame }, request);
      sender.mainFrame = {};
      await expect(pending).rejects.toThrow("window changed");
    } finally {
      read.mockRestore();
    }
  });

  it("retries failed messaging starts when a window reports the network is back", async () => {
    registerAppServerIpcHandlers();
    const { appServerService } = await import("../shell/ipc/app-server");
    const { NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL } = await import("../../shared/ipc");
    const messaging = await import("../messaging/messaging-runtime");
    const retry = vi.spyOn(messaging.initializeDesktopMessagingRuntime(), "retryFailedStartsNow");
    const probe = vi.spyOn(appServerService, "probePullRequestPollingAfterReconnect").mockResolvedValue();
    try {
      await handlers.get(NAVIGATION_PROBE_PR_POLLING_AFTER_RECONNECT_CHANNEL)!({}, undefined);
      expect(retry).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      retry.mockRestore();
      probe.mockRestore();
      messaging.resetDesktopMessagingRuntimeForTests();
    }
  });

  it("binds collection.read to the federation window's owner", async () => {
    registerAppServerIpcHandlers();
    const request = { collection_id: Pwf3CollectionId.THREAD_LIST, scope_params: null, page_limit: 12 };
    const value = { kind: "Unchanged", collection_rev: new Uint8Array(32), resume_seq: 7n };
    const read = federationMock.runtime.readPwf3Collection;
    read.mockClear().mockResolvedValueOnce({ ok: true, value });
    const handle = handlers.get("pwf3:collection.read")!;
    const sender = { sender: { id: 999 } };
    const result = await handle(sender, encodeCbor(requestMap(request))) as Pwf3IpcResult<Uint8Array>;
    expect(result.ok).toBe(true);
    if (result.ok) expect(decodeCollectionResponse(result.value)).toEqual({ ok: true, value });
    expect(read).toHaveBeenCalledExactlyOnceWith({ scope: "remote", instanceId: "window_owner" }, expect.objectContaining(request));

    await expect(handle(sender, new Uint8Array([0]))).resolves.toMatchObject({
      ok: false, error: { code: WireErrorCode.ERR_INVALID_REQUEST },
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("includes mode-only queue changes in local PWF3 pages and describe manifests", async () => {
    const source = await import("../app-server/navigation-query-source");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const { detail, describe: describeRequest } = await import("@pwragent/shared/contracts/pwf3-registry");
    const { decodeValue, encodeValue } = await import("@pwragent/shared/contracts/pwf3-schema");
    const { body } = await import("@pwragent/federation/pwf3-navigation/wire");
    const thread = { backend: "codex", threadId: "local-mode" };
    const index = vi.spyOn(source, "loadLocalNavigationQueryIndex").mockResolvedValue({
      directories: [], threads: [{ source: "codex", id: thread.threadId, title: "Local", titleSource: "derived",
        linkedDirectories: [], inbox: { inInbox: false } }],
    });
    const mode = vi.spyOn(getDesktopBackendRegistry(), "getQueuedExecutionModeForThread");
    onTestFinished(() => { mode.mockRestore(); index.mockRestore(); });
    registerAppServerIpcHandlers();
    const sender = { sender: { id: 44 } };
    const request = { collection_id: Pwf3CollectionId.THREAD_QUEUE, scope_params: tuple(tuple(thread.threadId, thread.backend), "summary") };
    const read = async (known_rev?: Uint8Array) => {
      const ipc = await handlers.get("pwf3:collection.read")!(sender,
        encodeCbor(requestMap({ ...request, known_rev }))) as Pwf3IpcResult<Uint8Array>;
      if (!ipc.ok) throw new Error("Expected local collection");
      const page = decodeCollectionResponse(ipc.value);
      if (!page.ok || page.value.kind !== "Page") throw new Error("Expected a fresh queue page");
      const header = await handlers.get("pwf3:thread.describe")!(sender,
        encodeCbor(encodeValue(describeRequest, { thread, viewOnly: true }))) as Pwf3IpcResult<Uint8Array>;
      if (!header.ok) throw new Error("Expected local description");
      const queue = decodeValue(detail, body(header.value)).header.manifest.get(Pwf3CollectionId.THREAD_QUEUE);
      expect(queue?.rev).toEqual(page.value.collection_rev);
      return page.value;
    };
    const before = await read();
    mode.mockReturnValue({ mode: "auto", queuedAt: 4, nativeMode: "plan" });
    const after = await read(before.collection_rev);
    expect(after.metadata).toEqual(tuple("auto", "plan"));
    expect(after.collection_rev).not.toEqual(before.collection_rev);
  });

  it("keeps every Dreaming operation in the local operator frame, including unscoped requests", async () => {
    const { DREAMING_CHANNEL, DREAMING_SCHEDULE_CHANNEL } = await import("../../shared/ipc");
    const { appServerService } = await import("../shell/ipc/app-server");
    registerAppServerIpcHandlers();
    const dreaming = handlers.get(DREAMING_CHANNEL)!;
    const schedules = handlers.get(DREAMING_SCHEDULE_CHANNEL)!;
    const read = vi.spyOn(appServerService, "dreaming").mockResolvedValue({ evaluations: [] });
    const sender = { id: 44, mainFrame: {} };
    const frame = { sender, senderFrame: sender.mainFrame };
    const actor = { backend: "codex", threadId: "local" };
    try {
      for (const event of [
        { ...frame, sender: { ...sender, id: 999 } },
        { ...frame, senderFrame: {} },
      ]) {
        for (const request of [
          { action: "status" }, { action: "preview" }, { action: "preview", projectKey: "directory:/repo" },
          { action: "run", actor }, { action: "run", actor, targetProjectKey: "directory:/repo" },
          { action: "track", actor, todoId: "one" }, { action: "test", actor, todoId: "two" },
        ]) {
          await expect(async () => await dreaming(event, request)).rejects.toThrow("local operator");
        }
        for (const action of [undefined, "list"]) {
          await expect(async () => await schedules(event, action)).rejects.toThrow("local operator");
        }
      }
      expect(read).not.toHaveBeenCalled();
      await expect(dreaming(frame, { action: "status" })).resolves.toEqual({ evaluations: [] });
      expect(read).toHaveBeenCalledExactlyOnceWith({ action: "status" }, "operator");
      await expect(dreaming({ ...frame, sender: { ...sender, id: 47 } }, { action: "preview" }))
        .resolves.toEqual({ evaluations: [] });
      const pending = dreaming(frame, { action: "preview" });
      sender.mainFrame = {};
      await expect(pending).rejects.toThrow("window changed");
    } finally {
      read.mockRestore();
    }
  });

  it("allows Factory commands only from the local main frame", async () => {
    const { FACTORY_ADMISSION_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const command = vi.fn(async () => ({ row: { phase: "armed" } }));
    registerAppServerShellIpcHandlers({ command } as unknown as Parameters<typeof registerAppServerShellIpcHandlers>[0]);
    const handle = handlers.get(FACTORY_ADMISSION_CHANNEL)!;
    const mainFrame = {};
    const request = { action: "arm" };
    expect(() => handle({ sender: { id: 999, mainFrame }, senderFrame: mainFrame }, request)).toThrow("local operator");
    expect(() => handle({ sender: { id: 44, mainFrame }, senderFrame: {} }, request)).toThrow("local operator");
    await expect(handle({ sender: { id: 44, mainFrame }, senderFrame: mainFrame }, request))
      .resolves.toMatchObject({ row: { phase: "armed" } });
    expect(command).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("routes remote directory pins and moves to the selected owner", async () => {
    const { NAVIGATION_SET_DIRECTORY_PIN_CHANNEL, NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const federationTarget = { scope: "remote" as const, instanceId: "m2-max" };
    const directoryKey = "directory:/fixture/git";
    const pin = handlers.get(NAVIGATION_SET_DIRECTORY_PIN_CHANNEL)!;
    const reorder = handlers.get(NAVIGATION_REORDER_DIRECTORY_PINS_CHANNEL)!;
    await expect(pin({}, { directoryKey, pinned: true, federationTarget }))
      .resolves.toEqual({ directoryKey, pinnedRank: "4096" });
    await expect(reorder({}, { move: { key: directoryKey, direction: "up" }, federationTarget }))
      .resolves.toEqual({ pinnedRanks: { [directoryKey]: "512" } });
    await expect(pin({}, { directoryKey, pinned: false, federationTarget }))
      .resolves.toEqual({ directoryKey, pinnedRank: undefined });
    expect(federationMock.runtime.remoteBackend.mock.calls).toEqual([[federationTarget], [federationTarget], [federationTarget]]);
    expect(federationMock.remoteBackend.setDirectoryPin.mock.calls).toEqual([
      [{ directoryKey, pinned: true }], [{ directoryKey, pinned: false }],
    ]);
    expect(federationMock.remoteBackend.reorderDirectoryPins).toHaveBeenCalledExactlyOnceWith({ move: { key: directoryKey, direction: "up" } });
  });

  it("keeps the selected owner and original cause in remote directory mark-read failures", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const target = { scope: "remote" as const, instanceId: "pwr_laptop" };
    const cause = "Owner state changed during the directory check (codex, thread/status/changed, thread busy-thread).";
    federationMock.runtime.remoteMarkNavigationDirectorySeen.mockRejectedValueOnce(new Error(cause));
    federationMock.runtime.navigationActionOwnerLabel.mockReturnValueOnce("Fixture Laptop");
    await expect(appServerService.markNavigationDirectorySeen({ directoryKey: "workspace:/scratch", federationTarget: target }))
      .rejects.toThrow(`Could not mark workspace:/scratch read on Fixture Laptop: ${cause}`);
    expect(federationMock.runtime.navigationActionOwnerLabel).toHaveBeenLastCalledWith(target);
  });

  it("reads exact persisted peer membership without repinning or listing navigation rows", async () => {
    const { NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const ref = { backend: "codex" as const, threadId: "off-page", target: { scope: "remote" as const, instanceId: "peer-laptop" } };
    hasRemoteThreadPin.mockClear();
    addRemoteThreadPinStore.mockClear();
    listRemoteThreadPins.mockClear();
    hasRemoteThreadPin.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const read = handlers.get(NAVIGATION_HAS_REMOTE_THREAD_PIN_CHANNEL)!;
    expect(await read({}, { ref })).toBe(true);
    expect(await read({}, { ref })).toBe(false);
    expect(hasRemoteThreadPin).toHaveBeenLastCalledWith({ ref });
    expect(addRemoteThreadPinStore).not.toHaveBeenCalled();
    expect(listRemoteThreadPins).not.toHaveBeenCalled();
    await expect(read({}, { ref: { ...ref, target: { scope: "local" } } })).rejects.toThrow("valid remote federation target");
    expect(hasRemoteThreadPin).toHaveBeenCalledTimes(2);
  });

  it("forwards the global search archive scope to peers as well as the local search", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const local: ThreadSearchResponse = {
      backend: "all", contentMode: "available", fetchedAt: 1, filters: {}, query: "archived example",
      results: [], searchedScopes: ["metadata"], semanticMode: "disabled", unavailableScopes: [],
    };
    const search = vi.fn(async () => local);
    const service = appServerService as unknown as { getThreadSearchService: () => Pick<ThreadSearchService, "search"> };
    const stub = vi.spyOn(service, "getThreadSearchService").mockReturnValue({ search });
    try {
      for (const includeArchived of [true, false]) {
        const request = { query: "archived example", filters: { includeArchived }, limit: 25 };
        const controller = new AbortController();
        const onProgress = vi.fn();
        federationMock.runtime.searchThreadContent.mockImplementationOnce(async (ownerRequest, localSearch, progress, signal) => {
          const response = await localSearch(ownerRequest, signal);
          progress?.(response);
          return response;
        });
        await expect(appServerService.searchThreads(request, onProgress, controller.signal)).resolves.toBe(local);
        expect(federationMock.runtime.searchThreadContent).toHaveBeenLastCalledWith(
          request, expect.any(Function), onProgress, controller.signal,
        );
        expect(search).toHaveBeenLastCalledWith(request, controller.signal);
        expect(onProgress).toHaveBeenCalledWith(local);
      }
    } finally {
      stub.mockRestore();
    }
  });

  // Historical owner materialization coverage is deliberately separate from IPC.
  const readLegacyOwnerMaterialization = async (_event: unknown, request?: GetNavigationSnapshotRequest) =>
    (await import("../shell/ipc/app-server")).appServerService.getNavigationSnapshot(request);
  const refreshOwnerMetadata = async () => {
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "ready" });
    await (await import("../shell/ipc/app-server")).startAppServerOwnerNavigation();
  };

  it("charges each review verification batch through the enabled owner's normal forge client", async () => {
    registerAppServerIpcHandlers();
    const { appServerService } = await import("../shell/ipc/app-server");
    const { GITHUB_PR_BATCH_SIZE } = await import("../pr-status/github-graphql-client");
    const service = appServerService as unknown as {
      getPrFetcher: () => unknown;
      takePrPollingToken: (source: string, keys: string[], threads: string[], reserve: number, bucket: string) => boolean;
    };
    const lookup = appServerService.reviewPullRequestLookup;
    expect(setReviewPullRequestLookup).toHaveBeenCalledWith(lookup);
    const prs = Array.from({ length: GITHUB_PR_BATCH_SIZE + 1 }, (_, index) => githubPr({
      org: "example", repo: "project", number: index + 1, state: "passing",
      url: `https://github.com/example/project/pull/${index + 1}`,
    }));
    const urls = prs.map((pr) => pr.url);
    const fetchPullRequests = vi.fn(async (refs: Array<{ number: number }>) => refs.map((ref) => prs[ref.number - 1]!));
    const fetcher = vi.spyOn(service, "getPrFetcher").mockReturnValue({ isProviderEnabled, fetchPullRequests });
    const token = vi.spyOn(service, "takePrPollingToken").mockReturnValue(true);
    try {
      isProviderEnabled.mockReturnValue(false);
      expect(await lookup.fetch(urls)).toEqual([]);
      isProviderEnabled.mockReturnValue(true);
      expect(await lookup.fetch([urls[0]!, "https://github.com/example/project/issues/3"])).toEqual([]);
      expect(token).not.toHaveBeenCalled();
      token.mockReturnValueOnce(false);
      expect(await lookup.fetch(urls)).toEqual([]);
      expect(fetchPullRequests).not.toHaveBeenCalled();
      expect(token).toHaveBeenCalledWith("Agent review verification", expect.any(Array), [], 0, "github:github.com");

      token.mockClear();
      expect(await lookup.fetch(urls)).toEqual(prs);
      expect(token).toHaveBeenCalledTimes(2);
      expect(fetchPullRequests).toHaveBeenCalledTimes(2);
      expect(fetchPullRequests.mock.calls.map(([refs]) => refs.length)).toEqual([GITHUB_PR_BATCH_SIZE, 1]);
      // A partial response, provider cooldown or denied second batch cannot provide merge evidence.
      fetchPullRequests.mockResolvedValueOnce([]);
      expect(await lookup.fetch(urls)).toEqual([]);
      token.mockReturnValueOnce(true).mockReturnValueOnce(false);
      expect(await lookup.fetch(urls)).toEqual([]);
      expect(fetchPullRequests).toHaveBeenCalledTimes(4);
    } finally {
      fetcher.mockRestore();
      token.mockRestore();
      isProviderEnabled.mockReturnValue(true);
    }
  });

  it("does not prime GitHub discovery while that forge is disabled", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      primeDiscoveryBranchLookups: (contexts: { branch: string; directoryPaths: string[] }[]) => Promise<void>;
      getPrGraphqlClient: () => unknown;
      getPrFetcher: () => unknown;
    };
    // Construct the inert adapters before guarding transport access.
    service.getPrFetcher();
    const transport = vi.spyOn(service, "getPrGraphqlClient").mockImplementation(() => {
      throw new Error("Disabled discovery must not access GraphQL");
    });
    isProviderEnabled.mockReturnValue(false);
    try {
      await expect(service.primeDiscoveryBranchLookups([
        { branch: "feature", directoryPaths: ["/fixture/repo"] },
      ])).resolves.toBeUndefined();
      expect(isProviderEnabled).toHaveBeenCalledWith("github");
      expect(transport).not.toHaveBeenCalled();
    } finally {
      transport.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32").each([
    { unanswered: true, keepsCadence: false },
    { unanswered: false, keepsCadence: true },
  ])("looks a thread up again soon only when discovery got no answer (unanswered: $unanswered)", async ({ unanswered, keepsCadence }) => {
    const { runGitCommand } = await import("../app-server/git-executable");
    const { observeForgeRepositoriesForDirectory } = await import("../pr-status/git-remote");
    const { appServerService } = await import("../shell/ipc/app-server");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-unanswered-discovery-"));
    const restore = isolateProcessGitEnvironment(cwd);
    onTestFinished(async () => {
      restore();
      await rm(cwd, { recursive: true, force: true });
    });
    await runGitCommand(cwd, ["init", "-b", "main"]);
    await runGitCommand(cwd, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--allow-empty", "-m", "fixture"]);
    await runGitCommand(cwd, ["remote", "add", "origin", "https://github.com/fixture/project.git"]);
    await runGitCommand(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    await runGitCommand(cwd, ["branch", "topic"]);
    await observeForgeRepositoriesForDirectory(cwd, "github");
    const service = appServerService as unknown as {
      primeDiscoveryBranchLookups: (contexts: object[]) => Promise<void>;
      prDiscoveryLastRefreshedAt: Map<string, number>;
      getPrGraphqlClient: () => unknown;
    };
    const fetchPullRequestsForBranches = vi.fn(async () => new Map());
    const transport = vi.spyOn(service, "getPrGraphqlClient").mockReturnValue({
      fetchPullRequestsForBranches,
      getCooldown: () => ({ until: Date.now() + 15_000, unanswered }),
    });
    onTestFinished(() => { transport.mockRestore(); });
    service.prDiscoveryLastRefreshedAt.set("codex:topic-thread", 1);
    service.prDiscoveryLastRefreshedAt.set("codex:other-thread", 1);

    await service.primeDiscoveryBranchLookups([
      { backend: "codex", threadId: "topic-thread", branch: "topic", directoryPaths: [cwd] },
    ]);
    expect(fetchPullRequestsForBranches).toHaveBeenCalledOnce();
    expect(service.prDiscoveryLastRefreshedAt.has("codex:topic-thread")).toBe(keepsCadence);
    expect(service.prDiscoveryLastRefreshedAt.has("codex:other-thread")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("shares verified checkout metadata within one scheduled discovery batch", async () => {
    const { runGitCommand } = await import("../app-server/git-executable");
    const { gitSubprocessDiagnostics } = await import("../diagnostics/git-subprocess-diagnostics");
    const { branchRefKey } = await import("../pr-status/github-graphql-client");
    const { observeForgeRepositoriesForDirectory } = await import("../pr-status/git-remote");
    const { appServerService } = await import("../shell/ipc/app-server");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-scheduled-discovery-"));
    const restore = isolateProcessGitEnvironment(cwd);
    onTestFinished(async () => {
      restore();
      await rm(cwd, { recursive: true, force: true });
    });
    await runGitCommand(cwd, ["init", "-b", "main", "--ref-format=files", "--object-format=sha1"]);
    await runGitCommand(cwd, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--allow-empty", "-m", "fixture"]);
    const remotes = ["origin", "upstream"];
    for (const remote of remotes) {
      await runGitCommand(cwd, ["remote", "add", remote, `https://github.com/fixture/${remote}.git`]);
      await runGitCommand(cwd, ["update-ref", `refs/remotes/${remote}/main`, "HEAD"]);
      await runGitCommand(cwd, ["symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`]);
    }
    const branches = ["topic", "main", "other"];
    for (const branch of ["topic", "other"]) await runGitCommand(cwd, ["branch", branch]);
    const singleton = path.join(cwd, "singleton");
    await mkdir(singleton);
    await runGitCommand(singleton, ["init", "-b", "main", "--ref-format=files", "--object-format=sha1"]);
    await runGitCommand(singleton, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "--allow-empty", "-m", "fixture"]);
    await runGitCommand(singleton, ["remote", "add", "origin", "https://github.com/fixture/singleton.git"]);
    await runGitCommand(singleton, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    await runGitCommand(singleton, ["branch", "single"]);
    await observeForgeRepositoriesForDirectory(singleton, "github");
    const service = appServerService as unknown as {
      primeDiscoveryBranchLookups: (contexts: { branch: string; directoryPaths: string[] }[]) => Promise<void>;
      getPrGraphqlClient: () => unknown;
      getPrFetcher: () => { isProviderEnabled: typeof isProviderEnabled; github: object };
    };
    const primeBranchLookup = vi.fn();
    const fetcher = vi.spyOn(service, "getPrFetcher").mockReturnValue({ isProviderEnabled, github: { primeBranchLookup } });
    const fetchPullRequestsForBranches = vi.fn(async (refs: Parameters<typeof branchRefKey>[0][]) =>
      new Map(refs.map((ref) => [branchRefKey(ref), []])));
    const transport = vi.spyOn(service, "getPrGraphqlClient").mockReturnValue({ fetchPullRequestsForBranches });
    const starts = vi.spyOn(gitSubprocessDiagnostics, "startGit");
    onTestFinished(() => { transport.mockRestore(); fetcher.mockRestore(); starts.mockRestore(); });

    await service.primeDiscoveryBranchLookups([
      ...branches.map((branch) => ({ branch, directoryPaths: [cwd] })),
      { branch: "single", directoryPaths: [singleton] },
      { branch: "single", directoryPaths: [singleton] },
    ]);
    expect(fetchPullRequestsForBranches).toHaveBeenCalledExactlyOnceWith(
      [
        ...["topic", "other"].flatMap((branch) => remotes.map((repo) => ({ branch, repo, owner: "fixture" }))),
        { branch: "single", repo: "singleton", owner: "fixture" },
      ],
    );
    expect(primeBranchLookup).toHaveBeenCalledExactlyOnceWith([
      ...["topic", "other"].map((branch) => ({
        cwd, branch, prs: [], repos: remotes.map((repo) => ({ host: "github.com", owner: "fixture", repo })),
      })),
      { cwd: singleton, branch: "single", prs: [], repos: [{ host: "github.com", owner: "fixture", repo: "singleton" }] },
    ]);
    expect(starts.mock.calls.filter(([directory]) => directory === cwd).map(([, args]) => args[0])).toEqual([
      "config", "rev-parse", "for-each-ref", "for-each-ref", "for-each-ref",
    ]);
    expect(starts.mock.calls.filter(([directory]) => directory === singleton).map(([, args]) => args[0])).toEqual([
      "remote", "symbolic-ref", "for-each-ref",
    ]);
  });

  beforeEach(() => {
    // Each test gets its own service. The last test's afterEach closed the
    // outgoing one, so its timers and subscriptions are already gone.
    resetAppServerServiceForTests();
    // Restore every mock's own implementation and drop unconsumed Once
    // values, so an override in one test cannot reach the next.
    vi.resetAllMocks();
    getCachedThreadSummary.mockReset();
    readLocalHeadPastPrHead.mockReset().mockResolvedValue(undefined);
    isIncompleteThreadList.mockReset().mockReturnValue(false);
    getStartupProviderRefreshStatus.mockReset();
    federationMock.runtime.stampRemoteNavigationQueryPage.mockReset().mockImplementation((_target, page) => page);
    isProviderEnabled.mockReturnValue(true);
    backendRegistryLifecycle.existing = true;
    backendRegistryLifecycle.get.mockClear();
    withThreadLifecycleMutation.mockClear();
    wakeHibernatedCheckoutOnOpen.mockClear();
    prAutomationSettings.state.backgroundPrPollingEnabled = true;
    prAutomationSettings.state.budgetPaused = false;
    prAutomationSettings.state.budgetPausedAt = 1_000;
    prAutomationSettings.state.pauseWhenBudgetEmpty = true;
    prAutomationSettings.state.prAutoDispatchAllowed = true;
    prAutomationSettings.state.budgetCapacity = 30;
    prAutomationSettings.state.budgetRefillPerMinute = 1;
    prAutomationSettings.resetConfigWrittenListeners();
    prAutomationSettings.subscribe.mockClear();
    prAutomationSettings.read.mockClear();
    prAutomationSettings.readSettings.mockClear();
    handlers.clear();
    archiveThread.mockClear();
    restoreThread.mockClear();
    archiveWorktree.mockClear();
    restoreWorktree.mockClear();
    handoffThreadWorkspace.mockClear();
    renameThread.mockClear();
    federationMock.remoteBackend.renameThread.mockClear();
    federationMock.remoteBackend.archiveThread.mockClear();
    federationMock.remoteBackend.markThreadSeen.mockClear();
    federationMock.remoteBackend.setThreadReaction.mockClear();
    federationMock.remoteBackend.setThreadParent.mockClear();
    federationMock.remoteBackend.refreshThreadPullRequests.mockClear();
    federationMock.remoteBackend.refreshDirectoryGitStatuses.mockClear();
    federationMock.remoteBackend.ensureDirectoryLaunchpad.mockReset();
    federationMock.remoteBackend.listBackends.mockReset();
    federationMock.remoteBackend.listRecentFileReferences.mockReset();
    federationMock.remoteBackend.recordRecentFileReferences.mockReset();
    federationMock.remoteBackend.attachDirectoryToThread.mockReset();
    federationMock.remoteBackend.listWorktreeUnpublishedCommits.mockClear();
    federationMock.remoteBackend.getWorktreeUnpublishedCommitDiff.mockClear();
    federationMock.runtime.remoteBackend.mockClear();
    federationMock.runtime.searchThreadContent.mockReset();
    federationMock.runtime.connectedPeerTargets.mockReset();
    federationMock.runtime.connectedPeerTargets.mockReturnValue([]);
    federationMock.runtime.remoteTargetSupportsCapability.mockReset();
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(true);
    federationMock.runtime.hydrateThreadMessageOrigins.mockClear();
    federationMock.runtime.remoteNavigationSnapshot.mockReset();
    federationMock.runtime.ungroupRemoteChildrenOfArchivedThread.mockClear();
    federationMock.remoteThreadSummaries.invalidate.mockClear();
    federationMock.remoteThreadSummaries.searchForJump.mockReset();
    federationMock.remoteThreadSummaries.searchForJump.mockResolvedValue({
      results: [],
    });
    listRemoteThreadPins.mockReset();
    listRemoteThreadPins.mockResolvedValue([]);
    updateRemoteThreadPinSnapshots.mockClear();
    listThreads.mockClear();
    readThread.mockClear();
    getThreadTranscriptImageRoots.mockClear();
    reconcileNavigationSnapshot.mockClear();
    readNavigationQueryIndex.mockClear();
    rememberCompleteNavigationSnapshot.mockClear();
    readDirectoryStatuses.mockClear();
    readDirectoryStatusEntries.mockClear();
    invalidateDirectoryStatus.mockClear();
    readDirectoryGitStatusCache.mockClear();
    readDirectoryGitStatusCache.mockResolvedValue({});
    writeDirectoryGitStatusCacheEntry.mockClear();
    readThreadGitWorkingStateCache.mockClear();
    readThreadGitWorkingStateCache.mockResolvedValue({});
    writeThreadGitWorkingStateCacheEntry.mockClear();
    hydrateThreadGitWorkingStates.mockClear();
    hydrateThreadGitWorkingStates.mockImplementation(
      async (threads: AppServerThreadSummary[]) => threads,
    );
    refreshThreadGitWorkingStates.mockClear();
    threadGitWorkingStateRefreshRound = undefined;
    scheduleWorktreeGitWorkingStateRefresh.mockClear();
    pendingFocusedWorkingStatePaths.clear();
    threadGitWorkingStateCache.clear();
    threadGitWorkingStateCacheLoaded = false;
    getThreadGitWorkingStateCache.mockClear();
    loadThreadGitWorkingStateCache.mockClear();
    rememberThreadGitWorkingStateCacheEntry.mockClear();
    readWorktreeWorkingStateEntries.mockClear();
    resolveEditCommitStates.mockClear();
    releaseEditCommitResolve = undefined;
    invalidateWorktreeWorkingState.mockClear();
    onEvent.mockClear();
    registryEventListeners.length = 0;
    publishLocalEvent.mockClear();
    withThreadWorkspaceMutation.mockClear();
    setThreadPullRequestStatusToolHandler.mockClear();
    setThreadPullRequestCanonicalizer.mockClear();
    setReviewPullRequestLookup.mockClear();
    setStackThreadActivityReader.mockClear();
    setLocalPullRequestAuthorityResolver.mockClear();
    setThreadPullRequestWatchToolHandler.mockClear();
    setThreadDependencyToolHandler.mockClear();
    setThreadDependenciesPeerHandler.mockClear();
    setThreadMaintenanceToolHandler.mockClear();
    setThreadPrAutoDispatchHandler.mockClear();
    setThreadPullRequestDetachHandler.mockClear();
    setThreadPrWatchesPeerHandler.mockClear();
    setThreadPullRequestRefreshHandler.mockClear();
    setThreadGitWorkingStateRefreshHandler.mockClear();
    setDirectoryGitStatusWriter.mockClear();
    setThreadPrAutoDispatchBatch.mockClear();
    ensureDirectoryLaunchpad.mockClear();
    updateDirectoryLaunchpad.mockClear();
    resetDirectoryLaunchpad.mockClear();
    markThreadSeen.mockClear();
    setThreadReactionOverlay.mockClear();
    setDirectoryThreadsCollapsedOverlay.mockClear();
    setRemoteDirectoryThreadsCollapsedOverlay.mockClear();
    readRemoteDirectoryOverlays.mockReset();
    readRemoteDirectoryOverlays.mockResolvedValue({});
    registerDirectoryFromDiskService.mockClear();
    addLinkedDirectory.mockClear();
    removeLinkedDirectory.mockClear();
    getThreadOverlayState.mockReset();
    getThreadOverlayState.mockResolvedValue(undefined);
    readNavigationPullRequests.mockReset();
    readDetachedThreadPullRequests.mockReset();
    readDetachedThreadPullRequests.mockReturnValue({});
    getThreadOverlayStates.mockReset();
    getThreadOverlayStates.mockResolvedValue({});
    setThreadPullRequests.mockClear();
    addThreadPullRequestReference.mockClear();
    getPrAutoDispatchCandidateWinner.mockReset();
    getPrAutoDispatchCandidateWinner.mockResolvedValue(undefined);
    readPrStatusCache.mockReset();
    readPrStatusCache.mockResolvedValue({});
    writePrStatusCacheEntries.mockClear();
    readPrLookupCache.mockReset();
    readPrLookupCache.mockResolvedValue({});
    writePrLookupCacheEntry.mockClear();
    resetThreadPrAutoDispatchForOperator.mockClear();
    getPrAutoDispatchBudgetStatus.mockClear();
    resumePrAutoDispatchBudget.mockClear();
    scheduleThreadPrAutoDispatch.mockClear();
    beginThreadPrAutoDispatch.mockClear();
    refundThreadPrAutoDispatch.mockClear();
    renewThreadPrAutoDispatchLease.mockClear();
    finishThreadPrAutoDispatch.mockClear();
    cancelThreadPrAutoDispatch.mockClear();
    cancelPendingThreadPrAutoDispatchForPr.mockClear();
    resolveThreadPrAutoDispatchIncident.mockClear();
    getThreadPrAutoDispatchPending.mockClear();
    listPendingThreadPrAutoDispatches.mockClear();
    recoverOrphanedThreadPrAutoDispatches.mockClear();
    registerThreadPrStatusWatch.mockClear();
    claimThreadPrStatusWatches.mockClear();
    releaseThreadPrStatusWatch.mockClear();
    renewThreadPrStatusWatchLease.mockClear();
    finishThreadPrStatusWatch.mockClear();
    advanceThreadPrStatusWatches.mockClear();
    listActiveThreadPrStatusWatches.mockClear();
    cancelThreadPrStatusWatchesForPr.mockClear();
    isGhAvailable.mockClear();
    isGhAvailable.mockResolvedValue(true);
    invalidateGhCaches.mockClear();
    getAuthStatus.mockClear();
    fetchPullRequestByUrl.mockReset();
    fetchPullRequestByUrl.mockResolvedValue(undefined);
    detectPullRequestsForThread.mockReset();
    detectPullRequestsForThread.mockResolvedValue([]);
    resolveGitHubRepoForDirectory.mockReset();
    resolveGitHubRepoForDirectory.mockResolvedValue(undefined);
    resolveGitHubReposForDirectory.mockReset();
    resolveGitHubReposForDirectory.mockResolvedValue([]);
    mockAppServerLog.debug.mockClear();
    mockAppServerLog.error.mockClear();
    mockAppServerLog.info.mockClear();
    mockAppServerLog.warn.mockClear();
    prAutoDispatchBudgetStatusSend.mockClear();
  });

  afterEach(async () => {
    await disposeAppServerIpcHandlers();
    overlayStoreFixture.stable = undefined;
  });

  it("releases retained navigation reads before another owner changes the clock", async () => {
    const { loadLocalNavigationQueryIndex } = await import("../app-server/navigation-query-source");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const unsubscribe = vi.fn();
    registerAppServerIpcHandlers();
    const registry = getDesktopBackendRegistry();
    onEvent.mockImplementationOnce(() => unsubscribe);
    // Advance timers independently of the next fixture's fixed Date.now().
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_797_575_201_966);
    const schedule = vi.spyOn(globalThis, "setTimeout");
    try {
      await loadLocalNavigationQueryIndex({ registry, callerReason: "owner-disposal" });
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledWith(expect.any(Function), 1_000);
      await disposeAppServerIpcHandlers();
      const released = unsubscribe.mock.calls.length;
      schedule.mockClear();
      now.mockReturnValue(20_000_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(schedule.mock.calls.map(([, delay]) => delay)).toEqual([]);
      expect(released).toBe(1);
    } finally {
      schedule.mockRestore();
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not construct a backend registry during disposal", async () => {
    backendRegistryLifecycle.existing = false;

    await disposeAppServerIpcHandlers();

    expect(backendRegistryLifecycle.get).not.toHaveBeenCalled();
  });

  it("delivers jump-search progress only to the invoking renderer and request", async () => {
    const {
      FEDERATION_JUMP_SEARCH_CHANNEL,
      FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL,
    } = await import("../../shared/ipc");
    const searchForJump = federationMock.remoteThreadSummaries.searchForJump;
    searchForJump.mockRejectedValue(new Error("Legacy navigation search must not run."));
    const firstSend = vi.fn();
    const secondSend = vi.fn();
    const firstSender = { isDestroyed: () => false, send: firstSend };
    const secondSender = { isDestroyed: () => false, send: secondSend };
    registerAppServerIpcHandlers();
    const handler = handlers.get(FEDERATION_JUMP_SEARCH_CHANNEL);

    await Promise.all([
      handler?.(
        { sender: firstSender },
        41,
        { query: "first", limit: 8 },
      ),
      handler?.(
        { sender: secondSender },
        73,
        { query: "second", limit: 8 },
      ),
    ]);

    expect(firstSend).toHaveBeenCalledExactlyOnceWith(
      FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL,
      expect.objectContaining({ requestId: 41 }),
    );
    expect(secondSend).toHaveBeenCalledExactlyOnceWith(
      FEDERATION_JUMP_SEARCH_PROGRESS_CHANNEL,
      expect.objectContaining({ requestId: 73 }),
    );
    expect(searchForJump).not.toHaveBeenCalled();
  });

  it("sends the bundled Git LFS advisory to subscribed renderers", async () => {
    const { BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL } = await import("../../shared/ipc");
    const { noteBundledGitCommand, setBundledGitLfsAdvisory } = await import(
      "../bundled-git-lfs-advisory"
    );
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-lfs-advisory-ipc-"));
    const repository = path.join(root, "repo");
    try {
      await mkdir(path.join(repository, ".git", "hooks"), { recursive: true });
      await writeFile(path.join(repository, ".git", "hooks", "pre-push"), 'git lfs pre-push "$@"\n');
      // An empty PATH: no git-lfs for the operator's own shell to find.
      await mkdir(path.join(root, "bin"));
      prAutoDispatchBudgetStatusSend.mockClear();
      // Registering the handlers is what installs the publisher.
      registerAppServerIpcHandlers();
      noteBundledGitCommand(repository, ["checkout", "main"], { PATH: path.join(root, "bin") });
      expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledExactlyOnceWith(
        BUNDLED_GIT_LFS_ADVISORY_EVENT_CHANNEL,
        { occurredAt: expect.any(Number), repositoryPath: repository },
      );
    } finally {
      setBundledGitLfsAdvisory(undefined);
      prAutoDispatchBudgetStatusSend.mockClear();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("routes notice acknowledgement only from a subscribed renderer", async () => {
    const { GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL } = await import("../../shared/ipc");
    const { subscribersForChannel } = await import("../shell/window-channels");
    const { appServerService } = await import("../shell/ipc/app-server");
    const sender = subscribersForChannel("test")[0]!;
    const acknowledge = vi.spyOn(appServerService, "acknowledgeGithubPrAuthenticationNotice")
      .mockImplementation(() => {});
    registerAppServerIpcHandlers();
    const handler = handlers.get(GITHUB_PR_AUTHENTICATION_FAILURE_ACK_CHANNEL);
    expect(handler).toBeDefined();
    try {
      vi.mocked(subscribersForChannel).mockReturnValueOnce([sender]);
      await handler?.({ sender });
      expect(acknowledge).toHaveBeenCalledTimes(1);
      vi.mocked(subscribersForChannel).mockReturnValueOnce([sender]);
      await handler?.({ sender: {} });
      expect(acknowledge).toHaveBeenCalledTimes(1);
      // A remote federation viewer (id === 999 in the shell/window mock) cannot
      // acknowledge this machine's GitHub CLI auth notice even if subscribed.
      const remoteSender = { id: 999 };
      vi.mocked(subscribersForChannel).mockReturnValueOnce([remoteSender as never]);
      await handler?.({ sender: remoteSender });
      expect(acknowledge).toHaveBeenCalledTimes(1);
    } finally {
      acknowledge.mockRestore();
    }
  });

  it("isolates local PR auto-dispatch budget and bundled Git LFS ack IPC from remote federation viewers", async () => {
    const {
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
      APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL,
      BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL,
    } = await import("../../shared/ipc");
    const { subscribersForChannel } = await import("../shell/window-channels");
    const { appServerService } = await import("../shell/ipc/app-server");
    const getBudget = vi.spyOn(appServerService, "getPrAutoDispatchBudgetStatus");
    const resumeBudget = vi.spyOn(appServerService, "resumePrAutoDispatchBudget");
    const ackLfs = vi.spyOn(appServerService, "acknowledgeBundledGitLfsAdvisory")
      .mockImplementation(() => {});
    registerAppServerIpcHandlers();
    const remoteSender = { id: 999 };
    try {
      await expect(
        handlers.get(APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL)?.({ sender: remoteSender }),
      ).resolves.toEqual({ availableTokens: 0, capacity: 0, refillPerMinute: 0, paused: false });
      expect(getBudget).not.toHaveBeenCalled();

      await expect(
        handlers.get(APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL)?.({ sender: remoteSender }),
      ).rejects.toThrow("A remote window cannot resume this machine's PR auto-dispatch budget.");
      expect(resumeBudget).not.toHaveBeenCalled();

      vi.mocked(subscribersForChannel).mockReturnValueOnce([remoteSender as never]);
      await handlers.get(BUNDLED_GIT_LFS_ADVISORY_ACK_CHANNEL)?.({ sender: remoteSender });
      expect(ackLfs).not.toHaveBeenCalled();
    } finally {
      getBudget.mockRestore();
      resumeBudget.mockRestore();
      ackLfs.mockRestore();
    }
  });

  it("invalidates the GraphQL token during an auth recheck", async () => {
    const { GithubGraphqlPrClient } = await import(
      "../pr-status/github-graphql-client"
    );
    const invalidateToken = vi.spyOn(
      GithubGraphqlPrClient.prototype,
      "invalidateToken",
    );
    const { NAVIGATION_GET_GH_STATUS_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();

    try {
      await handlers.get(NAVIGATION_GET_GH_STATUS_CHANNEL)?.({}, {
        recheck: true,
      });

      expect(invalidateGhCaches).toHaveBeenCalledTimes(1);
      expect(invalidateToken).toHaveBeenCalledTimes(1);
      expect(getAuthStatus).toHaveBeenCalledTimes(1);
    } finally {
      invalidateToken.mockRestore();
    }
  });

  it("identifies explicitly selected extensionless PDFs by their magic bytes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-pdf-ipc-"));
    const pdfPath = path.join(root, "Jeep");
    const nonPdfPath = path.join(root, "notes.pdf");
    await writeFile(pdfPath, "%PDF-1.7\n");
    await writeFile(nonPdfPath, "not a PDF");
    try {
      const { NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL } = await import(
        "../../shared/ipc"
      );
      registerAppServerIpcHandlers();

      await expect(
        handlers.get(NAVIGATION_INSPECT_PDF_REFERENCE_PATHS_CHANNEL)?.({}, {
          paths: [pdfPath, nonPdfPath],
        }),
      ).resolves.toEqual({
        filePaths: [pdfPath, nonPdfPath],
        pdfPaths: [pdfPath],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("renders and revalidates an explicit Composer PDF preview without caching it main-side", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-pdf-preview-ipc-"));
    const pdfPath = path.join(root, "Jeep");
    const nonPdfPath = path.join(root, "notes.pdf");
    const fixture = await readFile(
      fileURLToPath(
        new URL("./fixtures/pdf/jeep-sticker-page-size.pdf", import.meta.url),
      ),
    );
    await writeFile(pdfPath, fixture);
    await writeFile(nonPdfPath, "not a PDF");
    try {
      const { NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL } = await import(
        "../../shared/ipc"
      );
      registerAppServerIpcHandlers();

      const handler = handlers.get(NAVIGATION_RENDER_COMPOSER_PDF_PREVIEW_CHANNEL);
      expect(handler).toBeDefined();
      const initial = await handler!({}, { path: pdfPath });
      expect(initial).toMatchObject({
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
        fileIdentity: expect.any(String),
        pageCount: 1,
        unchanged: false,
      });
      const initialIdentity = (initial as { fileIdentity: string }).fileIdentity;

      await expect(
        handler!({}, { knownFileIdentity: initialIdentity, path: pdfPath }),
      ).resolves.toEqual({
        fileIdentity: initialIdentity,
        unchanged: true,
      });

      await writeFile(pdfPath, Buffer.concat([fixture, Buffer.from("\n% preview mutation\n")]));
      const changed = await handler!({}, {
        knownFileIdentity: initialIdentity,
        path: pdfPath,
      });
      expect(changed).toMatchObject({
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
        unchanged: false,
      });
      expect((changed as { fileIdentity: string }).fileIdentity).not.toBe(initialIdentity);
      await expect(handler!({}, { path: nonPdfPath })).rejects.toThrow(
        "no longer a PDF",
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("routes remote PDF reads to the owning peer and guards local reads to retained copies", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-read-transcript-pdf-ipc-"));
    const outside = path.join(root, "outside.pdf");
    await writeFile(outside, "%PDF-1.7\n");
    try {
      const { NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL } = await import("../../shared/ipc");
      registerAppServerIpcHandlers();
      const handler = handlers.get(NAVIGATION_READ_TRANSCRIPT_PDF_CHANNEL);
      expect(handler).toBeDefined();

      const remoteTarget = { scope: "remote" as const, instanceId: "peer-1" };
      const remotePath = "/owner/state/thread-assets/claude/t1/abc/Resume.pdf";
      const senderListeners = new Map<string, () => void>();
      const sender = {
        id: 1,
        once: vi.fn((event: string, listener: () => void) => {
          senderListeners.set(event, listener);
        }),
        off: vi.fn((event: string) => {
          senderListeners.delete(event);
        }),
      };
      const remoteResponse = await handler!(
        { sender },
        { path: remotePath, federationTarget: remoteTarget },
      );
      expect(remoteResponse).toEqual({ data: new Uint8Array([37, 80, 68, 70, 45]) });
      expect(federationMock.remoteBackend.readTranscriptPdfBytes).toHaveBeenCalledWith(
        { path: remotePath },
        { signal: expect.any(AbortSignal) },
      );
      expect(sender.off).toHaveBeenCalledWith("destroyed", expect.any(Function));

      // Destroying the Files window aborts an in-flight federated PDF read.
      let capturedSignal: AbortSignal | undefined;
      federationMock.remoteBackend.readTranscriptPdfBytes.mockImplementationOnce(
        async (_req: unknown, options?: { signal?: AbortSignal }) => {
          capturedSignal = options?.signal;
          return await new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => {
              reject(options.signal?.reason ?? new Error("aborted"));
            }, { once: true });
          });
        },
      );
      const inFlight = handler!(
        { sender },
        { path: remotePath, federationTarget: remoteTarget },
      );
      expect(capturedSignal?.aborted).toBe(false);
      senderListeners.get("destroyed")?.();
      await expect(inFlight).rejects.toThrow("PDF viewer window closed.");
      expect(capturedSignal?.aborted).toBe(true);

      // A federation window without a remote target is never served local disk.
      await expect(handler!({ sender: { id: 999 } }, { path: outside }))
        .rejects.toThrow("Remote attachments cannot be read on the viewing instance.");
      // A local window still gets only a retained copy, never an arbitrary PDF.
      await expect(handler!({ sender: { id: 1 } }, { path: outside }))
        .rejects.toThrow("Only attachments retained with a thread");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("pushes Codex restart status to local windows and restarts only for them", async () => {
    const {
      APP_SERVER_RESTART_CODEX_CHANNEL,
      CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
    } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    // Re-registering replaces the subscription instead of stacking it.
    registerAppServerIpcHandlers();
    expect(codexRestartStatus.listeners.size).toBe(1);
    prAutoDispatchBudgetStatusSend.mockClear();
    const stopped = {
      stopped: true,
      stoppedAt: 1_000,
      exits: 5,
      windowMs: 600_000,
      lastExit: { code: 1, signal: null },
    };
    for (const listener of codexRestartStatus.listeners) listener(stopped);
    expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledExactlyOnceWith(
      CODEX_RESTART_STATUS_CHANGED_EVENT_CHANNEL,
      stopped,
    );

    const restart = handlers.get(APP_SERVER_RESTART_CODEX_CHANNEL);
    await expect(restart?.({ sender: { id: 999 } })).rejects.toThrow("remote window");
    expect(codexRestartStatus.restart).not.toHaveBeenCalled();
    await expect(restart?.({ sender: { id: 1 } }))
      .resolves.toEqual({ status: { stopped: false } });
    expect(codexRestartStatus.restart).toHaveBeenCalledTimes(1);
  });

  it("pushes archive sweep status to local windows and sweeps only for them", async () => {
    const {
      APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL,
      APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL,
      THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
    } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    registerAppServerIpcHandlers();
    expect(archiveSweepStatus.listeners.size).toBe(1);
    prAutoDispatchBudgetStatusSend.mockClear();
    const running = { running: true, startedAt: 1_000, archived: 0, deleted: 0, failed: 0 };
    for (const listener of archiveSweepStatus.listeners) listener(running);
    expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledExactlyOnceWith(
      THREAD_ARCHIVE_SWEEP_STATUS_CHANGED_EVENT_CHANNEL,
      running,
    );

    const read = handlers.get(APP_SERVER_GET_THREAD_ARCHIVE_SWEEP_STATUS_CHANNEL);
    expect(() => read?.({ sender: { id: 999 } })).toThrow("remote window");
    expect(read?.({ sender: { id: 1 } })).toEqual(archiveSweepStatus.current);
    const run = handlers.get(APP_SERVER_RUN_THREAD_ARCHIVE_SWEEP_CHANNEL);
    await expect(run?.({ sender: { id: 999 } })).rejects.toThrow("remote window");
    expect(archiveSweepStatus.sweep).not.toHaveBeenCalled();
    await expect(run?.({ sender: { id: 1 } })).resolves.toEqual(archiveSweepStatus.current);
    expect(archiveSweepStatus.sweep).toHaveBeenCalledTimes(1);
  });

  it("registers main-process PR auto-dispatch handlers", async () => {

    registerAppServerIpcHandlers();

    expect(setThreadPrAutoDispatchHandler).toHaveBeenCalledWith({
      preferenceChanged: expect.any(Function),
      preferencesChanged: expect.any(Function),
      cancelPending: expect.any(Function),
      pullRequestChanged: expect.any(Function),
      lockChanged: expect.any(Function),
      sendPendingNow: expect.any(Function),
      inspect: expect.any(Function),
    });
    // One PR's switch reaches the service, never the thread's own preference.
    const { appServerService } = await import("../shell/ipc/app-server");
    const perPr = vi.spyOn(appServerService, "setThreadPullRequestAutoFix").mockResolvedValue();
    const thread = vi.spyOn(appServerService, "handleThreadPrAutoDispatchPreference");
    const request = { backend: "codex" as const, threadId: "t", prKey: "github.com/upstream/app#7", enabled: false };
    await setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0].pullRequestChanged(request);
    expect(perPr).toHaveBeenCalledWith(request);
    expect(thread).not.toHaveBeenCalled();
    perPr.mockRestore();
    thread.mockRestore();
    expect(setThreadPullRequestWatchToolHandler).toHaveBeenCalledWith(
      expect.any(Function),
    );
    expect(setThreadDependencyToolHandler).toHaveBeenCalledWith(expect.any(Function));
    expect(setThreadPullRequestCanonicalizer).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it("guards dependency IPC against malformed consumers", async () => {
    registerAppServerIpcHandlers();
    const handler = handlers.get("thread:dependencies")!;
    await expect(handler({ sender: { id: 1 } }, { action: "create", backend: "codex", threadId: "" })).rejects.toThrow("waiting threadId");
    // The operator's dialog must write the plan down too, not only agents.
    await expect(handler({ sender: { id: 1 } }, {
      action: "create", backend: "codex", threadId: "waiting",
      conditions: [{ backend: "codex", threadId: "prerequisite", when: "turn_completed" }], continuation: "  ",
    })).rejects.toThrow("Write what this thread should do");
    // Explicit blank continuations and operator reminders are never defaulted,
    // even for a single self merge_build condition.
    await expect(handler({ sender: { id: 1 } }, {
      action: "create", backend: "codex", threadId: "waiting",
      conditions: [{ backend: "codex", threadId: "waiting", when: "merge_build" }], continuation: "  ",
    })).rejects.toThrow("Write what this thread should do");
    await expect(handler({ sender: { id: 1 } }, {
      action: "create", backend: "codex", threadId: "waiting", deliver: "operator",
      conditions: [{ backend: "codex", threadId: "waiting", when: "merge_build" }],
    })).rejects.toThrow("Write what this thread should do");
    // A legacy operator/peer self merge_build watch (v1.5.1 omitted continuation)
    // injects the default continuation before reaching coordinator.manage.
    const { appServerService } = await import("../shell/ipc/app-server");
    const internal = appServerService as unknown as {
      backgroundPrPollingEnabled: boolean;
      readDependencyThread: (condition: unknown) => Promise<unknown>;
      getThreadDependencyCoordinator: () => { manage: (request: Record<string, unknown>) => Promise<{ dependencies: [] }> };
    };
    const manage = vi.fn(async () => ({ dependencies: [] as [] }));
    const previousPolling = internal.backgroundPrPollingEnabled;
    internal.backgroundPrPollingEnabled = true;
    const readSpy = vi.spyOn(internal, "readDependencyThread").mockResolvedValue({ turns: [], prs: [] });
    const coordSpy = vi.spyOn(internal, "getThreadDependencyCoordinator").mockReturnValue({ manage });
    try {
      await expect(handler({ sender: { id: 1 } }, {
        action: "create", backend: "codex", threadId: "waiting",
        conditions: [{ backend: "codex", threadId: "waiting", when: "merge_build" }],
      })).resolves.toEqual({ dependencies: [] });
      expect(manage).toHaveBeenCalledWith(
        expect.objectContaining({ continuation: "Report the merge build result." }),
        undefined,
        "operator",
      );
    } finally {
      internal.backgroundPrPollingEnabled = previousPolling;
      readSpy.mockRestore();
      coordSpy.mockRestore();
    }
    const tool = setThreadDependencyToolHandler.mock.calls.at(-1)?.[0];
    await expect(tool({ action: "create", backend: "codex", threadId: "" })).resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    await expect(tool({
      action: "create", backend: "codex", threadId: "waiting",
      conditions: [{ backend: "codex", threadId: "waiting", when: "merge_build" }],
    }, undefined, "agent:codex:waiting")).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("Write what this thread should do") } });
  });

  it("lists every active registration for sidebar status", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    registerAppServerIpcHandlers();
    const handler = handlers.get("thread:dependencies")!;
    const waiting = { id: "waiting-1", backend: "codex", threadId: "consumer", status: "waiting" };
    // Before a profile's state opens, the listing is empty rather than an error.
    const closed = vi.spyOn(appState, "getAppStateMode").mockReturnValue(null);
    await expect(handler({ sender: { id: 1 } }, { action: "active" })).resolves.toEqual({ dependencies: [] });
    closed.mockRestore();
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const agent = { active: vi.fn(() => [waiting]) } as unknown as import("../app-server/thread-dependency-coordinator").ThreadDependencyCoordinator;
    const service = appServerService as unknown as { getThreadDependencyCoordinator: () => typeof agent };
    const coordinator = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue(agent);
    try {
      await expect(handler({ sender: { id: 1 } }, { action: "active" })).resolves.toEqual({ dependencies: [waiting] });
    } finally {
      coordinator.mockRestore(); mode.mockRestore();
    }
  });

  it.each(["completed", "interrupted", "cancelled", undefined] as const)("uses prerequisite terminal status %s instead of the completion method", async (status) => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { StateDb } = await import("../state/state-db");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { ThreadDependencyCoordinator } = await import("../app-server/thread-dependency-coordinator");
    const db = StateDb.open(":memory:");
    const store = new ThreadDependencyStore(db.raw);
    const submit = vi.fn(async (_request: unknown) => ({ status: "started" as const, turnId: "continuation" }));
    const agent = new ThreadDependencyCoordinator({
      store, submit, changed: async () => undefined,
      readThread: async (condition) => ({
        turns: condition.threadId === "prerequisite" ? [{ id: "watched", status: "interrupted" as const }] : [], prs: [],
      }),
    });
    // Registration pins an in-flight turn. The provider history is the fallback
    // when an older notification contains no terminal metadata.
    const item = store.register({ id: "terminal-status", backend: "codex", threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "prerequisite", when: "turn_completed", turnId: "watched" }],
      mode: "all", onFailure: "notify", status: "waiting", evidence: [], createdAt: 1, updatedAt: 1,
    });
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const service = appServerService as unknown as { getThreadDependencyCoordinator: () => typeof agent };
    const coordinator = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue(agent);
    try {
      // Older/raw provider notifications can omit the required turn payload.
      const notification = {
        method: "turn/completed", params: { threadId: "prerequisite", turnId: "watched",
          ...(status ? { turn: { id: "watched", status, output: [] } } : {}),
        },
      } as AppServerNotification;
      appServerService.handleAgentEventForDependencies({ backend: "codex", notification });
      await agent.reconcile();
      const outcome = status === "completed" ? "success" : "failure";
      expect(store.get("codex", "consumer", item.id)).toMatchObject({ status: "delivered", outcome });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0][0]).toMatchObject({ input: [{ type: "text", text: expect.stringContaining(
        outcome === "success" ? "Continue the previously authorized work" : "Do not bypass the dependency or begin dependent work",
      ) }] });
    } finally {
      coordinator.mockRestore(); mode.mockRestore(); db.close();
    }
  });

  it("decides the waits on an archived thread and marks peers' waits on it done", async () => {
    // Archive ends a prerequisite thread. Before the fix nothing reacted, and a
    // wait on its PR read "Waiting for a primary-workspace PR" forever.
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { THREAD_DEPENDENCY_ARCHIVED_REASON } = await import("../app-server/thread-dependency-coordinator");
    const handleThreadEvent = vi.fn(async () => undefined);
    const agent = { handleThreadEvent } as unknown as import("../app-server/thread-dependency-coordinator").ThreadDependencyCoordinator;
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const service = appServerService as unknown as {
      getThreadDependencyCoordinator: () => typeof agent;
      markPeerWaitsOnEndedThreadsDone: (isEnded: (thread: { backend: string; threadId: string }) => boolean | Promise<boolean>, note: string) => Promise<void>;
    };
    const coordinator = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue(agent);
    const peers = vi.spyOn(service, "markPeerWaitsOnEndedThreadsDone").mockResolvedValue(undefined);
    try {
      // A burst of archives (Archive Settled) lists each peer once.
      for (const threadId of ["worker", "second-worker"]) {
        appServerService.handleAgentEventForDependencies({ backend: "claude", notification: {
          method: "thread/archived", params: { threadId },
        } as AppServerNotification });
      }
      await vi.waitFor(() => expect(peers).toHaveBeenCalled());
      expect(peers).toHaveBeenCalledTimes(1);
      expect(handleThreadEvent.mock.calls).toEqual([[{ backend: "claude", threadId: "worker" }], [{ backend: "claude", threadId: "second-worker" }]]);
      const [isEnded, note] = peers.mock.calls[0]!;
      expect(note).toBe(THREAD_DEPENDENCY_ARCHIVED_REASON);
      expect(await Promise.all(["worker", "second-worker", "other"].map(async (threadId) => await isEnded({ backend: "claude", threadId }))))
        .toEqual([true, true, false]);
    } finally {
      coordinator.mockRestore(); peers.mockRestore(); mode.mockRestore();
    }
  });

  it("retries a ready continuation when its locked consumer is unlocked", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const handleThreadEvent = vi.fn(async () => undefined);
    const agent = { handleThreadEvent } as unknown as import("../app-server/thread-dependency-coordinator").ThreadDependencyCoordinator;
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const service = appServerService as unknown as { getThreadDependencyCoordinator: () => typeof agent };
    const coordinator = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue(agent);
    try {
      appServerService.handleAgentEventForDependencies({ backend: "codex", notification: {
        method: "thread/lock/updated", params: { threadId: "consumer", lock: { note: "parked", lockedAt: 1 } },
      } as AppServerNotification });
      expect(handleThreadEvent).not.toHaveBeenCalled();
      appServerService.handleAgentEventForDependencies({ backend: "codex", notification: {
        method: "thread/lock/updated", params: { threadId: "consumer" },
      } as AppServerNotification });
      expect(handleThreadEvent).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "consumer" }, undefined, true);
    } finally {
      coordinator.mockRestore(); mode.mockRestore();
    }
  });

  it("asks the PR poller to re-read a Continue After wait's PRs under the keys its targets use", async () => {
    // The coordinator's model test fakes this hop. A key the poller does not
    // list would make every forced read a silent no-op.
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      prPollingScheduler?: { refreshNow: (prKeys: readonly string[]) => Promise<void> };
      backgroundPrPollingEnabled: boolean;
      refreshDependencyPrStatus: (request: { check: readonly string[]; read: readonly string[] }) => Promise<{ prUrl: string; reason: string }[]>;
      collectPrPollTargetsWithWatches: () => Promise<{ prKey: string }[]>;
      dependencyPollSnapshot?: unknown;
    };
    const previous = { scheduler: service.prPollingScheduler, polling: service.backgroundPrPollingEnabled };
    const refreshNow = vi.fn(async (_prKeys: readonly string[]) => undefined);
    service.prPollingScheduler = { refreshNow };
    service.dependencyPollSnapshot = undefined;
    const pr: PrSummary = { provider: "github.com", org: "Fixture", repo: "Dependency-Observations", number: 7,
      url: "https://github.com/Fixture/Dependency-Observations/pull/7", state: "passing" };
    const targets = vi.spyOn(service, "collectPrPollTargetsWithWatches")
      .mockResolvedValue([{ prKey: buildPullRequestStatusKey(pr) }]);
    try {
      service.backgroundPrPollingEnabled = false;
      await expect(service.refreshDependencyPrStatus({ check: [pr.url], read: [pr.url] })).resolves.toEqual([
        { prUrl: pr.url, reason: "background pull request status is off in Settings → Git." },
      ]);
      expect(refreshNow).not.toHaveBeenCalled();
      service.backgroundPrPollingEnabled = true;
      // A PR asked for under a minute ago is checked but not read again.
      await expect(service.refreshDependencyPrStatus({ check: [pr.url], read: [] })).resolves.toEqual([]);
      expect(refreshNow).not.toHaveBeenCalled();
      await expect(service.refreshDependencyPrStatus({ check: [pr.url], read: [pr.url] })).resolves.toEqual([]);
      expect(refreshNow).toHaveBeenCalledExactlyOnceWith([buildPullRequestStatusKey(pr)]);
    } finally {
      targets.mockRestore();
      service.prPollingScheduler = previous.scheduler;
      service.backgroundPrPollingEnabled = previous.polling;
    }
  });

  it("reports a Continue After PR the poller does not list, with why, instead of asking for a read that never happens", async () => {
    // `refreshNow` drops a key its full pass does not list. A PR whose only
    // thread is in a paused project is one: the wait must name that cause.
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      prPollingScheduler?: { refreshNow: (prKeys: readonly string[]) => Promise<void> };
      backgroundPrPollingEnabled: boolean;
      attachedPrsByThreadKey: Map<string, { backend: string; prs: PrSummary[] }>;
      refreshDependencyPrStatus: (request: { check: readonly string[]; read: readonly string[] }) => Promise<{ prUrl: string; reason: string }[]>;
      collectPrPollTargetsWithWatches: () => Promise<{ prKey: string }[]>;
      threadKeyForgeAutomation: (threadKey: string) => unknown;
      getOverlayStore: () => { listAllActiveThreadPrStatusWatches: () => Promise<unknown[]> };
      prRepositoryAliases: { canonicalizeKey: (key: string) => string };
      dependencyPollSnapshot?: unknown;
    };
    const previous = { scheduler: service.prPollingScheduler, polling: service.backgroundPrPollingEnabled };
    const refreshNow = vi.fn(async (_prKeys: readonly string[]) => undefined);
    service.prPollingScheduler = { refreshNow };
    service.backgroundPrPollingEnabled = true;
    service.dependencyPollSnapshot = undefined;
    const pr = (number: number): PrSummary => ({ provider: "github.com", org: "fixture", repo: "dependency-reads", number,
      url: `https://github.com/fixture/dependency-reads/pull/${number}`, state: "passing", lifecycleState: "open" });
    const [polled, paused, untracked, renamed] = [pr(1), pr(2), pr(3), pr(4)];
    // An attachment target keeps the key of the repository's old name; the
    // wait asks under the forge's current name.
    const renamedTargetKey = buildPullRequestStatusKey({ ...renamed, repo: "dependency-reads-old",
      url: "https://github.com/fixture/dependency-reads-old/pull/4" });
    expect(renamedTargetKey).not.toBe(buildPullRequestStatusKey(renamed));
    const canonicalize = service.prRepositoryAliases.canonicalizeKey.bind(service.prRepositoryAliases);
    const aliases = vi.spyOn(service.prRepositoryAliases, "canonicalizeKey")
      .mockImplementation((key) => key === renamedTargetKey ? buildPullRequestStatusKey(renamed) : canonicalize(key));
    const threadKey = "codex:paused-project-thread";
    service.attachedPrsByThreadKey.set(threadKey, { backend: "codex", prs: [paused] });
    const targets = vi.spyOn(service, "collectPrPollTargetsWithWatches")
      .mockResolvedValue([{ prKey: buildPullRequestStatusKey(polled) }, { prKey: renamedTargetKey }]);
    const automation = vi.spyOn(service, "threadKeyForgeAutomation")
      .mockImplementation((key) => key === threadKey ? { paused: true, prWatches: true } : undefined);
    const overlay = vi.spyOn(service, "getOverlayStore")
      .mockReturnValue({ listAllActiveThreadPrStatusWatches: async () => [] });
    try {
      const all = [polled.url, paused.url, untracked.url, renamed.url];
      await expect(service.refreshDependencyPrStatus({ check: all, read: all })).resolves.toEqual([
        { prUrl: paused.url, reason: "its project is paused in Forge Automation." },
        { prUrl: untracked.url, reason: "no active thread tracks it, so PwrAgent does not poll it." },
      ]);
      // Only PRs the poller lists are asked for, under the keys its targets use.
      expect(refreshNow).toHaveBeenCalledExactlyOnceWith([buildPullRequestStatusKey(polled), renamedTargetKey]);
    } finally {
      overlay.mockRestore(); automation.mockRestore(); targets.mockRestore(); aliases.mockRestore();
      service.dependencyPollSnapshot = undefined;
      service.attachedPrsByThreadKey.delete(threadKey);
      service.prPollingScheduler = previous.scheduler;
      service.backgroundPrPollingEnabled = previous.polling;
    }
  });

  it.each([10, 40])("collects the poller's targets once for a sweep over %i held Continue After waits", async (waits) => {
    // Each wait held for fresh CI checks its PRs on every evaluation. Before
    // the shared snapshot a sweep collected every target and read every PR
    // watch once per wait: waits x targets per sweep, on the serialized queue.
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      prPollingScheduler?: { refreshNow: (prKeys: readonly string[]) => Promise<void> };
      backgroundPrPollingEnabled: boolean;
      refreshDependencyPrStatus: (request: { check: readonly string[]; read: readonly string[] }) => Promise<{ prUrl: string; reason: string }[]>;
      collectPrPollTargetsWithWatches: () => Promise<{ prKey: string }[]>;
      getOverlayStore: () => { listAllActiveThreadPrStatusWatches: () => Promise<unknown[]> };
      dependencyPollSnapshot?: unknown;
    };
    const previous = { scheduler: service.prPollingScheduler, polling: service.backgroundPrPollingEnabled };
    service.prPollingScheduler = { refreshNow: vi.fn(async () => undefined) };
    service.backgroundPrPollingEnabled = true;
    service.dependencyPollSnapshot = undefined;
    const url = (number: number) => `https://github.com/fixture/dependency-sweep/pull/${number}`;
    const targets = vi.spyOn(service, "collectPrPollTargetsWithWatches")
      .mockResolvedValue([{ prKey: buildPullRequestStatusKey({ provider: "github.com", org: "fixture", repo: "dependency-sweep", number: 1, url: url(1) }) }]);
    const listWatches = vi.fn(async () => []);
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue({ listAllActiveThreadPrStatusWatches: listWatches });
    try {
      // Every wait shares #1 and holds one PR the poller does not list.
      for (let wait = 0; wait < waits; wait++) {
        const check = [url(1), url(100 + wait)];
        await expect(service.refreshDependencyPrStatus({ check, read: [] })).resolves.toHaveLength(1);
      }
      expect({ waits, collections: targets.mock.calls.length, watchReads: listWatches.mock.calls.length })
        .toEqual({ waits, collections: 1, watchReads: 1 });
    } finally {
      overlay.mockRestore(); targets.mockRestore();
      service.dependencyPollSnapshot = undefined;
      service.prPollingScheduler = previous.scheduler;
      service.backgroundPrPollingEnabled = previous.polling;
    }
  });

  it.each(["stale-registration", "busy-consumer"])("admits %s on an unchanged fresh CI poll without idle writes", async (scenario) => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { StateDb } = await import("../state/state-db");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { ThreadDependencyCoordinator } = await import("../app-server/thread-dependency-coordinator");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("dependency-service-polls-");
    const db = StateDb.open(fixture.dbPath);
    const store = new ThreadDependencyStore(db.raw);
    let now = 100_000;
    let busy = scenario === "busy-consumer";
    const pr: PrSummary = { provider: "github.com", org: "fixture", repo: "dependency-observations", number: 1,
      url: "https://github.com/fixture/dependency-observations/pull/1", state: "passing", checkState: "passing",
      lifecycleState: "open", reviewState: "ready_for_review", headSha: "1".repeat(40),
    };
    const service = appServerService as unknown as {
      prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
      threadDependencyCoordinator?: InstanceType<typeof ThreadDependencyCoordinator>;
      applyPolledPrStatuses: (prs: PrSummary[], fetchedAt: number) => Promise<string[]>;
      handlePrAutoDispatchSnapshots: (prs: PrSummary[], fetchedAt: number) => Promise<void>;
      writePrStatusesToCache: (prs: PrSummary[], fetchedAt: number) => Promise<void>;
      publishPullRequestStatusUpdates: (params: { backend: string; prs: PrSummary[] }) => Promise<void>;
    };
    const previousRegistry = service.prStatusRegistry;
    const previousCoordinator = service.threadDependencyCoordinator;
    service.prStatusRegistry = new Map(); service.threadDependencyCoordinator = undefined;
    const autoDispatch = vi.spyOn(service, "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
    const cache = vi.spyOn(service, "writePrStatusesToCache").mockResolvedValue(undefined);
    const publish = vi.spyOn(service, "publishPullRequestStatusUpdates").mockResolvedValue(undefined);
    // A busy consumer refuses the wake, as a provider does for a turn the
    // registry did not start; the refusal holds it until its idle event.
    const submit = vi.fn(async (): Promise<{ status: "started" | "busy"; turnId?: string }> =>
      busy ? { status: "busy" } : { status: "started", turnId: "continuation" });
    const agent = new ThreadDependencyCoordinator({
      store, submit, changed: async () => undefined, now: () => now,
      readThread: async (condition) => ({ turns: [], prs: condition.threadId === "prerequisite" ? [...service.prStatusRegistry.values()] : [] }),
    });
    try {
      await service.applyPolledPrStatuses([pr], busy ? now : now - 61_000);
      service.threadDependencyCoordinator = agent;
      const register = (threadId: string) => agent.manage({ action: "create", backend: "codex", threadId,
        conditions: [{ backend: "codex", threadId: "prerequisite", when: "ci_passed" }], mode: "all", onFailure: "wait",
      });
      await register("consumer");
      if (busy) {
        now += 61_000; busy = false;
        await agent.handleThreadEvent({ backend: "codex", threadId: "consumer" }, undefined, true);
      }
      const refused = scenario === "busy-consumer" ? 1 : 0;
      expect(submit).toHaveBeenCalledTimes(refused);
      cache.mockClear(); publish.mockClear();
      await expect(service.applyPolledPrStatuses([pr], now)).resolves.toEqual([]);
      expect(store.list("codex", "consumer")[0].evidence[0]).toMatchObject({ state: "satisfied" });
      expect(submit).toHaveBeenCalledTimes(refused + 1);
      expect(store.list("codex", "consumer")[0]).toMatchObject({ status: "delivered", outcome: "success" });
      expect(cache).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled();

      // Keep a real ready dependency active while observations are refreshed.
      // This proves the service wiring retains the zero-write idle budget.
      busy = true;
      await register("busy-consumer");
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 100; index++) {
          now += 100;
          await service.applyPolledPrStatuses([pr], now);
        }
      });
      expectSqliteWriteBudget({ scenario: "thread-dependencies-unchanged-service-polls", writes,
        note: "100 accepted unchanged passing service polls with a busy consumer: zero commits and 0 MB/day idle.",
      });
      // The busy consumer refused its wake once; its latch holds through
      // every poll until its idle event.
      expect(submit).toHaveBeenCalledTimes(refused + 2);
      expect(cache).not.toHaveBeenCalled(); expect(publish).not.toHaveBeenCalled();
      const refresh = vi.spyOn(agent, "handlePrEvent");
      await service.applyPolledPrStatuses([pr], now - 1);
      expect(refresh).not.toHaveBeenCalled();
      refresh.mockRestore();
    } finally {
      // Each poll starts an unawaited dependency pass. The coordinator runs
      // them in order, so a pass matching no PR waits for all of them; else
      // they hit the closed database during a later test.
      await agent.handlePrEvent("https://github.com/fixture/unrelated/pull/0");
      autoDispatch.mockRestore(); cache.mockRestore(); publish.mockRestore();
      service.prStatusRegistry = previousRegistry; service.threadDependencyCoordinator = previousCoordinator;
      db.close(); removeTempStateDbDir(fixture.tempDir); vi.unstubAllEnvs();
    }
  });

  it("orders GitLab observations individually and writes accepted rows together", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
      applyPolledPrStatuses: (prs: PrSummary[], fallback: number, timestamps: ReadonlyMap<string, number>) => Promise<string[]>;
      handlePrAutoDispatchSnapshots: () => Promise<void>;
      publishPullRequestStatusUpdates: () => Promise<void>;
      getOverlayStore: () => { writePrStatusCacheEntries: () => Promise<void> };
    };
    const prKey = (number: number) => `gitlab.com/fixture/project#${number}`;
    const rows = [1, 2, 3].map((number): PrSummary => ({
      provider: "gitlab.com", org: "fixture", repo: "project", number,
      url: `https://gitlab.com/fixture/project/-/merge_requests/${number}`, state: "passing",
    }));
    const registry = service.prStatusRegistry;
    service.prStatusRegistry = new Map(rows.map((pr) => [prKey(pr.number), {
      pr: { ...pr, state: "pending" }, fetchedAt: 20,
    }]));
    const writePrStatusCacheEntries = vi.fn(async () => {});
    const cache = vi.spyOn(service, "getOverlayStore").mockReturnValue({ writePrStatusCacheEntries });
    const automation = vi.spyOn(service, "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
    const publish = vi.spyOn(service, "publishPullRequestStatusUpdates").mockResolvedValue(undefined);
    try {
      const atByKey = new Map([[prKey(1), 15], [prKey(2), 25], [prKey(3), 30]]);
      expect(await service.applyPolledPrStatuses(rows, 10, atByKey)).toEqual([prKey(2), prKey(3)]);
      expect(service.prStatusRegistry.get(prKey(1))).toMatchObject({ fetchedAt: 20, pr: { state: "pending" } });
      expect(writePrStatusCacheEntries).toHaveBeenCalledExactlyOnceWith([
        { provider: "gitlab.com", prKey: prKey(2), fetchedAt: 25, pr: expect.objectContaining(rows[1]!) },
        { provider: "gitlab.com", prKey: prKey(3), fetchedAt: 30, pr: expect.objectContaining(rows[2]!) },
      ]);
    } finally {
      cache.mockRestore(); automation.mockRestore(); publish.mockRestore();
      service.prStatusRegistry = registry;
    }
  });

  it("does not publish unchanged directory Git probes", async () => {
    registerAppServerIpcHandlers();
    const writer = setDirectoryGitStatusWriter.mock.calls.at(-1)?.[0];
    for (let i = 0; i < 27; i++) await writer?.({ directoryKey: "directory:/fixture/noop", fetchedAt: i,
      gitStatus: i % 2 ? { syncState: "in-sync", currentBranch: "main" } : { currentBranch: "main", syncState: "in-sync" } });
    expect(publishLocalEvent).toHaveBeenCalledTimes(1);
    await writer?.({ directoryKey: "directory:/fixture/noop", fetchedAt: 28, gitStatus: { currentBranch: "changed", syncState: "in-sync" } });
    expect(publishLocalEvent).toHaveBeenCalledTimes(2);
  });

  it("persists owner-refreshed directory Git status before publishing it", async () => {

    registerAppServerIpcHandlers();

    const writer = setDirectoryGitStatusWriter.mock.calls.at(-1)?.[0];
    await writer?.({
      directory: {
        key: "directory:/owner/repo",
        kind: "directory",
        label: "repo",
        path: "/owner/repo",
        threadKeys: [],
        needsAttentionCount: 0,
      },
      directoryKey: "directory:/owner/repo",
      fetchedAt: 2_000,
      gitStatus: {
        currentBranch: "main",
        syncState: "in-sync",
      },
    });

    expect(writeDirectoryGitStatusCacheEntry).toHaveBeenCalledExactlyOnceWith({
      directoryKey: "directory:/owner/repo",
      directoryPath: "/owner/repo",
      fetchedAt: 2_000,
      gitStatus: {
        currentBranch: "main",
        syncState: "in-sync",
      },
    });
    expect(publishLocalEvent).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      notification: {
        method: "navigation/directoryGitStatus/updated",
        params: {
          directoryKey: "directory:/owner/repo",
          directoryGitRevisions: { version: 1, repository: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
            descriptor: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) },
          fetchedAt: 2_000,
          gitStatus: {
            currentBranch: "main",
            syncState: "in-sync",
          },
        },
      },
    });
  });

  it("keeps legacy upstream status out of a fork with the same PR number", async () => {
    const fork = githubPr({
      number: 38, org: "huntharo", repo: "diskhound", title: "Fork changes",
      state: "pending", url: "https://github.com/huntharo/diskhound/pull/38",
    });
    const upstream = githubPr({
      ...fork, org: "tzarebczan", title: "Upstream warnings", state: "passing",
      url: "https://github.com/tzarebczan/diskhound/pull/38",
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/huntharo/diskhound#38": {
        provider: "github.com", prKey: "github.com/huntharo/diskhound#38",
        fetchedAt: Date.now(), pr: { ...upstream, org: "huntharo" },
      },
    });
    registerAppServerIpcHandlers();
    const canonicalize = setThreadPullRequestCanonicalizer.mock.calls.at(-1)?.[0];
    expect(await canonicalize?.([fork, { ...upstream, title: undefined }])).toEqual([
      fork,
      { ...upstream, sourceRepository: { provider: "github.com", org: "huntharo", repo: "diskhound" } },
    ]);
  });

  it("hydrates the thread inspection PR canonicalizer from durable cache", async () => {
    const stalePr = githubPr({
      number: 1132,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      lifecycleState: "open",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1132",
    });
    const mergedPr = githubPr({
      ...stalePr,
      lifecycleState: "merged",
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/pwrdrvr/pwragent#1132": {
        provider: "github.com",
        prKey: "github.com/pwrdrvr/pwragent#1132",
        fetchedAt: Date.now(),
        pr: mergedPr,
      },
    });

    registerAppServerIpcHandlers();

    const canonicalize =
      setThreadPullRequestCanonicalizer.mock.calls.at(-1)?.[0];
    const [first, second] = await Promise.all([
      canonicalize?.([stalePr]),
      canonicalize?.([stalePr]),
    ]);
    expect(first).toEqual([mergedPr]);
    expect(second).toEqual([mergedPr]);
    expect(readPrStatusCache).toHaveBeenCalledTimes(1);
    expect(publishLocalEvent).not.toHaveBeenCalled();
  });

  it("targets only existing threads with an open primary attached PR", async () => {
    const {
      NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL,
    } = await import("../../shared/ipc");
    const primaryPr = githubPr({
      number: 42,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      title: "Primary PR",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/42",
    });
    const informationalPr = githubPr({
      number: 43,
      org: "other",
      repo: "repo",
      state: "failing",
      title: "Informational PR",
      url: "https://github.com/other/repo/pull/43",
    });
    const closedPr = githubPr({
      number: 44,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "closed",
      title: "Closed PR",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/44",
    });
    const threads = [
      {
        id: "thread-primary-disabled",
        title: "Primary disabled",
        titleSource: "explicit" as const,
        source: "codex" as const,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [],
        prs: [primaryPr],
        prAutoDispatchEnabled: false,
        updatedAt: 2_000,
      },
      {
        id: "thread-primary-enabled",
        title: "Primary enabled",
        titleSource: "explicit" as const,
        source: "codex" as const,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [],
        prs: [primaryPr],
        prAutoDispatchEnabled: true,
        updatedAt: 1_900,
      },
      {
        id: "thread-informational",
        title: "Informational",
        titleSource: "explicit" as const,
        source: "codex" as const,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [],
        prs: [informationalPr],
        prAutoDispatchEnabled: false,
        updatedAt: 1_800,
      },
      {
        id: "thread-closed",
        title: "Closed",
        titleSource: "explicit" as const,
        source: "codex" as const,
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [],
        prs: [closedPr],
        prAutoDispatchEnabled: false,
        updatedAt: 1_700,
      },
    ];
    listThreads.mockResolvedValueOnce(threads as never);
    listThreads.mockResolvedValueOnce(threads as never);

    registerAppServerIpcHandlers();

    await expect(
      handlers.get(NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL)?.(
        {},
        { enabled: true, dryRun: true },
      ),
    ).resolves.toEqual({
      enabled: true,
      eligibleThreadCount: 2,
      updatedThreadCount: 1,
    });
    expect(setThreadPrAutoDispatchBatch).not.toHaveBeenCalled();

    await expect(
      handlers.get(NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL)?.(
        {},
        { enabled: true },
      ),
    ).resolves.toEqual({
      enabled: true,
      eligibleThreadCount: 2,
      updatedThreadCount: 1,
    });
    expect(setThreadPrAutoDispatchBatch).toHaveBeenCalledWith([
      {
        backend: "codex",
        threadId: "thread-primary-disabled",
        enabled: true,
      },
    ]);
    expect(readNavigationQueryIndex).toHaveBeenCalled();
    const read = readNavigationQueryIndex.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(read).not.toHaveProperty("messagingBindingsByThreadKey");
    expect(read).not.toHaveProperty("queuedTurnsByThreadKey");
    expect(read).not.toHaveProperty("automationsByThreadKey");
  });

  it.each([false, true])("initializes owner PR tracking without a navigation page (fork: %s)", async (fork) => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const pr = githubPr({ number: 91, org: "pwrdrvr", repo: "PwrAgent", state: "passing", title: "Off-page PR",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/91",
      ...(fork ? { sourceRepository: { provider: "github.com", org: "contributor", repo: "PwrAgent" } } : {}),
    });
    listThreads.mockResolvedValueOnce([{ id: "off-page", source: "codex", title: "Off-page", titleSource: "explicit",
      gitOriginUrl: fork ? "git@github.com:contributor/PwrAgent.git" : "git@github.com:pwrdrvr/PwrAgent.git",
      linkedDirectories: [], prs: [pr] }] as never);
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "ready" });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();
    const owner = setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0];
    expect(owner(buildPullRequestStatusKey(pr))).toBe(true);
    expect(listThreads).toHaveBeenLastCalledWith(expect.objectContaining({ callerReason: "owner-navigation-metadata" }));
    expect(rememberCompleteNavigationSnapshot).toHaveBeenCalledWith(expect.objectContaining({ threads: expect.any(Array) }));
    expect(readNavigationQueryIndex.mock.calls.at(-1)?.[0]).not.toHaveProperty("queuedTurnsByThreadKey");
  });

  it("starts owner tracking when providers finish after startup without opening navigation", async () => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const pr = githubPr({ number: 92, org: "pwrdrvr", repo: "PwrAgent", state: "passing", title: "Provider PR",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/92" });
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "checking" });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();
    expect(listThreads).not.toHaveBeenCalled();
    listThreads.mockResolvedValueOnce([{ id: "provider-thread", source: "codex", title: "Provider", titleSource: "explicit",
      gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git", linkedDirectories: [], prs: [pr] }] as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
    const owner = setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0];
    await vi.waitFor(() => expect(owner(buildPullRequestStatusKey(pr))).toBe(true));
  });

  it("fences the cached owner index before refreshing PR metadata on a thread start", async () => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue([]);
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();
    listThreads.mockResolvedValue([{ id: "new-after-cache", source: "codex", title: "New thread", titleSource: "explicit",
      linkedDirectories: [] }] as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "thread/started", params: { threadId: "new-after-cache" } } });
    await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch.mock.lastCall?.[0].threads)
      .toEqual([expect.objectContaining({ threadId: "new-after-cache" })]));
    expect(listThreads).toHaveBeenCalledTimes(2);
  });

  it.each([64, 128, 256])("bounds outstanding PR repository reads for %i startup rows", async (size) => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const origin = { host: "github.com", owner: "fixture", repo: "project" };
    const rows = Array.from({ length: size }, (_, index) => {
      const id = `inventory-budget-${index}`;
      return {
        id, source: "codex", title: id, titleSource: "explicit",
        linkedDirectories: [{ id, kind: "local", label: "Checkout", path: id }],
        prs: [githubPr({ number: index + 1, org: "fixture", repo: "project", state: "pending",
          url: `https://github.com/fixture/project/pull/${index + 1}` })],
      };
    });
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    let outstanding = 0;
    let peak = 0;
    resolveGitHubRepoForDirectory.mockImplementation(async () => {
      peak = Math.max(peak, ++outstanding);
      entered.resolve();
      await release.promise;
      outstanding--;
      return origin;
    });
    registerAppServerIpcHandlers();
    const started = startAppServerOwnerNavigation();
    try {
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(peak).toBeLessThanOrEqual(32);
    } finally {
      release.resolve();
      await started;
    }
    expect(resolveGitHubRepoForDirectory).toHaveBeenCalledTimes(size);
    expect(peak).toBeLessThanOrEqual(32);
    expect(rows.every(({ id }) => appServerService.readPrimaryGitRepository("codex", id) === "github.com/fixture/project")).toBe(true);
  });

  it.each(["removed", "settled"] as const)("retires queued owner PR probes when their threads are %s", async (change) => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const git = await import("../app-server/git-executable");
    const { prGitSubprocessCaller } = await import("../diagnostics/git-subprocess-diagnostics");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const starts: string[] = [];
    const row = (id: string, number: number): AppServerThreadSummary & { prs: PrSummary[] } => ({
      id, source: "codex", title: id, titleSource: "explicit",
      linkedDirectories: [{ id, kind: "local", label: "Checkout", path: id }],
      prs: [githubPr({ number, org: "fixture", repo: "project", state: "passing",
        url: `https://github.com/fixture/project/pull/${number}` })],
    });
    // Hold the inventory's admitted reads. More paths are demanded than the
    // production pool can admit, even if another reader already has a slot.
    const runGit = vi.spyOn(git, "runGitCommand").mockImplementation(async (cwd, _args, options) => {
      if (options?.purpose !== "pr-remotes" || prGitSubprocessCaller.getStore() !== "pr-owner-navigation-inventory") {
        return { stdout: "", stderr: "" };
      }
      starts.push(cwd);
      admitted.resolve();
      await release.promise;
      return { stdout: "local\0remote.origin.url\nhttps://github.com/fixture/project.git\0", stderr: "" };
    });
    onTestFinished(() => { release.resolve(); runGit.mockRestore(); clearGitHubRemoteCache(); });
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    const obsolete = Array.from({ length: 17 }, (_, index) => row(`obsolete-inventory-${index}`, index + 1));
    listThreads.mockResolvedValue(obsolete as never);
    resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
    registerAppServerIpcHandlers();
    const started = startAppServerOwnerNavigation();
    try {
      await admitted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const admittedCount = starts.length;
      const successor = row("current-inventory", 100);
      listThreads.mockResolvedValue([successor, ...(change === "settled" ? obsolete.map((thread) =>
        ({ ...thread, settledAt: 1 })) : [])] as never);
      emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
      release.resolve();
      await started;

      // Only a generation that can still publish may start owner-only Git
      // work. Retiring it must still let the current generation finish.
      expect(starts.slice(admittedCount)).toEqual([successor.id]);
      expect(appServerService.readPrimaryGitRepository("codex", successor.id)).toBe("github.com/fixture/project");
      expect(syncThreadPrAutoDispatchCandidatesBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        threads: [{ backend: "codex", threadId: successor.id, prKeys: [buildPullRequestStatusKey(successor.prs![0]!)] }],
      }));
    } finally {
      release.resolve();
      await started;
    }
  });

  it("leaves the PR work of a settled tray dormant until a new owner inventory releases it", async () => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const row = (id: string, number: number, options: { settledAt?: number; parentThreadId?: string; terminal?: boolean } = {}) => ({
      id, source: "codex" as const, title: id, titleSource: "explicit" as const,
      linkedDirectories: [{ id, kind: "local" as const, label: "Checkout", path: id }],
      prs: [githubPr({ number, org: "fixture", repo: "project", state: options.terminal ? "merged" : "passing",
        url: `https://github.com/fixture/project/pull/${number}` })],
      ...options,
    });
    const root = { ...row("filed-root", 101, { settledAt: 1 }), prAutoDispatchEnabled: true };
    const child = row("filed-child", 102, { parentThreadId: root.id, settledAt: 1, terminal: true });
    const active = row("active-thread", 103);
    const rows = [root, child, active];
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    resolveGitHubRepoForDirectory.mockResolvedValue({ host: "github.com", owner: "fixture", repo: "project" });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();

    expect(resolveGitHubRepoForDirectory.mock.calls.map(([cwd]) => cwd)).toEqual([active.id]);
    expect(refreshThreadGitWorkingStates.mock.lastCall?.[0].map(({ id }) => id)).toEqual([active.id]);
    expect(syncThreadPrAutoDispatchCandidatesBatch.mock.lastCall?.[0].threads.map(({ threadId }) => threadId)).toEqual([active.id]);
    expect(rememberCompleteNavigationSnapshot.mock.lastCall?.[0].threads).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: root.id, prs: root.prs }),
      expect.objectContaining({ id: child.id, prs: child.prs }),
    ]));
    appServerService["backgroundPrPollingEnabled"] = true;
    const openKey = buildPullRequestStatusKey(root.prs[0]!);
    const childKey = buildPullRequestStatusKey(child.prs[0]!);
    const watch = { watchId: "persisted", backend: "codex", threadId: root.id, prKey: openKey,
      prUrl: root.prs[0]!.url, prNumber: 101, headSha: "a".repeat(40), kind: "terminal",
      notifyOn: ["merged"], createdAt: 1, failureHandledByAutoFix: false };
    listAllActiveThreadPrStatusWatches.mockResolvedValueOnce([watch] as never);
    expect((await appServerService["collectPrPollTargetsWithWatches"]()).map(({ prKey, durableWatch }) => [prKey, durableWatch]))
      .toEqual([[buildPullRequestStatusKey(active.prs[0]!), undefined], [openKey, true]]);
    expect(appServerService.isPullRequestLocallyMonitored(childKey)).toBe(false);
    expect(resolveGitHubRepoForDirectory.mock.calls.map(([cwd]) => cwd)).toEqual([active.id]);

    const moved = { ...root, settledAt: undefined, pinnedRank: "a1",
      gitOriginUrl: "https://github.com/fixture/project.git",
      linkedDirectories: [{ ...root.linkedDirectories[0]!, path: "relinked-checkout" }] };
    isIncompleteThreadList.mockReturnValue(true);
    listThreads.mockResolvedValue([moved, active] as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
    await startAppServerOwnerNavigation();
    expect(appServerService.isPullRequestLocallyMonitored(childKey)).toBe(false);
    expect.soft(resolveGitHubRepoForDirectory).toHaveBeenCalledWith("relinked-checkout", expect.objectContaining({ fresh: true }));
    appServerService["backgroundPrPollingEnabled"] = true;
    expect.soft(appServerService["collectPrPollTargets"]().map(({ prKey }) => prKey)).toContain(openKey);

    listThreads.mockResolvedValue([moved, { ...child, settledAt: undefined }, active] as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
    await startAppServerOwnerNavigation();
    expect.soft(appServerService.isPullRequestLocallyMonitored(childKey)).toBe(true);
    expect(appServerService["collectPrPollTargets"]().map(({ prKey }) => prKey)).not.toContain(childKey);

    publishLocalEvent.mockClear();
    listThreads.mockResolvedValue([{ ...moved, settledAt: 2, pinnedRank: undefined }, child, active] as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
    await startAppServerOwnerNavigation();
    expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ backend: "codex", notification: {
      method: "thread/prWatches/updated", params: { backend: "codex", threadId: root.id, ciWatchMarksChanged: false },
    } }));
  });

  it("uses a settled terminal watch's saved checkout for both stack admission and verified cleanup", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const threadId = "parked-merge-watch";
    const checkout = "/watch/parked-checkout";
    const pr = githubPr({ number: 111, org: "fixture", repo: "project", state: "merged",
      explicitlyAttached: true, linkedDirectoryPaths: [checkout],
      url: "https://github.com/fixture/project/pull/111", mergedAt: 1_000 });
    const prKey = buildPullRequestStatusKey(pr);
    const watch = { watchId: "parked", backend: "codex" as const, threadId, prKey,
      prUrl: pr.url, prNumber: pr.number, headSha: "a".repeat(40), kind: "terminal" as const,
      notifyOn: ["merged" as const], createdAt: 1, failureHandledByAutoFix: false };
    getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId, prs: [pr], settledAt: 1 });
    listAllActiveThreadPrStatusWatches.mockResolvedValueOnce([watch] as never);
    const preflight = vi.spyOn(appServerService["stackReader"], "preflightCatalogs").mockResolvedValue([
      { status: "unavailable", directory: checkout } as never,
    ]);
    const cleanupThread = vi.fn(async () => ({}));
    const internals = appServerService as unknown as { getSandboxPrCleanup: () => unknown };
    const cleanup = vi.spyOn(internals, "getSandboxPrCleanup").mockReturnValue({ cleanupThread });
    onTestFinished(() => { preflight.mockRestore(); cleanup.mockRestore(); });
    registerAppServerIpcHandlers();

    const options = appServerService["getPrStatusWatchCoordinator"]()["options"];
    await expect.soft(options.stackHold?.(pr)).resolves.toBe("Held while stack settlement is unavailable");
    await expect.soft(options.stackHold?.(pr, watch)).resolves.toBe("Held while stack settlement is unavailable");
    expect.soft(preflight.mock.calls.map(([directories]) => directories)).toEqual([[checkout], [checkout]]);
    await appServerService["cleanupThreadSandboxesIfDone"]("codex", threadId);
    expect(cleanupThread).not.toHaveBeenCalled();
    await appServerService["cleanupThreadSandboxesIfDone"]("codex", threadId, prKey);
    expect.soft(cleanupThread).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId, createdBefore: 1_000 });
    getThreadOverlayState.mockResolvedValueOnce({ backend: "codex", threadId, prs: [pr] })
      .mockResolvedValueOnce({ backend: "codex", threadId, prs: [] });
    await appServerService["cleanupThreadSandboxesIfDone"]("codex", threadId, prKey);
    expect(cleanupThread).toHaveBeenCalledTimes(1);
    expect(appServerService.isPullRequestLocallyMonitored(prKey)).toBe(false);
  });

  it.each([20, 40])("only validates demanded PR rows across owner inventory and page reads (%i checkouts)", async (size) => {
    onTestFinished(isolateProcessGitEnvironment());
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const git = await import("../app-server/git-executable");
    let now = Date.now();
    let defaultBranch = "main";
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const runner = vi.spyOn(git, "runGitCommand").mockImplementation(async (cwd, args) => {
      if (cwd.endsWith("-1")) return { stdout: "", stderr: "" };
      const stdout = args[0] === "symbolic-ref" ? `origin/${defaultBranch}\n`
        : args[0] === "remote" ? "origin\n"
        : ["local", "remote.origin.url\nhttps://github.com/fixture/project.git", ""].join("\0");
      return { stdout, stderr: "" };
    });
    onTestFinished(() => { runner.mockRestore(); clock.mockRestore(); });
    const root = `page-budget-${size}-${now}`;
    const rows = Array.from({ length: size }, (_, index) => ({
      id: `page-${index}`, source: "codex", title: `Page ${index}`, titleSource: "explicit", updatedAt: index,
      gitOriginUrl: "https://github.com/fixture/project.git",
      linkedDirectories: [], prs: [githubPr({ number: index + 1, org: "fixture", repo: "project", state: "passing",
        url: `https://github.com/fixture/project/pull/${index + 1}`, headRefName: "main", linkedDirectoryPaths: [`${root}-${index}`] })],
    }));
    overlayStoreFixture.stable = getDesktopOverlayStore();
    listThreads.mockResolvedValue(rows as never);
    readNavigationPullRequests.mockImplementation((refs: { threadId: string }[]) =>
      refs.map(({ threadId }) => rows.find(({ id }) => id === threadId)?.prs ?? []));
    registerAppServerIpcHandlers();
    const canonicalizer = setThreadPullRequestCanonicalizer.mock.lastCall?.[0] as import("../app-server/backend-registry-types").ThreadPullRequestCanonicalizer;
    canonicalizeNavigationThreadPullRequests.mockImplementation(async (threads, _demand, verify) =>
      await Promise.all(threads.map(async (thread) => ({ ...thread, prs: await canonicalizer(thread.prs ?? [], undefined, verify) }))));
    canonicalizeNavigationPullRequests.mockImplementation(async (prs) => await canonicalizer(prs));

    const handler = navigationReadHandler("backend.getNavigationQueryPage")!;
    const read = async (query: import("@pwragent/shared/contracts/navigation").NavigationQueryRequest["query"],
      known?: NavigationQueryPage, link?: { consumer: "exact-link"; readReason?: "demand" }) =>
      await handler({ sender: { id: 90490, once: vi.fn() } }, { protocol: 2, consumer: "remote-window", pageSize: 1, query, ...link,
        ...(known ? { completeBaselineRevision: known.countsRevision } : {}) }) as NavigationQueryPage;

    await read({ kind: "directory-index" });
    const group = await read({ kind: "group-members", roots: [{ backend: "codex", threadId: "page-0" }], membershipOnly: true });
    expect(group.entries.map(({ row }) => row.id)).toEqual(["page-0"]);
    const viewer = await handler({ sender: { id: 90490, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 1,
      query: { kind: "group-members", roots: [{ backend: "codex", threadId: "page-1" }], membershipOnly: true },
    }) as NavigationQueryPage;
    expect(viewer.entries.map(({ row }) => row.id)).toEqual(["page-1"]);
    expect(listThreads).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ enrichDirectories: false }));
    expect(runner).not.toHaveBeenCalled();
    expect(readNavigationPullRequests).not.toHaveBeenCalled();
    const exact = (index: number) => ({ kind: "exact" as const, identities: [{ backend: "codex" as const, threadId: `page-${index}` }] });
    for (const readReason of [undefined, "demand"] as const) {
      const link = await read(exact(0), undefined, { consumer: "exact-link", readReason });
      expect(link.entries.map(({ row }) => row.id)).toEqual(["page-0"]);
      expect(link.entries[0]?.row.prs).toBeUndefined();
    }
    expect(readNavigationPullRequests).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    const first = await read(exact(0));
    expect(first.entries[0]?.row.prs ?? []).toEqual([]);
    expect(readNavigationPullRequests).toHaveBeenCalledExactlyOnceWith([{ backend: "codex", threadId: "page-0" }]);
    expect(runner.mock.calls.map(([cwd]) => cwd)).toEqual(Array(2).fill(`${root}-0`));
    expect((await read(exact(0), first)).unchanged).toBe(true);
    const missing = await read(exact(1));
    expect(missing.entries[0]?.row.prs?.[0]?.number).toBe(2);
    expect((await read(exact(1), missing)).unchanged).toBe(true);
    expect(runner.mock.calls.filter(([cwd]) => cwd === `${root}-1`)).toHaveLength(1);
    now += 60_001;
    defaultBranch = "release";
    const refreshed = await read(exact(0), first);
    expect(refreshed.entries[0]?.row.prs?.[0]?.number).toBe(1);
    expect(refreshed.countsRevision).not.toBe(first.countsRevision);
    expect(runner.mock.calls.map(([cwd]) => cwd)).toEqual([
      ...Array(2).fill(`${root}-0`), `${root}-1`, `${root}-0`, `${root}-0`,
    ]);

    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    await startAppServerOwnerNavigation();
    expect(syncThreadPrAutoDispatchCandidatesBatch.mock.lastCall?.[0].threads).toEqual(rows.map((row) => ({
      backend: row.source, threadId: row.id, prKeys: [buildPullRequestStatusKey(row.prs[0]!)],
    })));
    expect(runner.mock.calls).toHaveLength(5);
  });

  it.each([12, 24])("probes only PR-bearing checkouts when a thread starts in an inventory of %i worktrees", async (size) => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const git = await import("../app-server/git-executable");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-owner-git-budget-"));
    const restoreGitEnv = isolateProcessGitEnvironment(root);
    onTestFinished(async () => {
      restoreGitEnv();
      clearGitHubRemoteCache();
      await rm(root, { recursive: true, force: true });
    });
    await git.runGitCommand(root, ["init", "-b", "main"]);
    await git.runGitCommand(root, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
    await git.runGitCommand(root, ["remote", "add", "origin", "https://github.com/fixture/project.git"]);
    const checkouts: string[] = [];
    for (let index = 0; index < size; index++) {
      const checkout = path.join(root, `worktree-${index}`);
      await git.runGitCommand(root, ["worktree", "add", "--detach", checkout]);
      checkouts.push(checkout);
    }
    const pr = githubPr({ number: 94, org: "fixture", repo: "project", state: "passing",
      title: "Owned PR", url: "https://github.com/fixture/project/pull/94" });
    const rows: AppServerThreadSummary[] = Array.from({ length: size + 1 }, (_, index) => ({
      id: `budget-thread-${index}`, source: "codex", title: `Thread ${index}`, titleSource: "explicit",
      linkedDirectories: [{ id: "fixture", kind: "worktree", label: "Fixture", path: root,
        worktreePath: checkouts[index < 2 ? index : index === 2 ? 0 : index - 1] }],
      ...(index < 3 ? { prs: [pr] } : {}),
    }));
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "checking" });
    resolveGitHubRepoForDirectory.mockImplementation((cwd) => readOrigin(cwd!));
    const runGit = vi.spyOn(git, "runGitCommand");
    onTestFinished(() => { runGit.mockRestore(); });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();

    // An attachment can arrive before its provider has listed the workspace.
    emitRegistryEvent({ backend: "codex", notification: {
      method: "thread/pullRequests/updated", params: { threadId: rows[0]!.id, prs: [pr] },
    } });
    await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidates).toHaveBeenCalled());

    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    emitRegistryEvent({ backend: "codex", notification: { method: "thread/started", params: { thread: rows.at(-1) } } });
    const handler = navigationReadHandler("backend.getNavigationQueryPage")!;
    const pages = await Promise.all(Array.from({ length: 4 }, (_, index) => handler({ sender: { id: 90400 + index, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", pageSize: 10,
      query: { kind: "exact", identities: [{ backend: "codex", threadId: rows.at(-1)!.id }] },
    }))) as NavigationQueryPage[];
    expect(pages.map((page) => page.entries.map(({ row }) => row.id))).toEqual(Array.from({ length: 4 }, () => [rows.at(-1)!.id]));
    await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch).toHaveBeenCalled());
    const candidateBatch = syncThreadPrAutoDispatchCandidatesBatch.mock.lastCall?.[0];
    expect(candidateBatch?.threads.map(({ threadId, prKeys }) => [threadId, prKeys])).toEqual(
      rows.map((row, index) => [row.id, index < 3 ? [buildPullRequestStatusKey(pr)] : []]),
    );
    const remoteCommands = runGit.mock.calls.filter(([, , options]) => options?.purpose === "pr-remotes");
    expect({ checkouts: resolveGitHubRepoForDirectory.mock.calls.length, gitCalls: remoteCommands.length })
      .toEqual({ checkouts: 2, gitCalls: 2 });
    expect(resolveGitHubRepoForDirectory.mock.calls.map(([cwd]) => cwd)).toEqual(checkouts.slice(0, 2));
    for (const cwd of checkouts.slice(0, 2)) {
      expect(remoteCommands.filter(([path]) => path === cwd).map(([, args]) => args[0]))
        .toEqual(["config"]);
    }
  });

  it.skipIf(process.platform === "win32")("shares proved wildcard and single-branch config across sibling checkouts with explicitly selected bundled Git", async () => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const { bundledGitDirectory, bundledGitExecutable, configureBundledGit } = await import("../bundled-git");
    const { runGitCommand } = await import("../app-server/git-executable");
    const checkoutConfig = await import("../pr-status/pr-remote-heads");
    const { gitSubprocessDiagnostics, prGitSubprocessCaller } = await import("../diagnostics/git-subprocess-diagnostics");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache, parseForgeRemote } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-owner-clone-config-")));
    const restore = isolateProcessGitEnvironment(root);
    const fleet = process.env.PWRAGENT_MEASURE_SINGLE_BRANCH_INVENTORY;
    configureBundledGit(process.env.PWRAGENT_INVENTORY_GIT_RESOURCES ?? path.dirname(bundledGitDirectory()));
    process.env.PWRAGENT_GIT_PATH = bundledGitExecutable();
    onTestFinished(async () => {
      configureBundledGit();
      clearGitHubRemoteCache();
      restore();
      await rm(root, { recursive: true, force: true });
    });
    process.env.GIT_CONFIG_SYSTEM = path.join(root, "system-config");
    delete process.env.GIT_CONFIG_NOSYSTEM;
    await writeFile(process.env.GIT_CONFIG_SYSTEM, "[core]\n\tabbrev = 12\n");
    const source = path.join(root, "source");
    const branchName = fleet ? "main" : "release/v1";
    await runGitCommand(root, ["init", "-b", branchName, source]);
    await runGitCommand(source, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
    const rows: (AppServerThreadSummary & { prs: PrSummary[] })[] = [];
    const expected: Array<{ id: string; key: string; cwd: string; clone: string; variant: string }> = [];
    for (const variant of ["single-branch", "wildcard"]) {
      const groups = Array.from({ length: fleet ? 36 : 1 }, (_, index) => index);
      const clones = await Promise.all(groups.map(async (index) => {
        const clone = path.join(root, `${variant}-${index}`);
        await runGitCommand(root, ["clone", ...(variant === "single-branch" ? ["--single-branch"] : []),
          "--branch", branchName, source, clone]);
        await runGitCommand(clone, ["remote", "set-url", "origin", `https://github.com/fixture/project-${index}.git`]);
        return clone;
      }));
      for (const clone of clones) {
        const refspec = (await runGitCommand(clone, ["config", "--get", "remote.origin.fetch"])).stdout.trim();
        const branch = variant === "single-branch" ? branchName : "*";
        expect(refspec).toBe(`+refs/heads/${branch}:refs/remotes/origin/${branch}`);
        for (let index = 0; index < (fleet ? 10 : 2); index++) {
          const cwd = `${clone}-checkout-${index}`;
          await runGitCommand(clone, ["worktree", "add", "--detach", cwd]);
          const names = (await runGitCommand(cwd, ["remote"])).stdout.trim();
          expect(names).toBe("origin");
          const { stdout } = await runGitCommand(cwd, ["remote", "get-url", "--all", names]);
          const remote = parseForgeRemote(stdout)!;
          const id = path.basename(cwd);
          const pr = githubPr({ number: rows.length + 1, org: remote.owner, repo: remote.repo, state: "passing", explicitlyAttached: true,
            url: `https://${remote.host}/${remote.owner}/${remote.repo}/pull/${rows.length + 1}` });
          rows.push({ id, source: "codex", title: "Clone fixture", titleSource: "explicit",
            linkedDirectories: [{ id, kind: "worktree", label: "Checkout", path: clone, worktreePath: cwd }], prs: [pr] });
          expected.push({ id, key: `${remote.host}/${remote.owner}/${remote.repo}`, cwd, clone, variant });
        }
      }
    }
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
    const fullCheckoutProof = vi.spyOn(checkoutConfig, "observeLinkedPrCheckout");
    onTestFinished(() => { fullCheckoutProof.mockRestore(); });
    const starts = new Map<string, string[]>();
    const startGit = gitSubprocessDiagnostics.startGit.bind(gitSubprocessDiagnostics);
    const diagnostics = vi.spyOn(gitSubprocessDiagnostics, "startGit").mockImplementation((cwd, args, purpose) => {
      if (purpose === "pr-remotes" && prGitSubprocessCaller.getStore() === "pr-owner-navigation-inventory") {
        if (!starts.has(cwd)) starts.set(cwd, []);
        starts.get(cwd)!.push(args.join(" "));
      }
      return startGit(cwd, args, purpose);
    });
    onTestFinished(() => { diagnostics.mockRestore(); });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();

    // The owner must match each checkout's native origin. The ordinary
    // checkout and config witnesses allow borrowing for both refspecs.
    expect(expected.map(({ id }) => appServerService.readPrimaryGitRepository("codex", id)))
      .toEqual(expected.map(({ key }) => key));
    if (fleet) {
      const counts: Record<string, Record<string, number>> = {};
      for (const { cwd, variant } of expected) {
        const commands = counts[variant] ??= {};
        for (const args of starts.get(cwd) ?? []) commands[args] = (commands[args] ?? 0) + 1;
      }
      await writeFile(fleet, JSON.stringify(counts, null, 2));
    }
    const startsByClone = new Map<string, string[]>();
    for (const { clone, cwd } of expected) {
      const commands = startsByClone.get(clone) ?? [];
      commands.push(...(starts.get(cwd) ?? []));
      startsByClone.set(clone, commands);
    }
    for (const commands of startsByClone.values()) {
      expect(commands).toEqual([expect.stringMatching(/^config .*--show-origin/)]);
    }
    expect(new Set(fullCheckoutProof.mock.calls.map(([cwd]) => cwd))).toEqual(new Set(expected.map(({ cwd }) => cwd)));
  });

  it("keeps dormant attachments polling by number across checkout-cache expiry and validates a selected checkout", async () => {
    const measurementsPath = process.env.PWRAGENT_MEASURE_PR_INVENTORY;
    const fleet = Boolean(measurementsPath);
    const checkoutCount = fleet ? 256 : 16;
    const unownedCount = fleet ? 128 : 8;
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { gitSubprocessDiagnostics } = await import("../diagnostics/git-subprocess-diagnostics");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-owner-pr-fleet-"));
    const restore = isolateProcessGitEnvironment(root);
    let now = Date.now();
    const realStart = gitSubprocessDiagnostics.startGit.bind(gitSubprocessDiagnostics);
    const starts: { at: number; purpose: string; cwd: string }[] = [];
    const launches = vi.spyOn(gitSubprocessDiagnostics, "startGit").mockImplementation((cwd, args, purpose) => {
      if (cwd.startsWith(root) && (purpose === "pr-remotes" || purpose === "pr-discovery")) {
        starts.push({ at: performance.now(), purpose, cwd });
      }
      return realStart(cwd, args, purpose);
    });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(async () => {
      launches.mockRestore();
      clock.mockRestore();
      clearGitHubRemoteCache();
      restore();
      await rm(root, { recursive: true, force: true });
    });
    const repos = await Promise.all(Array.from({ length: fleet ? 8 : 2 }, async (_, index) => {
      const cwd = path.join(root, `repo-${index}`);
      await mkdir(cwd);
      await runGitCommand(cwd, ["init", "-b", "main"]);
      await runGitCommand(cwd, ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
      for (const remote of ["origin", "upstream"]) {
        await runGitCommand(cwd, ["remote", "add", remote, `https://github.com/fixture/${remote}-${index}.git`]);
        await runGitCommand(cwd, ["symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`]);
      }
      return cwd;
    }));
    await Promise.all(repos.map(async (repo, index) => {
      for (let offset = index; offset < checkoutCount; offset += repos.length) {
        await runGitCommand(repo, ["worktree", "add", "--detach", path.join(root, `checkout-${offset}`)]);
      }
    }));
    const rows: (AppServerThreadSummary & { prs: PrSummary[] })[] = await Promise.all(Array.from({ length: checkoutCount + unownedCount }, async (_, index) => {
      const directory = path.join(root, `checkout-${index}`);
      const repo = `origin-${index % repos.length}`;
      if (index >= checkoutCount && index % 2 === 0) await mkdir(directory);
      return {
        id: `fleet-${index}`, source: "codex", title: "Dormant thread", titleSource: "explicit",
        updatedAt: now - 15 * 24 * 60 * 60_000,
        ...(index < checkoutCount ? { gitOriginUrl: `https://github.com/fixture/${repo}.git` } : {}),
        linkedDirectories: [{ id: directory, kind: "local", label: "Checkout", path: directory }],
        prs: [githubPr({ number: index + 1, org: "fixture", repo, state: "pending",
          lifecycleState: index < checkoutCount ? "open" : "merged", headRefName: "topic",
          linkedDirectoryPaths: [directory], url: `https://github.com/fixture/${repo}/pull/${index + 1}` })],
      };
    }));
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
    registerAppServerIpcHandlers();
    const canonicalizer = setThreadPullRequestCanonicalizer.mock.lastCall?.[0] as import("../app-server/backend-registry-types").ThreadPullRequestCanonicalizer;
    canonicalizeNavigationThreadPullRequests.mockImplementation(async (threads, demand, verify) =>
      await Promise.all(threads.map(async (thread) => ({ ...thread, prs: await canonicalizer(thread.prs ?? [], demand, verify) }))));
    const measurements: { wave: string; total: number; remotes: number; discovery: number; peaks: number[] }[] = [];
    const measure = async (wave: string, work: () => Promise<unknown>) => {
      const offset = starts.length;
      await work();
      const sample = starts.slice(offset);
      const peaks = [100, 1_000, 2_000].map((window) => {
        let left = 0;
        return sample.reduce((peak, { at }, right) => {
          while (at - sample[left]!.at >= window) left++;
          return Math.max(peak, right - left + 1);
        }, 0);
      });
      measurements.push({ wave, total: sample.length, remotes: sample.filter(({ purpose }) => purpose === "pr-remotes").length,
        discovery: sample.filter(({ purpose }) => purpose === "pr-discovery").length, peaks });
    };
    const refreshInventory = async () => {
      const batches = syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length;
      emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
      await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length).toBeGreaterThan(batches), { timeout: 15_000 });
    };

    await measure("startup", startAppServerOwnerNavigation);
    await measure("repeat warm inventory", refreshInventory);
    now += 60_001;
    await measure("repeat after default-ref expiry", refreshInventory);
    now += 300_001;
    await measure("repeat after remote metadata expiry", refreshInventory);
    const selected = rows[checkoutCount - 1]!;
    const selectedOffset = starts.length;
    getCachedThreadSummary.mockReturnValue(selected);
    getThreadOverlayState.mockResolvedValue({
      backend: selected.source, threadId: selected.id, executionMode: "default", extraLinkedDirectories: [], prs: selected.prs,
    });
    await measure("select dormant thread", async () => {
      const detail = await appServerService.getNavigationSelectedDetail({
        protocol: 2, ref: { backend: selected.source, threadId: selected.id }, collection: { name: "prs" },
      });
      expect(detail.collectionPage?.values.prs).toEqual([expect.objectContaining({ number: checkoutCount })]);
    });
    if (measurementsPath) await writeFile(measurementsPath, JSON.stringify(measurements, null, 2));

    // Inventory needs only origins for paths without saved identity. It never
    // validates default refs, and all live PRs with known origins keep polling.
    const service = appServerService as unknown as {
      collectPrPollTargets: () => { pr: PrSummary }[];
      backgroundPrPollingEnabled: boolean;
    };
    service.backgroundPrPollingEnabled = true;
    expect(service.collectPrPollTargets().map(({ pr }) => pr.number)).toEqual(
      Array.from({ length: checkoutCount }, (_, index) => index + 1),
    );
    // Plain directories use one config read. Missing paths also try the
    // Git remote compatibility fallback.
    const unknownOriginStarts = unownedCount + unownedCount / 2;
    expect(measurements.slice(0, 4).map(({ total, discovery }) => [total, discovery]))
      .toEqual([[unknownOriginStarts, 0], [0, 0], [0, 0], [unknownOriginStarts, 0]]);
    const unownedPaths = new Set(rows.slice(checkoutCount).map((row) => row.linkedDirectories[0]!.path));
    expect(starts.slice(0, selectedOffset).every(({ cwd }) => unownedPaths.has(cwd))).toBe(true);
    expect(starts.slice(selectedOffset).map(({ cwd }) => cwd))
      .toEqual(Array(measurements[4]!.total).fill(selected.linkedDirectories[0]!.path));
    expect(measurements[4]!.total).toBeGreaterThan(0);
    expect(measurements[4]!.total).toBeLessThanOrEqual(3);

    // The selected read has warmed its Git metadata. A watch still has to
    // resolve the origin after an external edit, without waiting for expiry.
    const selectedPath = selected.linkedDirectories[0]!.path;
    await runGitCommand(selectedPath, ["remote", "set-url", "origin", "https://github.com/fixture/repointed.git"]);
    const watch = setThreadPullRequestWatchToolHandler.mock.lastCall?.[0];
    await expect(watch?.({ backend: selected.source, threadId: selected.id, notifyOn: ["merged"] }))
      .resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();

    // A different primary path is positive demand for that checkout alone.
    const moved = rows[0]!;
    moved.linkedDirectories = rows[1]!.linkedDirectories;
    const offset = starts.length;
    const batches = syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length;
    emitRegistryEvent({ backend: moved.source, notification: {
      method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: [moved.id] },
    } });
    await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length).toBeGreaterThan(batches));
    expect(starts.slice(offset).map(({ cwd }) => cwd)).toEqual([moved.linkedDirectories[0]!.path]);
    expect(service.collectPrPollTargets().some(({ pr }) => pr.number === 1)).toBe(false);
  }, 45_000);

  it.skipIf(process.platform === "win32").each([8, 12])(
    "bounds owner origin reads across %i ordinary siblings and agrees with Git for a worktree override",
    async (size) => {
      const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
      const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
      const git = await import("../app-server/git-executable");
      const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
        await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
      const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-owner-remotes-"));
      const restoreGit = isolateProcessGitEnvironment(root);
      const runGit = vi.spyOn(git, "runGitCommand");
      onTestFinished(async () => {
        runGit.mockRestore();
        clearGitHubRemoteCache();
        restoreGit();
        await rm(root, { recursive: true, force: true });
      });
      const clone = path.join(root, "clone");
      const origin = "https://github.com/fixture/ordinary.git";
      const override = "https://github.com/fixture/override.git";
      await git.runGitCommand(root, ["init", "-b", "main", clone]);
      await git.runGitCommand(clone, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-m", "fixture"]);
      await git.runGitCommand(clone, ["config", "extensions.worktreeConfig", "true"]);
      await git.runGitCommand(clone, ["remote", "add", "origin", origin]);
      const checkouts: string[] = [];
      for (let index = 0; index <= size; index++) {
        const checkout = path.join(root, `worktree-${index}`);
        await git.runGitCommand(clone, ["worktree", "add", "--detach", checkout]);
        checkouts.push(checkout);
      }
      const exceptional = checkouts[size]!;
      await git.runGitCommand(exceptional, ["config", "--worktree", `url.${override}.insteadOf`, origin]);
      const rows = await Promise.all(checkouts.map(async (cwd, index) => {
        const { stdout } = await git.runGitCommand(cwd, ["remote", "get-url", "origin"]);
        expect(stdout.trim()).toBe(cwd === exceptional ? override : origin);
        const repo = stdout.trim() === override ? "override" : "ordinary";
        return {
          id: `remote-owner-${index}`, source: "codex", title: "Fixture", titleSource: "explicit",
          linkedDirectories: [{ id: clone, kind: "worktree", label: "Fixture", path: clone, worktreePath: cwd }],
          prs: [githubPr({ number: index + 1, org: "fixture", repo, explicitlyAttached: true,
            state: "passing", url: `https://github.com/fixture/${repo}/pull/${index + 1}` })],
        } satisfies AppServerThreadSummary & { prs: [PrSummary] };
      }));
      overlayStoreFixture.stable = getDesktopOverlayStore();
      getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
      listThreads.mockResolvedValue(rows as never);
      resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
      registerAppServerIpcHandlers();
      runGit.mockClear();
      await startAppServerOwnerNavigation();
      const originReads = () => runGit.mock.calls.filter(([, , options]) => options?.purpose === "pr-remotes");
      expect(rows.map(({ id }) => appServerService.readPrimaryGitRepository("codex", id)))
        .toEqual(rows.map(({ prs }) => `github.com/fixture/${prs[0].repo}`));
      expect(originReads().filter(([cwd]) => cwd === exceptional)).toHaveLength(1);
      // The launch budget depends on the number of distinct configurations,
      // even when the same ordinary configuration appears in more checkouts.
      expect(originReads().length).toBeLessThanOrEqual(3);
      const previous = syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length;
      runGit.mockClear();
      emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
      await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length).toBeGreaterThan(previous));
      expect(originReads()).toHaveLength(0);
    },
    30_000,
  );

  it.skipIf(process.platform === "win32").each(["repointed", "removed", "page-first", "page-last", "late-action-repointed", "late-action-removed"] as const)(
    "publishes the newest conclusive origin during a %s inventory race",
    async (change) => {
      const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
      const { PR_METADATA_PRIORITY } = await import("../pr-status/pr-metadata-process");
      const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
      const { prGitSubprocessCaller } = await import("../diagnostics/git-subprocess-diagnostics");
      const git = await import("../app-server/git-executable");
      const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
        await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
      const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-owner-origin-race-"));
      const restoreGit = isolateProcessGitEnvironment(root);
      onTestFinished(async () => {
        restoreGit();
        clearGitHubRemoteCache();
        await rm(root, { recursive: true, force: true });
      });
      const lateAction = change.startsWith("late-action-");
      const removingOrigin = change.endsWith("removed");
      const foregroundSamplesFirst = lateAction || change === "page-first" || change === "page-last";
      const holdForeground = lateAction || change === "page-last";
      const runGit = git.runGitCommand;
      const clone = path.join(root, "clone");
      const cwd = path.join(root, "checkout");
      await runGit(root, ["init", "-b", "main", clone]);
      await runGit(clone, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--allow-empty", "-m", "fixture"]);
      await runGit(clone, ["remote", "add", "origin", "https://github.com/fixture/original.git"]);
      if (!foregroundSamplesFirst) {
        await runGit(clone, ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"]);
      }
      if (lateAction && removingOrigin) {
        // The remaining remote lets ordinary config establish that origin is absent.
        await runGit(clone, ["remote", "add", "upstream", "https://github.com/fixture/upstream.git"]);
      }
      await runGit(clone, ["worktree", "add", "--detach", cwd]);
      const prs = ["original", "repointed"].map((repo, index) => githubPr({
        number: index + 1, org: "fixture", repo, explicitlyAttached: true, state: "passing",
        url: `https://github.com/fixture/${repo}/pull/${index + 1}`,
      }));
      const ref = { backend: "codex" as const, threadId: "origin-race" };
      const row = { id: ref.threadId, source: ref.backend, title: "Fixture", titleSource: "explicit",
        linkedDirectories: [{ id: clone, kind: "worktree", label: "Fixture", path: clone, worktreePath: cwd }], prs };
      overlayStoreFixture.stable = getDesktopOverlayStore();
      getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
      listThreads.mockResolvedValue([row] as never);
      getCachedThreadSummary.mockReturnValue(row as never);
      getThreadOverlayState.mockResolvedValue({ ...ref, executionMode: "default", prs, extraLinkedDirectories: [] });
      resolveGitHubRepoForDirectory.mockImplementation((checkout, options) => readOrigin(checkout!, options));
      registerAppServerIpcHandlers();

      const inventoryReached = Promise.withResolvers<void>();
      const foregroundSampled = Promise.withResolvers<void>();
      const releaseForeground = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const inventoryCommands: string[] = [];
      const reads = vi.spyOn(git, "runGitCommand").mockImplementation(async (path, args, options) => {
        if (path === cwd && options?.purpose === "pr-remotes" && prGitSubprocessCaller.getStore() === "pr-owner-navigation-inventory") {
          inventoryCommands.push(args[0]);
        }
        const readingConfig = path === cwd && options?.purpose === "pr-remotes" && args[0] === "config";
        const samplingInventory = readingConfig && args.includes("--show-origin");
        if (samplingInventory && foregroundSamplesFirst) {
          inventoryReached.resolve();
          await release.promise;
        }
        const result = await runGit(path, args, options);
        if (samplingInventory && !foregroundSamplesFirst) {
          inventoryReached.resolve();
          await release.promise;
        }
        if (readingConfig && !samplingInventory && holdForeground) {
          foregroundSampled.resolve();
          await releaseForeground.promise;
        }
        return result;
      });
      onTestFinished(() => { reads.mockRestore(); });
      const owner = startAppServerOwnerNavigation();
      const service = appServerService as unknown as {
        readPrimaryAttachedPrs(params: typeof ref): Promise<{ primaryRepoKey?: string; prs: PrSummary[] }>;
      };
      let actionRead: ReturnType<typeof service.readPrimaryAttachedPrs> | undefined;
      let pageRead: ReturnType<typeof readOrigin> | undefined;
      try {
        await Promise.race([inventoryReached.promise, owner.then(() => { throw new Error("Inventory did not read the checkout"); })]);
        if (foregroundSamplesFirst) {
          if (lateAction) actionRead = service.readPrimaryAttachedPrs(ref);
          else pageRead = readOrigin(cwd, { demand: { priority: () => PR_METADATA_PRIORITY.page } });
          if (holdForeground) {
            await Promise.race([foregroundSampled.promise,
              (actionRead ?? pageRead)!.then(() => { throw new Error("Foreground read did not sample Git"); })]);
          } else {
            expect((await pageRead)?.repo).toBe("original");
          }
        }
        await runGit(cwd, removingOrigin
          ? ["remote", "remove", "origin"]
          : ["remote", "set-url", "origin", "https://github.com/fixture/repointed.git"]);
        const expected = removingOrigin ? undefined : "github.com/fixture/repointed";
        if (!foregroundSamplesFirst) {
          expect((await service.readPrimaryAttachedPrs(ref)).primaryRepoKey).toBe(expected);
        }
        release.resolve();
        await owner;
        releaseForeground.resolve();
        await pageRead;
        if (actionRead) {
          const action = await actionRead;
          expect(action.primaryRepoKey).toBe("github.com/fixture/original");
          expect(action.prs.map(({ repo }) => repo)).toEqual(["original"]);
        }
        expect((await readOrigin(cwd))?.repo).toBe(removingOrigin ? undefined : "repointed");
        expect(appServerService.readPrimaryGitRepository(ref.backend, ref.threadId)).toBe(expected);
        if (!foregroundSamplesFirst) {
          // Inventory has the old config. The selected checkout's newer
          // native URL or confirmed absence still owns what gets published.
          expect(inventoryCommands).toEqual(["config"]);
        }
        expect(syncThreadPrAutoDispatchCandidatesBatch.mock.lastCall?.[0].threads)
          .toEqual([{ ...ref, prKeys: removingOrigin ? [] : [buildPullRequestStatusKey(prs[1]!)] }]);
      } finally {
        release.resolve();
        releaseForeground.resolve();
        await Promise.allSettled([owner, pageRead, actionRead]);
      }
    },
  );

  it("recovers polling and terminal ownership when the stored origin cannot establish the checkout identity", async () => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-pr-owner-oracle-"));
    const restoreGit = isolateProcessGitEnvironment(root);
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(async () => {
      clock.mockRestore();
      clearGitHubRemoteCache();
      restoreGit();
      await rm(root, { recursive: true, force: true });
    });
    const createCheckout = async (cwd: string, origin: string) => {
      await mkdir(cwd);
      await runGitCommand(cwd, ["init", "-b", "main"]);
      await runGitCommand(cwd, ["remote", "add", "origin", origin]);
    };
    const forgeOrigin = "https://github.com/fixture/project.git";
    const aliasOrigin = "git@github-work:fixture/project.git";
    const aliasPath = path.join(root, "alias");
    const terminalPath = path.join(root, "handoff");
    const restoredPath = path.join(root, "restored");
    await Promise.all([createCheckout(aliasPath, aliasOrigin), createCheckout(terminalPath, forgeOrigin)]);
    const specs = [
      { id: "alias", cwd: aliasPath, origin: aliasOrigin },
      { id: "terminal", cwd: terminalPath, terminal: true },
      { id: "restored", cwd: restoredPath },
    ];
    const rows = specs.map(({ id, cwd, origin, terminal }, index) => ({
      id, source: "codex", title: id, titleSource: "explicit", gitOriginUrl: origin,
      linkedDirectories: [{ id: terminal ? "pwragent-handoff:codex:terminal" : id, kind: "local", label: id, path: cwd }],
      prs: [githubPr({ number: index + 1, org: "fixture", repo: "project", state: "passing",
        lifecycleState: terminal ? "merged" : "open", explicitlyAttached: true,
        url: `https://github.com/fixture/project/pull/${index + 1}` })],
    }));
    // Make the missing checkout finish before the two valid checkouts. PR
    // ownership must follow each thread's checkout regardless of completion order.
    const missingCheckoutRead = Promise.withResolvers<void>();
    resolveGitHubRepoForDirectory.mockImplementation(async (cwd, options) => {
      if (cwd !== restoredPath) await missingCheckoutRead.promise;
      try {
        return await readOrigin(cwd!, { ...options, resolveSshHostname: async () => "github.com" });
      } finally {
        if (cwd === restoredPath) missingCheckoutRead.resolve();
      }
    });
    overlayStoreFixture.stable = getDesktopOverlayStore();
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    listThreads.mockResolvedValue(rows as never);
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();

    const owner = setLocalPullRequestAuthorityResolver.mock.lastCall?.[0];
    const memberships = () => rows.map(({ prs }) => owner(buildPullRequestStatusKey(prs[0]!)));
    const beforeRestore = memberships();
    await createCheckout(restoredPath, forgeOrigin);
    const refresh = async () => {
      const prior = syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length;
      emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: {} } });
      await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidatesBatch.mock.calls.length).toBeGreaterThan(prior));
    };
    const calls = resolveGitHubRepoForDirectory.mock.calls.length;
    await refresh();
    expect(resolveGitHubRepoForDirectory.mock.calls.length).toBe(calls);
    now += 5 * 60_000 + 1;
    await refresh();
    expect.soft([beforeRestore, memberships()]).toEqual([[true, true, false], [true, true, true]]);

    // A real checkout with its origin removed cannot borrow the old session
    // origin and grant permission to watch an explicitly attached PR.
    const row = rows[0]!;
    await runGitCommand(aliasPath, ["remote", "remove", "origin"]);
    getCachedThreadSummary.mockReturnValue({ ...row, gitOriginUrl: forgeOrigin } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex", threadId: row.id, executionMode: "default", extraLinkedDirectories: [], prs: row.prs,
    });
    const watch = setThreadPullRequestWatchToolHandler.mock.lastCall?.[0];
    await expect(watch({ backend: "codex", threadId: row.id, notifyOn: ["merged"] }))
      .resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(appServerService.readPrimaryGitRepository("codex", row.id)).toBeUndefined();
  });

  it("uses validated automatic attachments for sandbox cleanup and repair elections", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-pr-action-oracle-"));
    const restoreGit = isolateProcessGitEnvironment(root);
    onTestFinished(async () => {
      clearGitHubRemoteCache();
      restoreGit();
      await rm(root, { recursive: true, force: true });
    });
    const pr = githubPr({ number: 158, org: "fixture", repo: "project", state: "failing", headSha: "b".repeat(40),
      headRefName: "topic", url: "https://github.com/fixture/project/pull/158" });
    const prKey = buildPullRequestStatusKey(pr);
    const origin = "https://github.com/fixture/project.git";
    const candidates = await Promise.all(["topic", "main"].map(async (defaultBranch, index) => {
      const cwd = path.join(root, defaultBranch);
      await mkdir(cwd);
      await runGitCommand(cwd, ["init", "-b", defaultBranch]);
      await runGitCommand(cwd, ["remote", "add", "origin", origin]);
      await runGitCommand(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${defaultBranch}`]);
      return { backend: "codex" as const, threadId: `candidate-${index}`, cwd,
        prs: [{ ...pr, linkedDirectoryPaths: [cwd] }] };
    }));
    getCachedThreadSummary.mockImplementation(({ threadId }) => {
      const candidate = candidates.find((item) => item.threadId === threadId)!;
      return { id: threadId, source: "codex", gitOriginUrl: origin,
        linkedDirectories: [{ id: threadId, kind: "local", label: threadId, path: candidate.cwd }] } as never;
    });
    resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
    const temp = createTempStateDb("pr-election-oracle-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    onTestFinished(() => {
      db.close();
      removeTempStateDbDir(temp.tempDir);
    });
    for (const [index, { backend, threadId, prs }] of candidates.entries()) {
      await store.setThreadPrAutoDispatchEnabled({ backend, threadId, enabled: true });
      await store.setThreadPullRequests({ backend, threadId, prs, fetchedAt: 1, refreshKey: threadId });
      await store.syncThreadPrAutoDispatchCandidates({ backend, threadId, prKeys: [prKey], now: index + 1 });
    }
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      getOverlayStore: () => typeof store;
      getPrAutoDispatchWinner: (pr: PrSummary, prKey: string) => Promise<{ threadId: string } | undefined>;
      getSandboxPrCleanup: () => unknown;
      cleanupThreadSandboxesIfDone: (backend: "codex", threadId: string) => Promise<unknown>;
      backgroundPrPollingEnabled: boolean;
      prAutoDispatchAllowed: boolean;
    };
    registerAppServerIpcHandlers();
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    onTestFinished(() => { overlay.mockRestore(); });
    service.backgroundPrPollingEnabled = true;
    service.prAutoDispatchAllowed = true;
    const winner = await service.getPrAutoDispatchWinner(pr, prKey);
    const cleanupThread = vi.fn(async (_request: { backend: string; threadId: string }) => ({}));
    vi.spyOn(service, "getSandboxPrCleanup").mockReturnValue({ cleanupThread });
    for (const candidate of candidates) {
      service.setThreadPrAttachment(`codex:${candidate.threadId}`, {
        backend: "codex", primaryRepoKey: "github.com/fixture/project",
        prs: candidate.prs.map((row) => ({ ...row, lifecycleState: "merged" })),
      });
      await service.cleanupThreadSandboxesIfDone(candidate.backend, candidate.threadId);
    }
    // Only the checkout on which the PR branch is nondefault may prove that
    // the PR belongs to the thread, whether it is failing or already merged.
    expect({ elected: winner?.threadId, cleaned: cleanupThread.mock.calls }).toEqual({
      elected: "candidate-1", cleaned: [[{ backend: "codex", threadId: "candidate-1" }]],
    });
  });

  it("keeps a concurrent detach out of the Auto-fix candidate index during enablement", async () => {
    const pr = githubPr({ number: 159, org: "fixture", repo: "project", state: "pending",
      explicitlyAttached: true, url: "https://github.com/fixture/project/pull/159" });
    const threadId = "detach-during-enable";
    getCachedThreadSummary.mockReturnValue({ id: threadId, source: "codex",
      linkedDirectories: [{ id: "repo", kind: "local", label: "Repo", path: "/detach-oracle" }] } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex", threadId, executionMode: "default", extraLinkedDirectories: [], prs: [pr],
    });
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
    };
    registerAppServerIpcHandlers();
    service.setThreadPrAttachment(`codex:${threadId}`, { backend: "codex", primaryRepoKey: "github.com/fixture/project", prs: [pr] });
    let finish!: (repo: { host: string; owner: string; repo: string }) => void;
    resolveGitHubRepoForDirectory.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const handler = setThreadPrAutoDispatchHandler.mock.lastCall?.[0];
    const enabled = handler.preferenceChanged({ backend: "codex", threadId, enabled: true, previouslyEnabled: false });
    await vi.waitFor(() => expect(finish).toBeDefined());
    emitRegistryEvent({ backend: "codex", notification: { method: "thread/pullRequests/updated", params: { threadId, prs: [] } } });
    finish({ host: "github.com", owner: "fixture", repo: "project" });
    await enabled;
    expect(syncThreadPrAutoDispatchCandidates.mock.lastCall?.[0]).toMatchObject({ prKeys: [] });
    const owner = setLocalPullRequestAuthorityResolver.mock.lastCall?.[0];
    expect(owner(buildPullRequestStatusKey(pr))).toBe(false);
  });

  it("starts no owner inventory read for a known child's resume and turn-start notifications", async () => {
    const { startAppServerOwnerNavigation, appServerService } = await import("../shell/ipc/app-server");
    getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
    registerAppServerIpcHandlers();
    await startAppServerOwnerNavigation();
    listThreads.mockClear();
    const threadId = "existing-child";
    for (const notification of [
      { method: "thread/started", params: { threadId, navigationChanged: false } },
      { method: "thread/status/changed", params: { threadId, status: { type: "idle" } } },
      { method: "turn/started", params: { threadId, turn: { id: "turn" } } },
      { method: "thread/status/changed", params: { threadId, status: { type: "active" } } },
    ] as const) appServerService.handleAgentEventForPrAttachments({ backend: "codex", notification });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(listThreads).not.toHaveBeenCalled();
    appServerService.handleAgentEventForPrAttachments({ backend: "codex", notification: {
      method: "thread/started", params: { threadId: "new-child" },
    } });
    await vi.waitFor(() => expect(listThreads).toHaveBeenCalledTimes(1));
  });

  it("does not repopulate owner metadata when startup finishes after shutdown", async () => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    let finish!: (threads: never[]) => void;
    const pending = new Promise<never[]>((resolve) => { finish = resolve; });
    listThreads.mockImplementationOnce(async () => await pending);
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "ready" });
    registerAppServerIpcHandlers();
    const started = startAppServerOwnerNavigation();
    await vi.waitFor(() => expect(listThreads).toHaveBeenCalledTimes(1));
    await disposeAppServerIpcHandlers();
    finish([]);
    await started;
    expect(rememberCompleteNavigationSnapshot).not.toHaveBeenCalled();
    expect(reconcileNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("reconciles a newer canonical PR event instead of applying an older startup inventory", async () => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    // The production store is a singleton. Keep this test's owner identity
    // stable so the service loop can reuse the fresh replacement index.
    overlayStoreFixture.stable = getDesktopOverlayStore();
    const { buildPullRequestStatusKey } = await import("@pwragent/shared/contracts/navigation");
    const pr = githubPr({ number: 93, org: "pwrdrvr", repo: "PwrAgent", state: "passing", title: "Detached PR",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/93" });
    const thread = { id: "detached-before-startup-finished", source: "codex", title: "Thread", titleSource: "explicit",
      gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git", linkedDirectories: [], prs: [pr] };
    let finish!: (threads: never[]) => void;
    const pending = new Promise<never[]>((resolve) => { finish = resolve; });
    listThreads.mockImplementationOnce(async () => await pending).mockResolvedValueOnce([{ ...thread, prs: [] }] as never);
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "ready" });
    registerAppServerIpcHandlers();
    const started = startAppServerOwnerNavigation();
    await vi.waitFor(() => expect(listThreads).toHaveBeenCalledTimes(1));
    emitRegistryEvent({ backend: "codex", notification: { method: "thread/pullRequests/updated", params: { threadId: thread.id, prs: [] } } });
    finish([thread] as never);
    await started;
    expect(listThreads).toHaveBeenCalledTimes(2);
    const owner = setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0];
    expect(owner(buildPullRequestStatusKey(pr))).toBe(false);
    expect(rememberCompleteNavigationSnapshot).toHaveBeenCalledWith(expect.objectContaining({
      threads: [expect.objectContaining({ id: thread.id, prs: [] })],
    }));
  });

  it.each([
    ["checking", "checking", false],
    // Degraded means this listing lacked Codex rows, whatever startup reported.
    ["degraded", "ready", true],
  ] as const)("does not apply bulk Auto-fix changes to a %s owner inventory", async (_coverage, state, incomplete) => {
    const { NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL } = await import("../../shared/ipc");
    // Every read: the index's reuse version reads it as well as its coverage.
    getStartupProviderRefreshStatus.mockReturnValue({ state });
    isIncompleteThreadList.mockReturnValueOnce(incomplete);
    registerAppServerIpcHandlers();
    await expect(handlers.get(NAVIGATION_SET_ELIGIBLE_THREADS_PR_AUTO_DISPATCH_CHANNEL)?.({}, { enabled: true }))
      .rejects.toThrow("Thread discovery is incomplete");
    expect(setThreadPrAutoDispatchBatch).not.toHaveBeenCalled();
  });

  it("tells windows to re-list Auto-fix when a thread's candidacy changes", async () => {
    // A window that listed the thread's watches before its candidacy existed
    // otherwise kept drawing no Auto-fix row for the session.
    const pr = githubPr({
      number: 3198, org: "pwrdrvr", repo: "PwrAgent", title: "Auto-fix candidacy",
      state: "pending", url: "https://github.com/pwrdrvr/PwrAgent/pull/3198",
    });
    const prKey = buildPullRequestStatusKey(pr);
    registerAppServerIpcHandlers();
    syncThreadPrAutoDispatchCandidates.mockClear();
    syncThreadPrAutoDispatchCandidates.mockResolvedValueOnce([{ backend: "codex", threadId: "thread-1", prKey }]);
    publishLocalEvent.mockClear();
    emitRegistryEvent({
      backend: "codex",
      notification: { method: "thread/pullRequests/updated", params: { threadId: "thread-1", prs: [pr] } },
    });
    await vi.waitFor(() => expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      notification: {
        method: "thread/prWatches/updated",
        params: { backend: "codex", threadId: "thread-1", ciWatchMarksChanged: false },
      },
    })));
    expect(syncThreadPrAutoDispatchCandidates).toHaveBeenCalledTimes(1);

    // An unchanged candidacy publishes nothing.
    publishLocalEvent.mockClear();
    emitRegistryEvent({
      backend: "codex",
      notification: { method: "thread/pullRequests/updated", params: { threadId: "thread-1", prs: [pr] } },
    });
    await vi.waitFor(() => expect(syncThreadPrAutoDispatchCandidates).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(publishLocalEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      notification: expect.objectContaining({ method: "thread/prWatches/updated" }),
    }));
  });

  it("hands a locked thread's PR to the next Auto-fix candidate at once", async () => {
    // A lock parks the thread for another agent. Before this, the locked
    // thread kept winning the election and its repair was dropped as locked,
    // so the agent working the PR heard nothing until the PR was detached.
    const pr = githubPr({
      number: 3118, org: "pwrdrvr", repo: "PwrAgent", title: "Locked owner",
      state: "failing", headSha: "b".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3118",
    });
    const prKey = buildPullRequestStatusKey(pr);
    registerAppServerIpcHandlers();
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
      backgroundPrPollingEnabled: boolean;
      prAutoDispatchAllowed: boolean;
    };
    // Owner startup reads both gates from settings; this test skips startup.
    const gates = { polling: service.backgroundPrPollingEnabled, allowed: service.prAutoDispatchAllowed };
    service.backgroundPrPollingEnabled = true;
    service.prAutoDispatchAllowed = true;
    onTestFinished(() => {
      service.backgroundPrPollingEnabled = gates.polling;
      service.prAutoDispatchAllowed = gates.allowed;
    });
    service.setThreadPrAttachment("codex:parent", {
      backend: "codex", primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [pr],
    });
    service.rememberPrStatuses([pr], Date.now(), "test");
    const handler = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    const child = { backend: "codex" as const, threadId: "child" };
    getCachedThreadSummary.mockReturnValue({ id: child.threadId, source: "codex", linkedDirectories: [],
      gitOriginUrl: "https://github.com/pwrdrvr/PwrAgent.git" } as never);
    getThreadOverlayState.mockResolvedValue({ ...child, executionMode: "default", extraLinkedDirectories: [], prs: [pr] });
    getPrAutoDispatchCandidateWinner.mockImplementation((async (request: {
      accepts?: (candidate: typeof child) => boolean | Promise<boolean>;
    }) => (!request.accepts || await request.accepts(child)) ? child : undefined) as never);
    syncThreadPrAutoDispatchCandidates.mockClear();
    syncThreadPrAutoDispatchCandidates.mockResolvedValueOnce([{ backend: "codex", threadId: "parent", prKey }]);
    getThreadPrAutoDispatchPending.mockClear();
    scheduleThreadPrAutoDispatch.mockClear();

    await handler.lockChanged({ backend: "codex", threadId: "parent", locked: true });

    expect(getThreadPrAutoDispatchPending).toHaveBeenCalledWith({ backend: "codex", threadId: "parent" });
    expect(syncThreadPrAutoDispatchCandidates).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex", threadId: "parent", prKeys: [prKey],
    }));
    expect(getPrAutoDispatchCandidateWinner).toHaveBeenCalledWith({ prKey, accepts: expect.any(Function) });
    expect(scheduleThreadPrAutoDispatch).toHaveBeenCalledWith(expect.objectContaining({
      backend: "codex", threadId: "child", allowCancelledRearm: false,
    }));

    // A lock that leaves the candidacy as it was, such as a note edit, does
    // not run the election again.
    scheduleThreadPrAutoDispatch.mockClear();
    syncThreadPrAutoDispatchCandidates.mockResolvedValueOnce([]);
    await handler.lockChanged({ backend: "codex", threadId: "parent", locked: true });
    expect(scheduleThreadPrAutoDispatch).not.toHaveBeenCalled();

    // The lock has already landed, so a failed election is logged, not thrown.
    syncThreadPrAutoDispatchCandidates.mockRejectedValueOnce(new Error("disk full"));
    await expect(handler.lockChanged({ backend: "codex", threadId: "parent", locked: false }))
      .resolves.toBeUndefined();
  });

  it("treats only an actual Auto-fix change as the operator's request", async () => {
    // Rule (oracle): a preference resets the thread's repair attempts and may
    // re-arm a cancelled repair only when it changes the stored value. A
    // stale viewer's toggle repeats the current value, and each repeat used
    // to refill the incident's attempts. Every enabled x previouslyEnabled
    // combination goes through the service's real handler.
    const pr = githubPr({
      number: 3618, org: "pwrdrvr", repo: "PwrAgent", title: "Repeated preference",
      state: "failing", headSha: "c".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3618",
    });
    registerAppServerIpcHandlers();
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      handlePrAutoDispatchSnapshots: (prs: PrSummary[], observedAt: number, operatorInitiated?: boolean) => Promise<void>;
      fetchForgePullRequests: (refs: unknown[]) => Promise<PrSummary[]>;
      backgroundPrPollingEnabled: boolean;
      prAutoDispatchAllowed: boolean;
    };
    const gates = { polling: service.backgroundPrPollingEnabled, allowed: service.prAutoDispatchAllowed };
    service.backgroundPrPollingEnabled = true;
    service.prAutoDispatchAllowed = true;
    const snapshots = vi.spyOn(service, "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
    const fetch = vi.spyOn(service, "fetchForgePullRequests").mockResolvedValue([pr]);
    onTestFinished(() => {
      service.backgroundPrPollingEnabled = gates.polling;
      service.prAutoDispatchAllowed = gates.allowed;
      snapshots.mockRestore();
      fetch.mockRestore();
    });
    const handler = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    const attach = () => service.setThreadPrAttachment("codex:thread-1", {
      backend: "codex", primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [pr],
    });

    for (const enabled of [true, false]) {
      for (const previouslyEnabled of [true, false]) {
        const label = `enabled ${enabled}, previously ${previouslyEnabled}`;
        const changed = enabled !== previouslyEnabled;
        attach();
        getThreadOverlayState.mockResolvedValue({
          backend: "codex", threadId: "thread-1", executionMode: "default",
          extraLinkedDirectories: [], prAutoDispatchEnabled: enabled, prs: [pr],
        } as never);
        resetThreadPrAutoDispatchForOperator.mockClear();
        snapshots.mockClear();

        await handler.preferenceChanged({ backend: "codex", threadId: "thread-1", enabled, previouslyEnabled });

        expect(resetThreadPrAutoDispatchForOperator.mock.calls.length, `${label}: reset`)
          .toBe(enabled && changed ? 1 : 0);
        const initiated = snapshots.mock.calls.map((call) => call[2] === true);
        if (enabled) {
          // The election always runs; only a change may re-arm a cancelled repair.
          expect(initiated.length, `${label}: election`).toBeGreaterThan(0);
          expect(initiated, `${label}: operator-initiated`).toEqual(initiated.map(() => changed));
        } else {
          // A thread that was off had no PRs to hand to another thread.
          expect(initiated, `${label}: re-election`).toEqual(changed ? [true] : []);
        }
      }
    }
  });

  it("does not advertise Auto-fix as active without a primary Git repository", async () => {
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Local scratch directory",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [
          {
            id: "directory:/projects/scratch",
            kind: "local",
            label: "Scratch",
            path: "/projects/scratch",
          },
        ],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prAutoDispatchEnabled: true,
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    expect(autoDispatchHandlers).toBeDefined();
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status).toMatchObject({
        backgroundPollingEnabled: true,
        autoFixAllowed: true,
        autoFixEnabled: true,
        autoFixActive: false,
        guidance: expect.stringContaining("no GitHub primary workspace"),
      });
    });
  });

  it("tells an active Auto-fix turn that it owns the repair", async () => {
    const primaryPr = githubPr({
      number: 1695,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "failing",
      title: "Grok 4.6 pricing mismatch",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1695",
    });
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Grok 4.6 pricing mismatch",
        titleSource: "explicit",
        source: "codex",
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [],
        prs: [primaryPr],
        updatedAt: 2_000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [primaryPr],
      prAutoDispatchEnabled: true,
    });
    getPrAutoDispatchCandidateWinner.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
    } as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect(
        {
          backend: "codex",
          threadId: "thread-1",
        },
        {
          backend: "codex",
          threadId: "thread-1",
        },
      );
      expect(status).toMatchObject({
        autoFixActive: true,
        guidance: expect.stringContaining(
          "Reading this status did not start or convert the current turn into a repair turn",
        ),
      });
      expect(status?.guidance).toContain(
        "current turn is a repair turn only if PwrAgent started it with an Auto-fix PR event",
      );
      expect(status?.guidance).toContain(
        "investigate and fix only the reported failure",
      );
      expect(status?.guidance).toContain(
        "validate, commit, and push the fix to the PR branch",
      );
      expect(status?.guidance).toContain(
        "review findings the user did not ask this turn to address",
      );
    });
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect(
        {
          backend: "codex",
          threadId: "thread-1",
        },
        {
          backend: "codex",
          threadId: "other-thread",
        },
      );
      expect(status).toMatchObject({
        autoFixActive: true,
        guidance: expect.stringContaining(
          "never authorizes the current turn to repair that thread's PR",
        ),
      });
      expect(status?.guidance).toContain(
        "Reading this status did not start or convert the current turn into a repair turn",
      );
    });
  });

  it("keeps Auto-fix PR disabled globally without overwriting its thread setting", async () => {
    prAutomationSettings.state.prAutoDispatchAllowed = false;
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prAutoDispatchEnabled: true,
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    expect(autoDispatchHandlers).toBeDefined();
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status).toMatchObject({
        backgroundPollingEnabled: true,
        autoFixAllowed: false,
        autoFixEnabled: true,
        autoFixActive: false,
        guidance: expect.stringContaining("disabled globally"),
      });
    });

    await autoDispatchHandlers?.preferenceChanged({
      backend: "codex",
      threadId: "thread-1",
      enabled: true,
      previouslyEnabled: false,
    });
    expect(scheduleThreadPrAutoDispatch).not.toHaveBeenCalled();
  });

  it("loads configured budget limits before serving a startup status request", async () => {
    const { APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL } =
      await import("../../shared/ipc");
    prAutomationSettings.state.budgetCapacity = 1_000;
    prAutomationSettings.state.budgetRefillPerMinute = 60;
    prAutomationSettings.state.pauseWhenBudgetEmpty = false;

    registerAppServerIpcHandlers();

    expect(await handlers.get(
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
    )?.()).toMatchObject({
      capacity: 1_000,
      refillPerMinute: 60,
    });
    expect(prAutomationSettings.read).toHaveBeenCalledTimes(1);
    expect(getPrAutoDispatchBudgetStatus).toHaveBeenCalledWith({
      config: {
        capacity: 1_000,
        refillPerMinute: 60,
        pauseWhenEmpty: false,
      },
      now: expect.any(Number),
    });
  });

  it("broadcasts each durable budget pause only once", async () => {
    const {
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
      PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
    } = await import("../../shared/ipc");
    prAutomationSettings.state.budgetPaused = true;

    registerAppServerIpcHandlers();
    const readStatus = handlers.get(
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
    );

    await readStatus?.();
    await readStatus?.();

    expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledTimes(1);
    expect(prAutoDispatchBudgetStatusSend).toHaveBeenLastCalledWith(
      PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
      expect.objectContaining({ paused: true, pausedAt: 1_000 }),
    );

    prAutomationSettings.state.budgetPausedAt = 2_000;
    await readStatus?.();

    expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledTimes(2);
    expect(prAutoDispatchBudgetStatusSend).toHaveBeenLastCalledWith(
      PR_AUTO_DISPATCH_BUDGET_CHANGED_EVENT_CHANNEL,
      expect.objectContaining({ paused: true, pausedAt: 2_000 }),
    );
  });

  it("resolves activity titles without depending on retained navigation rows or refreshing thread lists", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { PrActivityJournal } = await import("../pr-status/pr-activity");
    const journal = new PrActivityJournal();
    const service = appServerService as unknown as { prActivity: typeof journal };
    const previous = service.prActivity;
    service.prActivity = journal;
    const summary: NavigationThreadSummary = {
      id: "off-page-parent", source: "codex", title: "Collapsed project parent", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false }, hasActiveSubAgent: true,
    };
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === summary.id ? summary : undefined);
    for (let i = 0; i < 2; i++) journal.record({ category: "budget", source: "background poll",
      message: "PR check allowed", budget: "polling", delta: -1,
      threadKeys: ["codex:off-page-parent", "codex:unknown"], prKeys: [],
    });
    listThreads.mockClear();
    try {
      expect(appServerService.getPrActivity().threadTitles).toEqual({ "codex:off-page-parent": summary.title });
      expect(getCachedThreadSummary).toHaveBeenCalledTimes(2);
      expect(getCachedThreadSummary).toHaveBeenCalledWith({ backend: "codex", threadId: summary.id });
      summary.title = "Renamed parent";
      summary.hasActiveSubAgent = false;
      expect(appServerService.getPrActivity().threadTitles).toEqual({ "codex:off-page-parent": "Renamed parent" });
      expect(listThreads).not.toHaveBeenCalled();
    } finally {
      service.prActivity = previous;
    }
  });

  it("re-evaluates Continue After waits when background PR polling is turned off, and not on an unchanged read", async () => {
    // Turning polling off sends no PR event, so a held wait would keep
    // claiming a recheck that cannot happen until something else evaluated it.
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const handlePrEvent = vi.fn(async () => undefined);
    const service = appServerService as unknown as {
      getOverlayStore(): { peekPrAutoDispatchBudgetStatus: () => Promise<{ paused: boolean }> };
      syncPrPollingSchedulerState(): void;
      stopPrPollingScheduler(): void;
      threadDependencyCoordinator?: unknown;
      settledBackgroundPrPolling?: boolean;
    };
    const previous = { coordinator: service.threadDependencyCoordinator, settled: service.settledBackgroundPrPolling };
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const overlay = vi.spyOn(service, "getOverlayStore")
      .mockReturnValue({ peekPrAutoDispatchBudgetStatus: async () => ({ paused: false }) });
    const stopped = vi.spyOn(service, "stopPrPollingScheduler");
    service.threadDependencyCoordinator = { handlePrEvent };
    service.settledBackgroundPrPolling = true;
    prAutomationSettings.state.backgroundPrPollingEnabled = false;
    try {
      for (let read = 0; read < 2; read++) {
        await new Promise<void>((resolve) => {
          stopped.mockImplementationOnce(resolve);
          service.syncPrPollingSchedulerState();
        });
      }
      expect(handlePrEvent).toHaveBeenCalledExactlyOnceWith();
    } finally {
      stopped.mockRestore(); overlay.mockRestore(); mode.mockRestore();
      service.threadDependencyCoordinator = previous.coordinator;
      service.settledBackgroundPrPolling = previous.settled;
    }
  });

  it("observing polling settings never rewrites the repair budget or its durable pause", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { appServerService } = await import("../shell/ipc/app-server");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pr-settings-observation-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore(): typeof store;
      syncPrPollingSchedulerState(): void;
      stopPrPollingScheduler(): void;
    };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const stopped = vi.spyOn(service, "stopPrPollingScheduler");
    prAutomationSettings.state.backgroundPrPollingEnabled = false;
    prAutomationSettings.state.prAutoDispatchAllowed = false;
    try {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 8 }), fc.boolean(), async (observations, paused) => {
        db.raw.prepare("INSERT OR REPLACE INTO pr_auto_dispatch_budget(scope, tokens, updated_at, paused_at) VALUES ('profile', 1, ?, ?)")
          .run(1, paused ? 1 : null);
        const before = db.raw.prepare("SELECT * FROM pr_auto_dispatch_budget").all();
        const { writes } = await measureSqliteWrites(async () => {
          for (let index = 0; index < observations; index++) {
            await new Promise<void>(resolve => {
              stopped.mockImplementationOnce(resolve);
              service.syncPrPollingSchedulerState();
            });
          }
        });
        expect(db.raw.prepare("SELECT * FROM pr_auto_dispatch_budget").all()).toEqual(before);
        expect(writes).toMatchObject({ commits: 0, statements: 0, rowsChanged: 0, walBytes: 0 });
        expectSqliteWriteBudget({ scenario: "owner-pr-polling-settings-observations", writes,
          note: "Repair-budget settings observations use the existing read-only projection and preserve the durable pause/refill anchor: zero commits or WAL, 0 MB/day.",
        });
      }), { numRuns: 10 });
    } finally {
      stopped.mockRestore();
      overlay.mockRestore();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("keeps paused lookup observations read-only, including empty and full-budget lookups", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { appServerService } = await import("../shell/ipc/app-server");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("paused-pr-lookups-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      prAutoDispatchBudgetPaused: boolean;
      prAutoDispatchBudgetConfig: { capacity: number; refillPerMinute: number; pauseWhenEmpty: boolean };
      handlePrAutoDispatchSnapshots: (prs: PrSummary[], now: number) => Promise<void>;
    };
    const previousPaused = service.prAutoDispatchBudgetPaused;
    const previousConfig = service.prAutoDispatchBudgetConfig;
    const config = { capacity: 30, refillPerMinute: 1, pauseWhenEmpty: true };
    service.prAutoDispatchBudgetPaused = true;
    service.prAutoDispatchBudgetConfig = config;
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const peek = vi.spyOn(store, "peekPrAutoDispatchBudgetStatus");
    const now = Date.now();
    const pr: PrSummary = { provider: "github.com", org: "fixture", repo: "repo", number: 1,
      url: "https://github.com/fixture/repo/pull/1", state: "passing", lifecycleState: "open" };
    try {
      // Setup is outside the measured operation. The full bucket remains
      // explicitly paused until another instance/operator resumes it.
      db.raw.prepare("INSERT INTO pr_auto_dispatch_budget(scope, tokens, updated_at, paused_at) VALUES ('profile', ?, ?, ?)")
        .run(config.capacity, now, now);
      const { writes } = await measureSqliteWrites(async () => {
        for (let i = 0; i < 100; i++) {
          await service.handlePrAutoDispatchSnapshots(i % 2 === 0 ? [] : [pr], now + i * 60_000);
        }
      });
      expect(peek).toHaveBeenCalledTimes(100);
      expect(service.prAutoDispatchBudgetPaused).toBe(true);
      expect(writes.commits).toBe(0);
      expect(writes.statements).toBe(0);
      expect(writes.walBytes).toBe(0);
      expectSqliteWriteBudget({ scenario: "pr-activity-paused-lookup-observations", writes,
        note: "100 service-level paused lookup observations (50 empty, 50 with a PR), full bucket: zero commits/writes/WAL; 0 MB/day at one lookup/minute",
      });
      await store.resumePrAutoDispatchBudget({ config, now });
      await service.handlePrAutoDispatchSnapshots([], now);
      expect(service.prAutoDispatchBudgetPaused).toBe(false);
    } finally {
      overlay.mockRestore();
      service.prAutoDispatchBudgetPaused = previousPaused;
      service.prAutoDispatchBudgetConfig = previousConfig;
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("repairs legacy default-branch attachments once, even offline, without losing explicit PRs or feature history", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { appServerService } = await import("../shell/ipc/app-server");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("legacy-pr-discovery-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      getPrGraphqlClient: () => unknown;
      primeDiscoveryBranchLookups: (contexts: { branch: string; directoryPaths: string[] }[]) => Promise<void>;
    };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    try {
      await runGitCommand(temp.tempDir, ["init", "-b", "main"]);
      await runGitCommand(temp.tempDir, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "fixture"]);
      await runGitCommand(temp.tempDir, ["remote", "add", "origin", "https://github.com/openai/codex.git"]);
      await runGitCommand(temp.tempDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      await runGitCommand(temp.tempDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
      const fetchPullRequestsForBranches = vi.fn(async () => {
        throw new Error("Default branches must not be prefetched");
      });
      const graphql = vi.spyOn(service, "getPrGraphqlClient").mockReturnValue({ fetchPullRequestsForBranches });
      try {
        await service.primeDiscoveryBranchLookups([{ branch: "main", directoryPaths: [temp.tempDir] }]);
        expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
      } finally {
        graphql.mockRestore();
      }
      const request = { backend: "codex", threadId: "legacy-main", branch: "main", directoryPaths: [temp.tempDir] } satisfies RefreshThreadPullRequestsRequest;
      const requestKey = buildThreadPrRequestKey(request);
      const lookupKey = buildPrLookupKey(request);
      const badPr = githubPr({ number: 14495, org: "openai", repo: "codex", state: "merged", url: "https://github.com/openai/codex/pull/14495" });
      Object.assign(badPr, { headRefName: "main", headSha: "a".repeat(40), linkedDirectoryPaths: [temp.tempDir],
        sourceRepository: { provider: "github.com", org: "unrelated", repo: "codex" } });
      const featurePr = { ...badPr, number: 10, headRefName: "fix/old-feature", sourceRepository: undefined,
        state: "pending" as const, checkState: "pending" as const, lifecycleState: "open" as const,
        url: "https://github.com/openai/codex/pull/10" };
      const canonicalFeaturePr = { ...featurePr, state: "passing" as const, checkState: "passing" as const,
        lifecycleState: "merged" as const };
      const explicitPr = { ...badPr, number: 11, explicitlyAttached: true as const,
        url: "https://github.com/openai/codex/pull/11" };
      await store.setThreadPullRequests({ backend: "codex", threadId: request.threadId,
        prs: [badPr, featurePr], fetchedAt: Date.now() - 120_000, refreshKey: requestKey });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: explicitPr });
      await store.writePrLookupCacheEntry({ lookupKey, provider: "github.com", branch: "main",
        directoryPaths: [temp.tempDir], fetchedAt: Date.now(), prs: [badPr] });
      await store.writePrStatusCacheEntries([{
        provider: "github.com", prKey: "github.com/openai/codex#10", fetchedAt: Date.now() - 30_000,
        pr: canonicalFeaturePr,
      }]);
      // The federation canonicalizer must hide old automatic matches before
      // the owner has selected/refreshed this thread. It must not write.
      const { writes: viewerWrites } = await measureSqliteWrites(async () => {
        expect(await appServerService.canonicalizeStoredPullRequests([badPr, featurePr, explicitPr]))
          .toEqual([canonicalFeaturePr, explicitPr]);
      });
      expect(viewerWrites.commits).toBe(0);
      isGhAvailable.mockResolvedValue(false);
      const { writes } = await measureSqliteWrites(async () => {
        for (let i = 0; i < 10; i++) {
          expect((await appServerService.refreshThreadPullRequests(request)).prs).toEqual([canonicalFeaturePr, explicitPr]);
        }
      });
      expect((await store.getThreadOverlayState(request))?.prs).toEqual([featurePr, explicitPr]);
      expectSqliteWriteBudget({ scenario: "legacy-pr-discovery-repair", writes,
        note: "One legacy attachment repair followed by 9 unchanged offline refreshes: one boundary repair, zero steady-state writes (0 MB/day after repair).",
      });
      expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ notification: expect.objectContaining({
        method: "thread/pullRequests/updated", params: expect.objectContaining({ prs: [canonicalFeaturePr, explicitPr] }),
      }) }));
      // The persisted branch cache must not copy the same bad match onto a
      // second thread, even before a fresh provider lookup gets to run.
      isGhAvailable.mockResolvedValue(true);
      expect((await appServerService.refreshThreadPullRequests({ ...request, threadId: "another-main" })).prs).toEqual([]);
      expect((await store.getThreadOverlayState({ backend: "codex", threadId: "another-main" }))?.prs).toEqual([]);
    } finally {
      overlay.mockRestore();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("keeps thread preferences intact while a durable budget safety stop pauses Auto-fix PR", async () => {
    const {
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
      APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL,
    } = await import("../../shared/ipc");
    prAutomationSettings.state.budgetPaused = true;
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prAutoDispatchEnabled: true,
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status).toMatchObject({
        autoFixAllowed: true,
        autoFixEnabled: true,
        autoFixActive: false,
        guidance: expect.stringContaining("automatic repair budget is empty"),
      });
    });

    expect(await handlers.get(
      APP_SERVER_GET_PR_AUTO_DISPATCH_BUDGET_STATUS_CHANNEL,
    )?.()).toMatchObject({ paused: true });
    expect(await handlers.get(
      APP_SERVER_RESUME_PR_AUTO_DISPATCH_BUDGET_CHANNEL,
    )?.()).toMatchObject({ paused: false });
    expect(resumePrAutoDispatchBudget).toHaveBeenCalledTimes(1);
    expect(await autoDispatchHandlers?.inspect({
      backend: "codex",
      threadId: "thread-1",
    })).toMatchObject({ autoFixEnabled: true });
  });

  it("applies a published kill switch without an asynchronous settings race", async () => {
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prAutoDispatchEnabled: true,
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    prAutomationSettings.read.mockClear();

    prAutomationSettings.state.prAutoDispatchAllowed = false;
    prAutomationSettings.emitConfigWritten();
    await vi.waitFor(() => {
      expect(prAutomationSettings.read).toHaveBeenCalledTimes(1);
    });

    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    expect(autoDispatchHandlers).toBeDefined();
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status).toMatchObject({
        backgroundPollingEnabled: true,
        autoFixAllowed: false,
      });
    });

    const status = await autoDispatchHandlers?.inspect({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(status).toMatchObject({
      backgroundPollingEnabled: true,
      autoFixAllowed: false,
    });
    expect(scheduleThreadPrAutoDispatch).not.toHaveBeenCalled();
  });

  it("keeps a new PR watch pending when the cached outcome is stale", async () => {
    const stalePr = githubPr({
      number: 1128,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "PR automation",
      state: "failing",
      headSha: "a".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1128",
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/pwrdrvr/pwragent#1128": {
        provider: "github.com",
        prKey: "github.com/pwrdrvr/pwragent#1128",
        fetchedAt: Date.now() - 60_000,
        pr: stalePr,
      },
    });
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "PR automation",
        titleSource: "explicit",
        source: "codex",
        gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [
          {
            id: "directory:/repo/PwrAgent",
            kind: "local",
            label: "PwrAgent",
            path: "/repo/PwrAgent",
          },
        ],
        prs: [stalePr],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePr],
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status?.backgroundPollingEnabled).toBe(true);
    });
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    const response = await watchHandler?.({
      backend: "codex",
      threadId: "thread-1",
      notifyOn: ["failure"],
    });

    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          watch: {
            prKey: "github.com/pwrdrvr/pwragent#1128",
            notifyOn: ["failure"],
          },
        },
      },
    });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
    expect(claimThreadPrStatusWatches).not.toHaveBeenCalled();
  });

  async function prepareWatchForAttachedPr(
    attached: PrSummary,
    options: { autoFixEnabled?: boolean; fetchedAt?: number; gitOriginUrl?: string } = {},
  ) {
    readPrStatusCache.mockResolvedValueOnce({
      [buildPullRequestStatusKey(attached)]: {
        provider: "github.com",
        prKey: buildPullRequestStatusKey(attached),
        fetchedAt: options.fetchedAt ?? Date.now() - 60_000,
        pr: attached,
      },
    });
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "PR automation",
        titleSource: "explicit",
        source: "codex",
        gitOriginUrl: options.gitOriginUrl ?? "git@github.com:pwrdrvr/PwrAgent.git",
        linkedDirectories: [
          {
            id: "directory:/repo/PwrAgent",
            kind: "local",
            label: "PwrAgent",
            path: "/repo/PwrAgent",
          },
        ],
        prs: [attached],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [attached],
      prAutoDispatchEnabled: options.autoFixEnabled,
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({
        backend: "codex",
        threadId: "thread-1",
      });
      expect(status?.backgroundPollingEnabled).toBe(true);
    });
    return setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0] as (
      args: WatchThreadPullRequestToolArgs,
    ) => Promise<PwrAgentThreadInspectionResponse>;
  }

  async function requestWatchForAttachedPr(
    attached: PrSummary,
    notifyOn: ThreadPullRequestWatchEvent[],
    options: { autoFixEnabled?: boolean; url?: string; gitOriginUrl?: string } = {},
  ) {
    const watchHandler = await prepareWatchForAttachedPr(attached, options);
    return await watchHandler({
      backend: "codex",
      threadId: "thread-1",
      notifyOn,
      url: options.url,
    });
  }

  /** The watch tool's result, or a failure that names the error. */
  function pullRequestWatchOf(response: PwrAgentThreadInspectionResponse | undefined) {
    if (!response?.ok || !("pullRequestWatch" in response.data)) {
      throw new Error(`Expected a pull request watch result: ${JSON.stringify(response)}`);
    }
    return response.data.pullRequestWatch;
  }

  it.each(["success", "merged"] as const)("attributes guidance requested while arming a PR %s watch to that watch", async (event) => {
    const pr = githubPr({
      number: 3198, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headSha: "a".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3198",
    });
    const watch = await prepareWatchForAttachedPr(pr, { fetchedAt: Date.now() });
    const { appServerService } = await import("../shell/ipc/app-server");
    const owner = appServerService as unknown as {
      threadStackGuidance(prs: PrSummary[], source: string): Promise<{ text: string }[]>;
    };
    const guidance = vi.spyOn(owner, "threadStackGuidance");
    try {
      const response = await watch({ backend: "codex", threadId: "thread-1", url: pr.url, notifyOn: [event] });
      expect(pullRequestWatchOf(response).armed).toBe(true);
      expect(guidance.mock.calls.map(([, source]) => source)).toEqual(["pr-watch", "pr-watch"]);
    } finally {
      guidance.mockRestore();
    }
  });

  it.each([
    ["merged", "success", 0],
    ["closed", "failure", 60_000],
  ] as const)("replays a PR's %s observation that arrives before its CI watch is inserted", async (lifecycleState, outcome, age) => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const pending = githubPr({
      number: 3195, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headSha: "a".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3195",
    });
    const watchHandler = await prepareWatchForAttachedPr(pending, { fetchedAt: Date.now() - age - 1000 });
    const final = { ...pending, lifecycleState };
    const fetchedAt = Date.now() - age;
    const replay = vi.spyOn(appServerService["getPrStatusWatchCoordinator"](), "handleStatusSnapshot").mockResolvedValue(0);
    onTestFinished(() => replay.mockRestore());
    registerThreadPrStatusWatch.mockImplementationOnce(async ({ watch }) => {
      appServerService["prStatusRegistry"].set(buildPullRequestStatusKey(final), { pr: final, fetchedAt });
      return { status: "watching", existed: false, watch };
    });

    await watchHandler({ backend: "codex", threadId: "thread-1", notifyOn: [outcome] });

    // A terminal PR leaves the poll rotation. Registration must offer the
    // final canonical observation even if that poll could not see the watch.
    expect(replay).toHaveBeenCalledExactlyOnceWith(final, fetchedAt);
  });

  it("arms a CI watch after rerun_failed_ci_jobs while the cache still holds the replaced failure", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { appServerService } = await import("../shell/ipc/app-server");
    const headSha = "a".repeat(40);
    const failedCheckUrl = "https://github.com/pwrdrvr/PwrAgent/actions/runs/42/job/1";
    // Attempt 1 failed. The cache read it seconds ago, well inside the window
    // in which a cached outcome counts as already known.
    const failing = githubPr({
      number: 3174, org: "pwrdrvr", repo: "PwrAgent", title: "Re-run CI", state: "failing",
      headSha, failedCheckUrl, url: "https://github.com/pwrdrvr/PwrAgent/pull/3174",
    });
    const watchHandler = await prepareWatchForAttachedPr(failing, { fetchedAt: Date.now() - 2_000 });
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pr-watch-rerun-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      forgePrToolService: () => { execute: (...args: unknown[]) => Promise<unknown> };
      forgePrToolScope: (...args: unknown[]) => Promise<unknown>;
      collectPrPollTargets: () => unknown[];
      ciRerunsByPrKey?: Map<string, unknown>;
    };
    const execute = vi.fn(async () => ({
      requested: true, runId: 42, runAttempt: 2, headSha,
      repository: { provider: "github", host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
    }));
    const forge = vi.spyOn(service, "forgePrToolService").mockReturnValue({ execute });
    const scope = vi.spyOn(service, "forgePrToolScope").mockResolvedValue({});
    // No poll runs here: the refresh it queues is covered by the next test.
    const pollTargets = vi.spyOn(service, "collectPrPollTargets").mockReturnValue([]);
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    try {
      await store.setThreadPullRequests({
        backend: "codex", threadId: "thread-1", prs: [failing], fetchedAt: Date.now(), refreshKey: "fixture",
      });
      const { writes } = await measureSqliteWrites(async () => {
        await appServerService.runForgePrToolForAgent(
          "rerun_failed_ci_jobs",
          { runId: 42 },
          { backend: "codex", threadId: "thread-1", transport: "codex_dynamic_tool" },
        );
      });
      // The re-run is remembered in memory; nothing is written.
      expect(writes.commits).toBe(0);
      expect(writes.statements).toBe(0);

      // The thread's next call, within seconds: before the fix this returned
      // currentOutcome "failure" and created no watch.
      const first = pullRequestWatchOf(await watchHandler({
        backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
      }));
      expect(first).toMatchObject({
        armed: true,
        reason: "armed",
        coveredByAutoFix: [],
        watch: {
          kind: "checks",
          headSha,
          notifyOn: ["success", "failure"],
          baseline: { outcome: "failure", failedCheckUrl, runAttempt: 2 },
        },
        message: expect.stringContaining("(attempt 2)"),
      });
      expect(first).not.toHaveProperty("currentOutcome");
      expect(first.message).toContain("predates the re-run");
      // The baseline is the outcome the watch must not fire on.
      expect(claimThreadPrStatusWatches).not.toHaveBeenCalled();
      const stored = await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId: "thread-1" });
      expect(stored).toEqual([expect.objectContaining({
        watchId: first.watch!.watchId,
        baseline: expect.objectContaining({ outcome: "failure", failedCheckUrl }),
      })]);

      const second = pullRequestWatchOf(await watchHandler({
        backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
      }));
      expect(second).toMatchObject({
        armed: true,
        reason: "already_armed",
        watch: { watchId: first.watch!.watchId },
      });
      expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId: "thread-1" }))
        .toHaveLength(1);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      overlay.mockRestore();
      pollTargets.mockRestore();
      scope.mockRestore();
      forge.mockRestore();
      service.ciRerunsByPrKey?.clear();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("records a GitLab pipeline retry so the next watch waits past the failure it replaced", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const headSha = "f".repeat(40);
    const failing: PrSummary = {
      ...githubPr({
        number: 18, org: "pwrdrvr", repo: "PwrAgent", state: "failing", headSha,
        url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/18",
      }),
      provider: "gitlab.com",
    };
    registerThreadPrStatusWatch.mockClear();
    const watchHandler = await prepareWatchForAttachedPr(failing, {
      fetchedAt: Date.now() - 2_000,
      gitOriginUrl: "git@gitlab.com:pwrdrvr/PwrAgent.git",
    });
    const service = appServerService as unknown as {
      forgePrToolService: () => { execute: (...args: unknown[]) => Promise<unknown> };
      forgePrToolScope: (...args: unknown[]) => Promise<unknown>;
      collectPrPollTargets: () => unknown[];
      ciRerunsByPrKey: Map<string, unknown>;
    };
    // The GitLab client's retry result: a pipeline id and its head, no attempt.
    const execute = vi.fn(async () => ({
      requested: true, runId: 901, headSha,
      repository: { provider: "gitlab", host: "gitlab.com", owner: "pwrdrvr", repo: "PwrAgent" },
    }));
    const forge = vi.spyOn(service, "forgePrToolService").mockReturnValue({ execute });
    const scope = vi.spyOn(service, "forgePrToolScope").mockResolvedValue({});
    const pollTargets = vi.spyOn(service, "collectPrPollTargets").mockReturnValue([]);
    try {
      await appServerService.runForgePrToolForAgent(
        "rerun_failed_ci_jobs",
        { runId: 901 },
        { backend: "codex", threadId: "thread-1", transport: "codex_dynamic_tool" },
      );
      expect(service.ciRerunsByPrKey.get(buildPullRequestStatusKey(failing)))
        .toEqual({ headSha, runId: 901, requestedAt: expect.any(Number) });
      const result = pullRequestWatchOf(await watchHandler({
        backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
      }));
      expect(result).toMatchObject({
        armed: true,
        reason: "armed",
        watch: {
          kind: "checks",
          headSha,
          runId: 901,
          baseline: { outcome: "failure", rerunRequestedAt: expect.any(Number) },
        },
      });
      expect(result).not.toHaveProperty("currentOutcome");
      expect(result.watch).not.toHaveProperty("runAttempt");
      expect(result.watch?.baseline).not.toHaveProperty("runAttempt");
      expect(result.message).toContain("predates the re-run");
    } finally {
      pollTargets.mockRestore();
      scope.mockRestore();
      forge.mockRestore();
      service.ciRerunsByPrKey.clear();
    }
  });

  it("records a re-run only for the calling thread's open PRs at the run's head", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const failing = githubPr({
      number: 3176, org: "pwrdrvr", repo: "PwrAgent", state: "failing",
      headSha: "a".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3176",
    });
    await prepareWatchForAttachedPr(failing, { fetchedAt: Date.now() });
    const service = appServerService as unknown as {
      forgePrToolService: () => { execute: (...args: unknown[]) => Promise<unknown> };
      forgePrToolScope: (...args: unknown[]) => Promise<unknown>;
      requestPriorityPrRefresh: (prKeys: ReadonlySet<string>) => void;
      ciRerunsByPrKey: Map<string, unknown>;
    };
    const repository = { provider: "github", host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
    const execute = vi.fn();
    const forge = vi.spyOn(service, "forgePrToolService").mockReturnValue({ execute });
    const scope = vi.spyOn(service, "forgePrToolScope").mockResolvedValue({});
    const refresh = vi.spyOn(service, "requestPriorityPrRefresh").mockImplementation(() => undefined);
    const context = { backend: "codex" as const, threadId: "thread-1", transport: "codex_dynamic_tool" as const };
    try {
      // A run at another head re-ran CI for a different commit.
      execute.mockResolvedValueOnce({ requested: true, runId: 7, headSha: "b".repeat(40), repository });
      await appServerService.runForgePrToolForAgent("rerun_failed_ci_jobs", { runId: 7 }, context);
      // A run in another repository.
      execute.mockResolvedValueOnce({ requested: true, runId: 8, headSha: "a".repeat(40),
        repository: { ...repository, repo: "docs.pwragent.ai" } });
      await appServerService.runForgePrToolForAgent("rerun_failed_ci_jobs", { runId: 8 }, context);
      expect(service.ciRerunsByPrKey.size).toBe(0);

      execute.mockResolvedValueOnce({ requested: true, runId: 9, repository });
      await appServerService.runForgePrToolForAgent("rerun_failed_ci_jobs", { runId: 9 }, context);
      // Without a known head, every attached open PR in the repository counts.
      expect([...service.ciRerunsByPrKey.keys()]).toEqual([buildPullRequestStatusKey(failing)]);
      // One priority refresh per re-run, for the recorded PRs only.
      expect(refresh).toHaveBeenCalledTimes(3);
      expect(refresh.mock.calls.map(([prKeys]) => [...prKeys])).toEqual([
        [], [], [buildPullRequestStatusKey(failing)],
      ]);
    } finally {
      refresh.mockRestore();
      scope.mockRestore();
      forge.mockRestore();
      service.ciRerunsByPrKey.clear();
    }
  });

  it("records a re-run for a thread no navigation refresh has listed, so its next watch arms", async () => {
    // The re-run read only the attachments the navigation refresh fills in.
    // A thread outside every snapshot recorded nothing, and its watch call
    // then saw the replaced failure as final (#3174).
    const { appServerService } = await import("../shell/ipc/app-server");
    const headSha = "4".repeat(40);
    const failing = githubPr({
      number: 3192, org: "pwrdrvr", repo: "PwrAgent", state: "failing", headSha,
      headRefName: "fix/rerun-unlisted", url: "https://github.com/pwrdrvr/PwrAgent/pull/3192",
    });
    const prKey = buildPullRequestStatusKey(failing);
    readPrStatusCache.mockResolvedValueOnce({
      [prKey]: { provider: "github.com", prKey, fetchedAt: Date.now() - 2_000, pr: failing },
    });
    listThreads.mockResolvedValueOnce([] as never);
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-unlisted"
      ? {
          id: "thread-unlisted",
          title: "Unlisted re-run",
          source: "claude",
          linkedDirectories: [{
            id: "/repo/PwrAgent",
            kind: "worktree",
            label: "PwrAgent",
            path: "/repo/PwrAgent",
            worktreePath: "/worktrees/rerun/PwrAgent",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrAgent",
    } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "claude",
      threadId: "thread-unlisted",
      executionMode: "full-access",
      extraLinkedDirectories: [],
      prs: [failing],
    });
    registerThreadPrStatusWatch.mockClear();
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
    await vi.waitFor(async () => {
      const status = await autoDispatchHandlers?.inspect({ backend: "claude", threadId: "thread-unlisted" });
      expect(status?.backgroundPollingEnabled).toBe(true);
    });
    const service = appServerService as unknown as {
      forgePrToolService: () => { execute: (...args: unknown[]) => Promise<unknown> };
      forgePrToolScope: (...args: unknown[]) => Promise<unknown>;
      requestPriorityPrRefresh: (prKeys: ReadonlySet<string>) => void;
      ciRerunsByPrKey: Map<string, unknown>;
    };
    const execute = vi.fn(async () => ({
      requested: true, runId: 43, runAttempt: 2, headSha,
      repository: { provider: "github", host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
    }));
    const forge = vi.spyOn(service, "forgePrToolService").mockReturnValue({ execute });
    const scope = vi.spyOn(service, "forgePrToolScope").mockResolvedValue({});
    const refresh = vi.spyOn(service, "requestPriorityPrRefresh").mockImplementation(() => undefined);
    try {
      expect(appServerService.readPrimaryGitRepository("claude", "thread-unlisted")).toBeUndefined();
      await appServerService.runForgePrToolForAgent(
        "rerun_failed_ci_jobs",
        { runId: 43 },
        { backend: "claude", threadId: "thread-unlisted", transport: "codex_dynamic_tool" },
      );
      expect([...service.ciRerunsByPrKey.keys()]).toEqual([prKey]);
      expect(refresh.mock.calls.map(([prKeys]) => [...prKeys])).toEqual([[prKey]]);

      const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
      const result = pullRequestWatchOf(await watchHandler?.({
        backend: "claude", threadId: "thread-unlisted", notifyOn: ["success", "failure"],
      }));
      expect(result).toMatchObject({
        armed: true,
        reason: "armed",
        watch: {
          headSha,
          runAttempt: 2,
          runId: 43,
          baseline: { outcome: "failure", runAttempt: 2 },
        },
      });
      expect(result).not.toHaveProperty("currentOutcome");
    } finally {
      refresh.mockRestore();
      scope.mockRestore();
      forge.mockRestore();
      service.ciRerunsByPrKey.clear();
    }
  });

  it("names the running re-run's attempt on a watch armed after its checks started", async () => {
    // No final outcome yet means no baseline. The attempt used to ride only
    // on the baseline, so this watch never showed it.
    const { appServerService } = await import("../shell/ipc/app-server");
    const headSha = "5".repeat(40);
    const running = githubPr({
      number: 3194, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headSha,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3194",
    });
    const watchHandler = await prepareWatchForAttachedPr(running, { fetchedAt: Date.now() - 1_000 });
    const service = appServerService as unknown as {
      ciRerunsByPrKey: Map<string, { headSha?: string; runId: number; runAttempt?: number; requestedAt: number }>;
    };
    service.ciRerunsByPrKey.set(buildPullRequestStatusKey(running), {
      headSha, runId: 44, runAttempt: 3, requestedAt: Date.now() - 60_000,
    });
    try {
      const result = pullRequestWatchOf(await watchHandler({
        backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
      }));
      expect(result).toMatchObject({ armed: true, watch: { runAttempt: 3, runId: 44 } });
      expect(result.watch).not.toHaveProperty("baseline");
      expect(result.message).toContain("(attempt 3)");
    } finally {
      service.ciRerunsByPrKey.clear();
    }
  });

  it("arms past a stale result when the checkout is past the cached head after a push", async () => {
    const headSha = "6".repeat(40);
    const pushedHead = "7".repeat(40);
    const passing = githubPr({
      number: 3195, org: "pwrdrvr", repo: "PwrAgent", state: "passing", headSha,
      headRefName: "fix/push-then-watch", linkedDirectoryPaths: ["/repo/PwrAgent"],
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3195",
    });
    registerThreadPrStatusWatch.mockClear();
    const watchHandler = await prepareWatchForAttachedPr(passing, { fetchedAt: Date.now() - 1_000 });
    claimThreadPrStatusWatches.mockClear();
    // Git cannot tell: today's answer, the fresh result is final.
    const unknown = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
    }));
    expect(unknown).toMatchObject({ armed: false, reason: "outcome_already_final", currentOutcome: "success" });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
    expect(readLocalHeadPastPrHead).toHaveBeenLastCalledWith({
      directories: ["/repo/PwrAgent"], cachedHeadSha: headSha, headRefName: "fix/push-then-watch",
    });

    // The checkout is past the cached head: that pass was the old head's.
    readLocalHeadPastPrHead.mockResolvedValueOnce(pushedHead);
    const pushed = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
    }));
    expect(pushed).toMatchObject({
      armed: true,
      reason: "armed",
      watch: { headSha, baseline: { outcome: "success" } },
    });
    expect(pushed).not.toHaveProperty("currentOutcome");
    expect(pushed.watch).not.toHaveProperty("runAttempt");
    expect(pushed.message).toContain(`checkout is at ${pushedHead.slice(0, 7)}`);
    // The stale outcome is never offered to the new watch as a snapshot.
    expect(claimThreadPrStatusWatches).not.toHaveBeenCalled();
  });

  it("reports a fresh final outcome without arming, and arms past it on waitForNextResult", async () => {
    const failing = githubPr({
      number: 3175, org: "pwrdrvr", repo: "PwrAgent", state: "failing",
      headSha: "b".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3175",
    });
    registerThreadPrStatusWatch.mockClear();
    const watchHandler = await prepareWatchForAttachedPr(failing, { fetchedAt: Date.now() - 1_000 });

    const known = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"],
    }));
    expect(known).toMatchObject({
      armed: false,
      reason: "outcome_already_final",
      currentOutcome: "failure",
      message: expect.stringContaining("waitForNextResult: true"),
    });
    expect(known).not.toHaveProperty("watch");
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();

    const next = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"], waitForNextResult: true,
    }));
    expect(next).toMatchObject({
      armed: true,
      reason: "armed",
      watch: { kind: "checks", createdBy: "agent", baseline: { outcome: "failure" } },
    });
    expect(next).not.toHaveProperty("currentOutcome");
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
    expect(claimThreadPrStatusWatches).not.toHaveBeenCalled();
    expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
      notification: {
        method: "thread/prWatches/updated",
        params: { backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(failing) },
      },
    }));

    // A merge watch armed beside a finished CI result must not read as a
    // wait for that result.
    registerThreadPrStatusWatch.mockClear();
    const mixed = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure", "merged", "closed"],
    }));
    expect(mixed).toMatchObject({
      armed: false,
      reason: "outcome_already_final",
      currentOutcome: "failure",
      terminalWatch: { kind: "terminal", notifyOn: ["merged", "closed"] },
      message: expect.stringContaining("No CI watch was created"),
    });
    expect(mixed).not.toHaveProperty("watch");
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
  });

  it("claims Auto-fix covers a failure only when no failure baseline exists at the head", async () => {
    const pending = githubPr({
      number: 3177, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headSha: "c".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3177",
    });
    getPrAutoDispatchCandidateWinner.mockResolvedValue({ backend: "codex", threadId: "thread-1" } as never);
    const covered = pullRequestWatchOf(await requestWatchForAttachedPr(pending, ["success", "failure"], {
      autoFixEnabled: true,
    }));
    expect(covered).toMatchObject({
      armed: true,
      coveredByAutoFix: ["failure"],
      watch: { failureHandledByAutoFix: true },
    });
  });

  it("does not claim Auto-fix covers a failure that repeats a baseline failure at the head", async () => {
    // A failure that repeats at the same head is an Auto-fix duplicate: it
    // will not wake the thread, so the watch must say so and handle it.
    const failing = githubPr({
      number: 3178, org: "pwrdrvr", repo: "PwrAgent", state: "failing",
      headSha: "c".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3178",
    });
    getPrAutoDispatchCandidateWinner.mockResolvedValue({ backend: "codex", threadId: "thread-1" } as never);
    const watchHandler = await prepareWatchForAttachedPr(failing, { autoFixEnabled: true, fetchedAt: Date.now() });
    const repeat = pullRequestWatchOf(await watchHandler({
      backend: "codex", threadId: "thread-1", notifyOn: ["success", "failure"], waitForNextResult: true,
    }));
    expect(repeat).toMatchObject({
      armed: true,
      coveredByAutoFix: [],
      watch: { failureHandledByAutoFix: false, baseline: { outcome: "failure" } },
    });
  });

  it("reads pending wakes from initialized stores without starting the scheduler or listing unrelated PRs", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { ScheduledThreadActionStore } = await import("../storage/scheduled-thread-action-store");
    const scheduler = await import("../scheduled-actions/scheduled-thread-action-service");
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const scheduled = new ScheduledThreadActionStore(db);
    scheduled.create({ id: "wake-1", backend: "codex", threadId: "selected", kind: "turn",
      origin: "desktop", displayText: "Follow up", scheduledFor: 100, now: 1 });
    const service = appServerService as unknown as { getOverlayStore: () => typeof store;
      backgroundPrPollingEnabled: boolean; prAutoDispatchAllowed: boolean };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const state = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
    const scheduledStore = vi.spyOn(appState, "getAppScheduledThreadActionStore").mockReturnValue(scheduled);
    const startScheduler = vi.spyOn(scheduler, "getScheduledThreadActionService");
    const candidates = vi.spyOn(store, "listPrAutoDispatchCandidates");
    service.backgroundPrPollingEnabled = true;
    service.prAutoDispatchAllowed = true;
    const summaries = vi.spyOn(scheduled, "listPendingWakes");
    vi.useFakeTimers();
    try {
      const list = await appServerService.listThreadPendingWakes({ backend: "codex", threadId: "selected" }, 0);
      expect(list.wakes).toContainEqual(expect.objectContaining({ kind: "scheduled_action", actionId: "wake-1", displayText: "Follow up" }));
      expect(candidates).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "selected" });
      expect(startScheduler).not.toHaveBeenCalled();
      for (let requestIndex = 0; requestIndex < 96; requestIndex += 1) {
        expect(await appServerService.manageThreadPendingWakes({ action: "list", backend: "codex", threadId: "selected", endedLimit: 0 }))
          .toMatchObject({ ok: true, wakes: list.wakes });
      }
      expectPendingWakeReadBudget("ipc-active-burst", { requests: 97, elections: candidates.mock.calls.length,
        scheduledSummaries: summaries.mock.calls.length });
      scheduled.cancel("wake-1", 2);
      appServerService.invalidateThreadPendingWakes({ backend: "codex", notification: {
        method: "thread/scheduledAction/updated", params: { action: { threadId: "selected" } },
      } } as unknown as AgentEvent);
      const refresh = appServerService.listThreadPendingWakes({ backend: "codex", threadId: "selected" }, 0);
      await vi.advanceTimersByTimeAsync(199);
      expect(candidates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await refresh).wakes).toEqual([]);
      expect(candidates).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      summaries.mockRestore();
      candidates.mockRestore(); startScheduler.mockRestore(); scheduledStore.mockRestore();
      state.mockRestore(); mode.mockRestore(); overlay.mockRestore(); db.close();
    }
  });

  it("releases only the threads still filed away when Settle's release runs", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const root = { backend: "codex" as const, threadId: "settled-root" };
    const child = { backend: "codex" as const, threadId: "settled-child" };
    store.setThreadsSettled({ threads: [root, child], settled: true, at: 1 });
    await store.setThreadParent({ ...child, parentThreadId: root.threadId, parentThreadBackend: "codex" });
    const empty = async () => [];
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      pendingWakeReaders: () => unknown;
      pendingWakeStoppers: () => unknown;
      threadDependencyCoordinator?: unknown;
    };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const readers = vi.spyOn(service, "pendingWakeReaders").mockReturnValue({
      prWatches: empty, prWatchHistory: empty, autoFix: empty, dependencies: empty,
      scheduledActions: () => ({ actions: [] }), monitors: () => [], monitorWakesTripped: () => false,
      recentSubAgents: empty, backendTasks: empty, backendWakes: () => [], hold: async () => undefined, heldEntries: () => [],
    });
    const stoppers = vi.spyOn(service, "pendingWakeStoppers").mockReturnValue({});
    const previous = service.threadDependencyCoordinator;
    const markSettledPrerequisitesDone = vi.fn(async () => undefined);
    service.threadDependencyCoordinator = { markSettledPrerequisitesDone };
    try {
      // A sub-thread is filed away with its settled parent; an unsettled thread is not.
      await appServerService.releaseSettledThreads([root, child, { backend: "codex", threadId: "never-settled" }]);
      expect(markSettledPrerequisitesDone).toHaveBeenCalledExactlyOnceWith([root, child]);
      // An Undo or turn start before the release ran un-settled the tray: it keeps everything.
      store.setThreadsSettled({ threads: [root, child], settled: false, at: 2 });
      markSettledPrerequisitesDone.mockClear();
      readers.mockClear();
      await appServerService.releaseSettledThreads([root, child]);
      expect(markSettledPrerequisitesDone).not.toHaveBeenCalled();
      expect(readers).not.toHaveBeenCalled();
    } finally {
      service.threadDependencyCoordinator = previous;
      stoppers.mockRestore(); readers.mockRestore(); mode.mockRestore(); overlay.mockRestore(); db.close();
    }
  });

  it("catches up a reconnecting peer's waits on threads filed away or archived here, asking that peer alone", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    store.setThreadsSettled({
      threads: [
        { backend: "codex", threadId: "settled-root" },
        { backend: "codex", threadId: "settled-child" },
      ],
      settled: true,
      at: 1,
    });
    await store.setThreadParent({ backend: "codex", threadId: "settled-child", parentThreadId: "settled-root", parentThreadBackend: "codex" });
    store.observeArchivedThreads([{ backend: "codex", threadId: "archived-worker" }], 2);
    const { THREAD_DEPENDENCY_ARCHIVED_REASON, THREAD_DEPENDENCY_SETTLED_REASON } = await import("../app-server/thread-dependency-coordinator");
    const service = appServerService as unknown as { getOverlayStore: () => typeof store };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const peerWait = (id: string, threadId: string) => ({
      id, backend: "codex" as const, threadId: "waiting", status: "waiting" as const, mode: "all" as const, onFailure: "notify" as const,
      createdAt: 1, updatedAt: 1, evidence: [],
      conditions: [{ backend: "codex" as const, threadId, when: "marked_done" as const, target: { scope: "remote" as const, instanceId: "pwr_local" } }],
    });
    const listed: string[] = [];
    const marked: string[] = [];
    const notes: Record<string, string | undefined> = {};
    const backend = federationMock.remoteBackend as unknown as { manageThreadDependencies?: unknown };
    const previousManage = backend.manageThreadDependencies;
    backend.manageThreadDependencies = vi.fn(async (request: { action: string; dependencyId?: string; note?: string }) => {
      if (request.action === "active") {
        listed.push("active");
        return { dependencies: [peerWait("on-child", "settled-child"), peerWait("on-unsettled", "never-settled"),
          peerWait("on-archived", "archived-worker")] };
      }
      marked.push(request.dependencyId!);
      notes[request.dependencyId!] = request.note;
      return { dependencies: [] };
    });
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: { scope: "remote", instanceId: "pwr_peer" }, label: "Peer", capabilities: [] },
      { target: { scope: "remote", instanceId: "pwr_other" }, label: "Other", capabilities: [] },
    ]);
    try {
      await appServerService.catchUpPeerWaitsOnSettledThreads("pwr_peer");
      // Filed away with its settled parent, or archived; the other thread was never either.
      expect(marked).toEqual(["on-child", "on-archived"]);
      expect(notes).toEqual({ "on-child": THREAD_DEPENDENCY_SETTLED_REASON, "on-archived": THREAD_DEPENDENCY_ARCHIVED_REASON });
      expect(listed).toEqual(["active"]);
    } finally {
      federationMock.runtime.connectedPeerTargets.mockReturnValue([]);
      backend.manageThreadDependencies = previousManage;
      mode.mockRestore(); overlay.mockRestore(); db.close();
    }
  });

  it("lists, explains, and stops PR watches over thread:prWatches, and sends a peer's to its owner", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as { getOverlayStore: () => typeof store };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    registerAppServerIpcHandlers();
    const handler = handlers.get("thread:prWatches")!;
    const base = {
      backend: "codex" as const, threadId: "thread-1", prKey: "github.com/pwrdrvr/pwragent#3179",
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/3179", prNumber: 3179, headSha: "d".repeat(40),
      createdAt: 1, failureHandledByAutoFix: false,
    };
    try {
      await store.registerThreadPrStatusWatch({
        watch: { ...base, watchId: "ci", notifyOn: ["success", "failure"], kind: "checks" }, now: 1,
      });
      await store.registerThreadPrStatusWatch({
        watch: { ...base, watchId: "merge", headSha: "", notifyOn: ["merged", "closed"], kind: "terminal" }, now: 1,
      });
      const local = { sender: { id: 1 } };
      await expect(handler(local, { action: "active" })).resolves.toMatchObject({
        ok: true, active: [expect.objectContaining({ watchId: "ci" }), expect.objectContaining({ watchId: "merge" })],
      });
      publishLocalEvent.mockClear();
      await expect(handler(local, { action: "cancel", backend: "codex", threadId: "thread-1", watchId: "ci" }))
        .resolves.toEqual({ ok: true, cancelled: true });
      expect(publishLocalEvent).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "thread/prWatches/updated",
          params: { backend: "codex", threadId: "thread-1", prKey: base.prKey },
        },
      });
      await expect(handler(local, { action: "cancel", backend: "codex", threadId: "thread-1", watchId: "ci" }))
        .resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      await expect(handler(local, { action: "active" })).resolves.toMatchObject({
        ok: true, active: [expect.objectContaining({ watchId: "merge" })],
      });
      await expect(handler(local, { action: "history", backend: "codex", threadId: "thread-1" })).resolves.toEqual({
        ok: true,
        history: [expect.objectContaining({
          watchId: "ci", status: "cancelled", endedReason: "cancelled_by_operator",
        })],
      });

      // A peer's thread is stopped on its owner, never in this store.
      const remote = { scope: "remote" as const, instanceId: "peer_watch_owner" };
      const manageRemote = federationMock.remoteBackend.manageThreadPrWatchesV1;
      manageRemote.mockClear();
      await expect(handler(local, {
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "merge", federationTarget: remote,
      })).resolves.toEqual({ ok: true, cancelled: true });
      expect(federationMock.runtime.remoteBackend).toHaveBeenLastCalledWith(remote);
      expect(manageRemote).toHaveBeenCalledExactlyOnceWith({
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "merge",
      });
      // A federation window stops a peer's watch the same way.
      await expect(handler({ sender: { id: 999 } }, {
        action: "watch", backend: "codex", threadId: "thread-1", prUrl: base.prUrl, federationTarget: remote,
      })).resolves.toEqual({ ok: true, cancelled: true });
      expect(manageRemote).toHaveBeenLastCalledWith({
        action: "watch", backend: "codex", threadId: "thread-1", prUrl: base.prUrl,
      });
      // An owner without the capability keeps its watches read-only.
      const supports = federationMock.runtime.remoteTargetSupportsCapability;
      supports.mockClear();
      supports.mockReturnValueOnce(false);
      await expect(handler(local, {
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "merge", federationTarget: remote,
      })).resolves.toMatchObject({ ok: false, error: { code: "federation_unsupported" } });
      expect(supports).toHaveBeenLastCalledWith(remote, "thread_pr_watch_control_v1");
      // So does one that grants this instance no turn control.
      supports.mockReturnValueOnce(true).mockReturnValueOnce(false);
      await expect(handler(local, {
        action: "history", backend: "codex", threadId: "thread-1", federationTarget: remote,
      })).resolves.toMatchObject({ ok: false, error: { code: "federation_unsupported" } });
      expect(supports).toHaveBeenLastCalledWith(remote, "turn_control");
      expect(manageRemote).toHaveBeenCalledTimes(2);

      // The owner's side: a viewer's request reaches only the named thread,
      // with no target and no list of every watch.
      const peerHandler = setThreadPrWatchesPeerHandler.mock.calls.at(-1)![0] as (
        request: unknown,
      ) => Promise<ThreadPrWatchesResponse>;
      await expect(peerHandler({ action: "active" }))
        .resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      await expect(peerHandler({
        action: "history", backend: "codex", threadId: "thread-1", federationTarget: remote,
      })).resolves.toEqual({
        ok: true,
        history: [expect.objectContaining({ watchId: "ci", endedReason: "cancelled_by_operator" })],
      });
      await store.registerThreadPrStatusWatch({
        watch: { ...base, watchId: "peer-ci", notifyOn: ["success", "failure"], kind: "checks" }, now: 2,
      });
      await expect(peerHandler({ action: "cancel", backend: "codex", threadId: "thread-1", watchId: "peer-ci" }))
        .resolves.toEqual({ ok: true, cancelled: true });
      await expect(peerHandler({ action: "cancel", backend: "codex", threadId: "other-thread", watchId: "merge" }))
        .resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      await expect(handler({ sender: { id: 999 } }, { action: "active" }))
        .resolves.toMatchObject({ ok: false, error: { code: "federation_unsupported" } });
      await expect(handler({ sender: { id: 999 } }, {
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "merge",
      })).resolves.toMatchObject({ ok: false, error: { code: "federation_unsupported" } });
      await expect(handler(local, { action: "cancel", backend: "codex", threadId: "thread-1", watchId: "" }))
        .resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId: "thread-1" }))
        .toEqual([expect.objectContaining({ watchId: "merge" })]);
    } finally {
      mode.mockRestore();
      overlay.mockRestore();
      db.close();
    }
  });

  it("lets an agent list and cancel its own thread's PR watches, ending one as stopped by the agent", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { appServerService } = await import("../shell/ipc/app-server");
    const { openInMemoryStateDb } = await import("./sqlite-test-utils");
    const db = openInMemoryStateDb();
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      backgroundPrPollingEnabled: boolean;
    };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const polling = service.backgroundPrPollingEnabled;
    const base = {
      backend: "codex" as const, threadId: "thread-1", prKey: "github.com/pwrdrvr/pwragent#3191",
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/3191", prNumber: 3191, headSha: "e".repeat(40),
      createdAt: 1, failureHandledByAutoFix: false,
    };
    try {
      await store.registerThreadPrStatusWatch({
        watch: { ...base, watchId: "ci", notifyOn: ["success", "failure"], kind: "checks" }, now: 1,
      });
      // Listed oldest first: the CI watch, then the merge/close watch.
      await store.registerThreadPrStatusWatch({
        watch: {
          ...base, watchId: "merge", headSha: "", notifyOn: ["merged", "closed"], kind: "terminal", createdAt: 2,
        },
        now: 2,
      });
      await store.registerThreadPrStatusWatch({
        watch: { ...base, threadId: "thread-2", watchId: "other", notifyOn: ["success", "failure"], kind: "checks" },
        now: 1,
      });
      // Listing and stopping need no polling: they only read and end rows.
      service.backgroundPrPollingEnabled = false;
      const listed = await appServerService.watchThreadPullRequestForTool({
        action: "list", backend: "codex", threadId: "thread-1",
      });
      expect(listed).toMatchObject({
        ok: true,
        data: {
          pullRequestWatches: {
            action: "list",
            watches: [expect.objectContaining({ watchId: "ci" }), expect.objectContaining({ watchId: "merge" })],
            message: expect.stringContaining("CI on PR #3191 (watchId ci)"),
          },
        },
      });

      publishLocalEvent.mockClear();
      const cancelled = await appServerService.watchThreadPullRequestForTool({
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "ci",
      });
      expect(cancelled).toEqual({
        ok: true,
        data: {
          pullRequestWatches: {
            action: "cancel",
            cancelled: expect.objectContaining({ watchId: "ci", kind: "checks" }),
            watches: [expect.objectContaining({ watchId: "merge" })],
            message: expect.stringContaining("Stopped waiting for CI on PR #3191."),
          },
        },
      });
      expect(publishLocalEvent).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "thread/prWatches/updated",
          params: { backend: "codex", threadId: "thread-1", prKey: base.prKey },
        },
      });
      expect(await store.listThreadPrStatusWatchHistory({ backend: "codex", threadId: "thread-1", limit: 5 }))
        .toEqual([expect.objectContaining({
          watchId: "ci", status: "cancelled", endedReason: "cancelled_by_agent",
        })]);

      // Another thread's watch is not this thread's to stop.
      await expect(appServerService.watchThreadPullRequestForTool({
        action: "cancel", backend: "codex", threadId: "thread-1", watchId: "other",
      })).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      await expect(appServerService.watchThreadPullRequestForTool({
        action: "cancel", backend: "codex", threadId: "thread-1",
      })).resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId: "thread-2" }))
        .toEqual([expect.objectContaining({ watchId: "other" })]);
    } finally {
      service.backgroundPrPollingEnabled = polling;
      overlay.mockRestore();
      db.close();
    }
  });

  it("arms the operator's Watch CI with the agent tool's own logic over thread:prWatches", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const headSha = "8".repeat(40);
    const running = githubPr({
      number: 3196, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headSha,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3196",
    });
    registerThreadPrStatusWatch.mockClear();
    await prepareWatchForAttachedPr(running, { fetchedAt: Date.now() - 1_000 });
    const handler = handlers.get("thread:prWatches")!;
    const local = { sender: { id: 1 } };
    const service = appServerService as unknown as {
      ciRerunsByPrKey: Map<string, { headSha?: string; runId: number; runAttempt?: number; requestedAt: number }>;
    };
    // A re-run PwrAgent requested binds the operator's watch as it binds an agent's.
    service.ciRerunsByPrKey.set(buildPullRequestStatusKey(running), {
      headSha, runId: 45, runAttempt: 2, requestedAt: Date.now() - 60_000,
    });
    try {
      const response = await handler(local, {
        action: "watch", backend: "codex", threadId: "thread-1", prUrl: running.url,
      });
      expect(response).toMatchObject({
        ok: true,
        watch: {
          armed: true,
          reason: "armed",
          watch: {
            kind: "checks", createdBy: "operator", notifyOn: ["success", "failure"], runAttempt: 2, runId: 45,
          },
        },
      });
      expect(registerThreadPrStatusWatch).toHaveBeenCalledWith(expect.objectContaining({
        watch: expect.objectContaining({ createdBy: "operator", headSha }),
      }));
      expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
        notification: {
          method: "thread/prWatches/updated",
          params: { backend: "codex", threadId: "thread-1", prKey: buildPullRequestStatusKey(running) },
        },
      }));
      await expect(handler(local, {
        action: "watch", backend: "codex", threadId: "thread-1", prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/1",
      })).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      await expect(handler(local, { action: "watch", backend: "codex", threadId: "thread-1", prUrl: " " }))
        .resolves.toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
      await expect(handler({ sender: { id: 999 } }, {
        action: "watch", backend: "codex", threadId: "thread-1", prUrl: running.url,
      })).resolves.toMatchObject({ ok: false, error: { code: "federation_unsupported" } });
    } finally {
      service.ciRerunsByPrKey.clear();
    }
  });

  it("tells the operator a finished CI result arms no watch, without the agent's tool argument", async () => {
    const failing = githubPr({
      number: 3197, org: "pwrdrvr", repo: "PwrAgent", state: "failing",
      headSha: "9".repeat(40), url: "https://github.com/pwrdrvr/PwrAgent/pull/3197",
    });
    registerThreadPrStatusWatch.mockClear();
    await prepareWatchForAttachedPr(failing, { fetchedAt: Date.now() - 1_000 });
    const response = await handlers.get("thread:prWatches")!({ sender: { id: 1 } }, {
      action: "watch", backend: "codex", threadId: "thread-1", prUrl: failing.url,
    }) as ThreadPrWatchesResponse;
    expect(response).toMatchObject({
      ok: true,
      watch: {
        armed: false,
        reason: "outcome_already_final",
        currentOutcome: "failure",
        message: expect.stringContaining("already finished with failure"),
      },
    });
    expect(response.ok && response.watch?.message).not.toContain("waitForNextResult");
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
  });

  it("projects each opted-in thread's Auto-fix state onto the active PR watch list without writing", async () => {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb("pr-watch-auto-fix-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
      backgroundPrPollingEnabled: boolean;
      prAutoDispatchAllowed: boolean;
      prAutoDispatchBudgetPaused: boolean;
      prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
    };
    const registry = service.prStatusRegistry;
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const previous = {
      polling: service.backgroundPrPollingEnabled,
      allowed: service.prAutoDispatchAllowed,
      paused: service.prAutoDispatchBudgetPaused,
    };
    registerAppServerIpcHandlers();
    const handler = handlers.get("thread:prWatches")!;
    const local = { sender: { id: 1 } };
    const prKey = "github.com/pwrdrvr/pwragent#3193";
    try {
      for (const [threadId, eligibleSince] of [["thread-owner", 1], ["thread-late", 2]] as const) {
        await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId, enabled: true });
        await store.syncThreadPrAutoDispatchCandidates({
          backend: "codex", threadId, prKeys: [prKey], now: eligibleSince,
        });
      }
      getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-owner"
        ? { id: "thread-owner", title: "Owns the repairs", source: "codex", linkedDirectories: [], updatedAt: 1 } as never
        : undefined);
      service.backgroundPrPollingEnabled = true;
      service.prAutoDispatchAllowed = true;
      service.prAutoDispatchBudgetPaused = false;
      const { result, writes } = await measureSqliteWrites(async () =>
        await handler(local, { action: "active" }));
      expect(writes.commits).toBe(0);
      expect(writes.statements).toBe(0);
      expect(result).toEqual({
        ok: true,
        active: [],
        autoFix: [
          { backend: "codex", threadId: "thread-owner", prKey, state: "active" },
          {
            backend: "codex", threadId: "thread-late", prKey, state: "handled_by_other_thread",
            handledBy: { backend: "codex", threadId: "thread-owner", title: "Owns the repairs" },
          },
        ],
      });

      service.prAutoDispatchBudgetPaused = true;
      await expect(handler(local, { action: "active" })).resolves.toMatchObject({
        autoFix: [
          { threadId: "thread-owner", state: "paused" },
          { threadId: "thread-late", state: "paused" },
        ],
      });

      // A merged PR leaves Auto-fix on with nothing to repair.
      service.prAutoDispatchBudgetPaused = false;
      registry.set(prKey, {
        pr: githubPr({
          number: 3193, org: "pwrdrvr", repo: "pwragent", state: "passing", title: "Merged PR",
          url: "https://github.com/pwrdrvr/pwragent/pull/3193", lifecycleState: "merged",
        }),
        fetchedAt: 1,
      });
      await expect(handler(local, { action: "active" })).resolves.toMatchObject({
        autoFix: [
          { threadId: "thread-owner", state: "active", prEnded: "merged" },
          { threadId: "thread-late", state: "handled_by_other_thread", prEnded: "merged" },
        ],
      });

      // Git settings stop Auto-fix: windows already hide its rows.
      service.backgroundPrPollingEnabled = false;
      await expect(handler(local, { action: "active" })).resolves.toMatchObject({ autoFix: [] });
    } finally {
      registry.delete(prKey);
      service.backgroundPrPollingEnabled = previous.polling;
      service.prAutoDispatchAllowed = previous.allowed;
      service.prAutoDispatchBudgetPaused = previous.paused;
      mode.mockRestore();
      overlay.mockRestore();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("refuses a watch, defers a PR prerequisite and stops background polling in a paused project", async () => {
    const attached = githubPr({
      number: 3180, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headRefName: "feat/paused-project", headSha: "9".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3180",
    });
    onTestFinished(() => resetProjectForgeAutomationIndexForTests());
    const index = getProjectForgeAutomationIndex();
    const project = "directory:/repo/PwrAgent";
    index.set(project, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000 });
    index.rememberDirectories([{
      key: project, kind: "directory", label: "PwrAgent", path: "/repo/PwrAgent",
      threadKeys: ["codex:thread-1"], needsAttentionCount: 0,
    }]);
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(attached, ["success", "failure"], { url: attached.url });

    expect(response).toMatchObject({
      ok: false,
      error: { code: "project_paused", message: expect.stringContaining("PR #3180 is in PwrAgent, where forge activity is paused") },
    });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();

    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      collectPrPollTargets: () => { prKey: string; threadKeys: string[] }[];
    };
    expect(service.collectPrPollTargets().filter((target) => target.threadKeys.includes("codex:thread-1")))
      .toEqual([]);
    // A PR prerequisite is stored and waits; the agent is told why.
    expect(appServerService.dependencyProjectNotice({
      action: "create",
      backend: "codex",
      threadId: "thread-1",
      conditions: [{ backend: "codex", threadId: "prerequisite", when: "pr_merged" }],
      continuation: "Deploy it",
    })).toContain("PwrAgent, where forge activity is paused");
    // A turn prerequisite is held or discarded at wake time instead.
    expect(appServerService.dependencyProjectNotice({
      action: "create",
      backend: "codex",
      threadId: "thread-1",
      conditions: [{ backend: "codex", threadId: "prerequisite", when: "turn_completed", turnId: "turn-1" }],
      continuation: "Deploy it",
    })).toBeUndefined();

    // Active again, with only PR watches off: polling resumes, watches stay refused.
    index.set(project, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, prWatches: false });
    expect(service.collectPrPollTargets().some((target) => target.threadKeys.includes("codex:thread-1")))
      .toBe(true);
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    await expect(watchHandler?.({ backend: "codex", threadId: "thread-1", url: attached.url }))
      .resolves.toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringContaining("PR watches are turned off") } });
  });

  it("changes Forge Automation only for a Directories project", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const automation = { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true };
    await expect(appServerService.setProjectForgeAutomation({ directoryKey: "workspace:/Users/fixture/.pwragent/projects", automation }))
      .rejects.toThrow("Directories project");
    await expect(appServerService.setProjectForgeAutomation({ directoryKey: "unlinked", automation }))
      .rejects.toThrow("Directories project");
    await expect(appServerService.setProjectForgeAutomation({
      directoryKey: "workspace:/x",
      automation,
      federationTarget: { scope: "remote", instanceId: "peer-1" },
    })).rejects.toThrow("Directories project");
    await expect(appServerService.listProjectHeldWakeups({ directoryKey: "workspace:/x" }))
      .rejects.toThrow("Directories project");
    expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
  });

  describe("a peer project's Forge Automation", () => {
    const federationTarget = { scope: "remote" as const, instanceId: "peer-forge" };
    const directoryKey = "directory:/Users/remote/repos/PwrAgent";
    const owner = federationMock.remoteBackend as unknown as {
      setProjectForgeAutomation?: ReturnType<typeof vi.fn>;
      listProjectHeldWakeups?: ReturnType<typeof vi.fn>;
      resolveProjectHeldWakeups?: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      owner.setProjectForgeAutomation = vi.fn(async (request: { directoryKey: string; automation: unknown }) => request);
      owner.listProjectHeldWakeups = vi.fn(async (request: { directoryKey: string }) => ({ ...request, wakeups: [] }));
      owner.resolveProjectHeldWakeups = vi.fn(async () => ({ results: [{ entryId: "held-1", status: "sent" }] }));
      federationMock.runtime.remoteBackend.mockClear();
      publishLocalEvent.mockClear();
      listProjectHeldWakeupsRegistry.mockClear();
      resolveProjectHeldWakeupsRegistry.mockClear();
    });

    it("saves it on the owner, sending no target, and keeps nothing here", async () => {
      const { appServerService } = await import("../shell/ipc/app-server");
      const automation = { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 5 };

      const response = await appServerService.setProjectForgeAutomation({ directoryKey, automation, federationTarget });

      expect(federationMock.runtime.remoteTargetSupportsCapability)
        .toHaveBeenCalledWith(federationTarget, "project_forge_automation");
      expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(federationTarget);
      expect(owner.setProjectForgeAutomation).toHaveBeenCalledWith({ directoryKey, automation });
      expect(response).toEqual({ directoryKey, automation });
      // The owner publishes the change; the viewer stores and announces nothing.
      expect(publishLocalEvent).not.toHaveBeenCalled();
    });

    it("lists and resolves held wake-ups on the owner", async () => {
      const { appServerService } = await import("../shell/ipc/app-server");
      const resolutions = [{ entryId: "held-1", backend: "codex" as const, threadId: "thread-1", action: "send" as const }];

      await expect(appServerService.listProjectHeldWakeups({ directoryKey, federationTarget }))
        .resolves.toEqual({ directoryKey, wakeups: [] });
      await expect(appServerService.resolveProjectHeldWakeups({ directoryKey, resolutions, federationTarget }))
        .resolves.toEqual({ results: [{ entryId: "held-1", status: "sent" }] });

      expect(owner.listProjectHeldWakeups).toHaveBeenCalledWith({ directoryKey });
      expect(owner.resolveProjectHeldWakeups).toHaveBeenCalledWith({ directoryKey, resolutions });
      await expect(appServerService.resolveProjectHeldWakeups({
        directoryKey, resolutions: [{ entryId: "held-1", action: "later" }] as never, federationTarget,
      })).rejects.toThrow("send or discard");
      expect(owner.resolveProjectHeldWakeups).toHaveBeenCalledTimes(1);
    });

    it("refuses an owner that does not advertise project_forge_automation without asking it", async () => {
      const { appServerService } = await import("../shell/ipc/app-server");
      federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(false);

      await expect(appServerService.setProjectForgeAutomation({
        directoryKey, automation: DEFAULT_PROJECT_FORGE_AUTOMATION, federationTarget,
      })).rejects.toThrow("Update PwrAgent on the owning instance");
      await expect(appServerService.listProjectHeldWakeups({ directoryKey, federationTarget }))
        .rejects.toThrow("Update PwrAgent on the owning instance");

      expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
      expect(owner.setProjectForgeAutomation).not.toHaveBeenCalled();
    });

    it("refuses an owner that grants this machine no turn control without asking it", async () => {
      const { appServerService } = await import("../shell/ipc/app-server");
      federationMock.runtime.remoteTargetSupportsCapability.mockImplementation(
        (...args: unknown[]) => args[1] !== "turn_control",
      );

      await expect(appServerService.setProjectForgeAutomation({
        directoryKey, automation: DEFAULT_PROJECT_FORGE_AUTOMATION, federationTarget,
      })).rejects.toThrow("does not allow this machine to control its turns");

      expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
      expect(owner.setProjectForgeAutomation).not.toHaveBeenCalled();
    });

    it("answers a peer's requests for this instance's project here, where polling and dispatch read it", async () => {
      onTestFinished(() => resetProjectForgeAutomationIndexForTests());
      registerAppServerIpcHandlers();
      const handler = setProjectForgeAutomationHandler.mock.calls.at(-1)?.[0] as {
        set: (request: { directoryKey: string; automation: typeof DEFAULT_PROJECT_FORGE_AUTOMATION }) => Promise<unknown>;
        listHeldWakeups: (request: { directoryKey: string }) => Promise<unknown>;
        resolveHeldWakeups: (request: { directoryKey: string; resolutions: unknown[] }) => Promise<unknown>;
      };
      const automation = { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 9 };
      const ownKey = "directory:/repo/PwrAgent";
      const resolutions = [{ entryId: "held-1", backend: "codex", threadId: "thread-1", action: "discard" }];

      await expect(handler.set({ directoryKey: ownKey, automation }))
        .resolves.toEqual({ directoryKey: ownKey, automation });
      await expect(handler.listHeldWakeups({ directoryKey: ownKey }))
        .resolves.toEqual({ directoryKey: ownKey, wakeups: [] });
      await handler.resolveHeldWakeups({ directoryKey: ownKey, resolutions });
      expect(listProjectHeldWakeupsRegistry).toHaveBeenCalledWith(ownKey);
      expect(resolveProjectHeldWakeupsRegistry).toHaveBeenCalledWith({ directoryKey: ownKey, resolutions });
      // The peer's request is validated as this instance's own window's is.
      await expect(handler.listHeldWakeups({ directoryKey: "workspace:/x" })).rejects.toThrow("Directories project");
      await expect(handler.resolveHeldWakeups({ directoryKey: ownKey, resolutions: [{ entryId: "held-1" }] }))
        .rejects.toThrow("send or discard");
      expect(resolveProjectHeldWakeupsRegistry).toHaveBeenCalledTimes(1);

      expect(setDirectoryForgeAutomationOverlay)
        .toHaveBeenCalledWith(expect.objectContaining({ directoryKey: ownKey, automation }));
      expect(getProjectForgeAutomationIndex().get(ownKey)).toEqual(automation);
      expect(publishLocalEvent).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "directory/forgeAutomation/updated",
          params: { directoryKey: ownKey, automation },
        },
      });
      expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
    });

    it("sends a remote window's requests to the peer it fronts, whatever target the renderer stamped", async () => {
      const {
        NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL,
        NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL,
      } = await import("../../shared/ipc");
      registerAppServerIpcHandlers();
      const windowOwner = { scope: "remote", instanceId: "window_owner" };

      await handlers.get(NAVIGATION_SET_PROJECT_FORGE_AUTOMATION_CHANNEL)?.({ sender: { id: 999 } }, {
        directoryKey, automation: DEFAULT_PROJECT_FORGE_AUTOMATION,
      });
      await handlers.get(NAVIGATION_LIST_PROJECT_HELD_WAKEUPS_CHANNEL)?.({ sender: { id: 999 } }, {
        directoryKey, federationTarget,
      });

      expect(federationMock.runtime.remoteBackend.mock.calls).toEqual([[windowOwner], [windowOwner]]);
      expect(owner.setProjectForgeAutomation).toHaveBeenCalledWith({
        directoryKey, automation: DEFAULT_PROJECT_FORGE_AUTOMATION,
      });
    });
  });

  it("cancels the project's pending repairs and re-evaluates waits on pause, and polls and re-offers its PR watches on resume", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    onTestFinished(() => resetProjectForgeAutomationIndexForTests());
    const project = "directory:/repo/PwrAgent";
    getProjectForgeAutomationIndex().rememberDirectories([{
      key: project, kind: "directory", label: "PwrAgent", path: "/repo/PwrAgent",
      threadKeys: ["codex:thread-1"], needsAttentionCount: 0,
    }]);
    const listPendingTerminalWatches = vi.fn(async (_thread: unknown) => [] as string[]);
    overlayStoreFixture.stable = {
      setDirectoryForgeAutomation: vi.fn(async (params: { automation: unknown }) => ({ forgeAutomation: params.automation })),
      listPendingPrTerminalWatchPrKeys: listPendingTerminalWatches,
      listPendingPrTerminalWatchObservations: vi.fn(async () => []),
    };
    const cancelPendingDisallowedByProject = vi.fn(async (_thread: unknown) => true);
    const handlePrEvent = vi.fn(async () => undefined);
    const scheduler = { noteThreadInteraction: vi.fn(), tick: vi.fn(async () => undefined) };
    const service = appServerService as unknown as {
      getPrAutoDispatchCoordinator: () => unknown;
      getThreadDependencyCoordinator: () => unknown;
      prPollingScheduler: unknown;
      backgroundPrPollingEnabled: boolean;
      dependencyPollSnapshot?: unknown;
    };
    const previous = { scheduler: service.prPollingScheduler, polling: service.backgroundPrPollingEnabled };
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const autoDispatch = vi.spyOn(service, "getPrAutoDispatchCoordinator")
      .mockReturnValue({ cancelPendingDisallowedByProject });
    const dependencies = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue({ handlePrEvent });
    try {
      service.prPollingScheduler = scheduler;
      service.backgroundPrPollingEnabled = true;
      // A target list taken before the pause must not answer the waits' re-evaluation.
      service.dependencyPollSnapshot = { takenAt: Date.now(), listed: Promise.resolve(new Map()) };
      await appServerService.setProjectForgeAutomation({
        directoryKey: project,
        automation: { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true },
      });
      expect(service.dependencyPollSnapshot).toBeUndefined();
      expect(cancelPendingDisallowedByProject).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "thread-1" });
      expect(scheduler.tick).not.toHaveBeenCalled();
      expect(listPendingTerminalWatches).not.toHaveBeenCalled();
      // Pausing sends no PR event: a Continue After wait whose read was just
      // dropped must be re-evaluated to stop claiming a recheck.
      expect(handlePrEvent).toHaveBeenCalledExactlyOnceWith();

      await appServerService.setProjectForgeAutomation({
        directoryKey: project,
        automation: { ...DEFAULT_PROJECT_FORGE_AUTOMATION },
      });
      expect(scheduler.noteThreadInteraction).toHaveBeenCalledExactlyOnceWith(["codex:thread-1"]);
      expect(scheduler.tick).toHaveBeenCalledTimes(1);
      expect(handlePrEvent).toHaveBeenCalledTimes(2);
      // A merge or close seen while paused left its watch pending; resume re-offers it.
      expect(listPendingTerminalWatches).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "thread-1", unobservedOnly: true });
      expect(cancelPendingDisallowedByProject).toHaveBeenCalledTimes(1);
    } finally {
      dependencies.mockRestore(); autoDispatch.mockRestore(); mode.mockRestore();
      service.prPollingScheduler = previous.scheduler;
      service.backgroundPrPollingEnabled = previous.polling;
    }
  });

  it.each([
    { name: "holds", wakeupPolicy: "hold", locked: false },
    { name: "discards", wakeupPolicy: "discard", locked: false },
    { name: "leaves Lock to hold", wakeupPolicy: "discard", locked: true },
  ] as const)("$name a turn_completed dependency into a paused project", async ({ wakeupPolicy, locked }) => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const appState = await import("../state/app-state");
    const { StateDb } = await import("../state/state-db");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { ThreadDependencyCoordinator } = await import("../app-server/thread-dependency-coordinator");
    onTestFinished(() => resetProjectForgeAutomationIndexForTests());
    const index = getProjectForgeAutomationIndex();
    const project = "directory:/repo/PwrAgent";
    index.set(project, { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 1_000, wakeupPolicy });
    index.rememberDirectories([{
      key: project, kind: "directory", label: "PwrAgent", path: "/repo/PwrAgent",
      threadKeys: ["codex:consumer"], needsAttentionCount: 0,
    }]);
    // The registry's own hold and discard are covered in backend-registry.test.ts.
    const registry = backendRegistryLifecycle.registry as Record<string, unknown>;
    const isThreadLocked = vi.fn(async () => locked);
    // A locked thread reads as busy, as the real registry reports it.
    const submitTurnIfIdle = vi.fn(async () => ({ status: "busy" as const }));
    const deliverProjectPausedWakeup = vi.fn(async (request: { project: { automation: { wakeupPolicy: string } } }) =>
      request.project.automation.wakeupPolicy === "discard"
        ? { status: "discarded" as const }
        : { status: "queued" as const, entry: { id: "held" }, position: 1 });
    const stubs = { isThreadLocked, submitTurnIfIdle, deliverProjectPausedWakeup };
    const replaced = Object.keys(stubs).map((name) => [name, name in registry, registry[name]] as const);
    Object.assign(registry, stubs);
    onTestFinished(() => {
      for (const [name, had, value] of replaced) {
        if (had) registry[name] = value;
        else delete registry[name];
      }
    });
    const db = StateDb.open(":memory:");
    const store = new ThreadDependencyStore(db.raw);
    const service = appServerService as unknown as {
      submitDependencyWakeup: (request: unknown) => Promise<{ status: "started" | "busy" | "held" | "discarded"; turnId?: string }>;
      getThreadDependencyCoordinator: () => unknown;
    };
    const agent = new ThreadDependencyCoordinator({
      store, changed: async () => undefined,
      submit: async (request) => await service.submitDependencyWakeup(request),
      readThread: async (condition) => ({
        turns: condition.threadId === "prerequisite" ? [{ id: "watched", status: "completed" as const }] : [], prs: [],
      }),
    });
    const item = store.register({ id: "paused-wake", backend: "codex", threadId: "consumer",
      conditions: [{ backend: "codex", threadId: "prerequisite", when: "turn_completed", turnId: "watched" }],
      mode: "all", onFailure: "notify", status: "waiting", evidence: [], createdAt: 1, updatedAt: 1,
    });
    const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
    const coordinator = vi.spyOn(service, "getThreadDependencyCoordinator").mockReturnValue(agent);
    try {
      appServerService.handleAgentEventForDependencies({ backend: "codex", notification: {
        method: "turn/completed",
        params: { threadId: "prerequisite", turnId: "watched", turn: { id: "watched", status: "completed", output: [] } },
      } as AppServerNotification });
      await agent.reconcile();

      if (locked) {
        // Lock wins: the wake waits for unlock, as in an active project.
        expect(deliverProjectPausedWakeup).not.toHaveBeenCalled();
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
        expect(store.get("codex", "consumer", item.id)).toMatchObject({ status: "ready" });
        return;
      }
      expect(submitTurnIfIdle).not.toHaveBeenCalled();
      expect(deliverProjectPausedWakeup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        backend: "codex",
        threadId: "consumer",
        project: expect.objectContaining({ directoryKey: project, automation: expect.objectContaining({ wakeupPolicy }) }),
        queueEntryId: `dependency:${item.id}`,
        source: "dependency",
        summary: expect.stringContaining("Continue After:"),
      }));
      // Held or discarded, the dependency is delivered and never retried.
      expect(store.get("codex", "consumer", item.id)).toMatchObject({ status: "delivered" });
    } finally {
      coordinator.mockRestore(); mode.mockRestore(); db.close();
    }
  });

  it("watches an explicitly attached upstream fork PR and reports active primary monitoring", async () => {
    const attached = githubPr({
      number: 3129, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headRefName: "feat/fork-contribution", headSha: "f".repeat(40),
      sourceRepository: { provider: "github.com", org: "contributor", repo: "PwrAgent" },
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3129",
    });
    getPrAutoDispatchCandidateWinner.mockResolvedValue({ backend: "codex", threadId: "thread-1" } as never);
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(attached, ["merged", "closed"], {
      autoFixEnabled: true, url: attached.url,
    });

    expect(response).toMatchObject({
      ok: true,
      data: { pullRequestWatch: {
        terminalWatch: { kind: "terminal", notifyOn: ["merged", "closed"], prUrl: attached.url },
        prAutomation: { autoFixActive: true, guidance: expect.stringContaining("monitoring is active") },
      } },
    });
    expect(getPrAutoDispatchCandidateWinner).toHaveBeenCalledWith({ prKey: buildPullRequestStatusKey(attached) });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
    const owner = setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0];
    expect(owner(buildPullRequestStatusKey(attached))).toBe(true);

    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
      collectPrPollTargets: () => { prKey: string; threadKeys: string[] }[];
    };
    const automatic = { ...attached, explicitlyAttached: undefined };
    service.setThreadPrAttachment("codex:automatic-sibling", {
      backend: "codex", primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [automatic],
    });
    // Forge status is shared, but explicit attachment permission is thread-owned.
    // Refreshing must neither drop it nor give it to an automatic sibling.
    service.rememberPrStatuses([automatic], Date.now(), "test-forge-refresh");
    expect(await appServerService.canonicalizeStoredPullRequests([attached])).toEqual([
      expect.objectContaining({ explicitlyAttached: true }),
    ]);
    expect(await appServerService.canonicalizeStoredPullRequests([automatic])).toEqual([
      expect.not.objectContaining({ explicitlyAttached: true }),
    ]);
    expect(service.collectPrPollTargets()).toEqual([
      expect.objectContaining({ prKey: buildPullRequestStatusKey(attached), threadKeys: ["codex:thread-1"] }),
    ]);
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    await expect(watchHandler?.({ backend: "codex", threadId: "thread-1", url: attached.url, notifyOn: ["merged", "closed"] }))
      .resolves.toMatchObject({ ok: true });
  });

  it("watches a PR requested by its pre-rename URL", async () => {
    const attached = githubPr({
      number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headRefName: "fix/renamed-repo", headSha: "3".repeat(40),
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3179",
    });
    registerThreadPrStatusWatch.mockClear();
    fetchPullRequestByUrl.mockImplementation(async ({ url }) =>
      url === "https://github.com/pwrdrvr/PwrAgnt/pull/3179" ? attached : undefined
    );
    const response = await requestWatchForAttachedPr(attached, ["failure"], {
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/3179",
    });

    expect(response).toMatchObject({
      ok: true,
      data: { pullRequestWatch: { watch: { prKey: "github.com/pwrdrvr/pwragent#3179", notifyOn: ["failure"] } } },
    });
    expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/3179",
    }));
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
  });

  it("watches a renamed repository's PR from a checkout whose remote has the old name", async () => {
    // The attach stored the forge's name, PwrAgent, but `origin` still says
    // PwrAgnt. Once the forge names the repository, the PR is primary.
    const attached = githubPr({
      number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      headRefName: "fix/renamed-repo", headSha: "3".repeat(40),
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3179",
    });
    registerThreadPrStatusWatch.mockClear();
    fetchPullRequestByUrl.mockImplementation(async ({ url }) =>
      url === "https://github.com/pwrdrvr/PwrAgnt/pull/3179" ? attached : undefined
    );
    const response = await requestWatchForAttachedPr(attached, ["failure"], {
      url: "https://github.com/pwrdrvr/PwrAgnt/pull/3179",
      gitOriginUrl: "git@github.com:pwrdrvr/PwrAgnt.git",
    });

    expect(response).toMatchObject({
      ok: true,
      data: { pullRequestWatch: { watch: { prKey: "github.com/pwrdrvr/pwragent#3179", notifyOn: ["failure"] } } },
    });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
    const { appServerService } = await import("../shell/ipc/app-server");
    expect(appServerService.readPrimaryGitRepository("codex", "thread-1")).toBe("github.com/pwrdrvr/pwragent");
  });

  it("watches a PR on a thread the owner navigation refresh has not listed yet", async () => {
    // A thread handed off mid-session attached its PR and asked for a
    // merge/close watch before any navigation refresh listed it. The watch
    // was refused as "not attached to this thread's primary workspace".
    const attached = githubPr({
      number: 3168, org: "pwrdrvr", repo: "PwrAgent", state: "passing",
      headRefName: "fix/messaging-grok-permissions", headSha: "3".repeat(40),
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3168",
    });
    listThreads.mockResolvedValueOnce([] as never);
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-new"
      ? {
          id: "thread-new",
          title: "Handed-off fix",
          source: "claude",
          linkedDirectories: [{
            id: "/repo/PwrAgent",
            kind: "worktree",
            label: "PwrAgent",
            path: "/repo/PwrAgent",
            worktreePath: "/worktrees/abc/PwrAgent",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrAgent",
    } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "claude",
      threadId: "thread-new",
      executionMode: "full-access",
      extraLinkedDirectories: [],
      prs: [attached],
    });
    registerThreadPrStatusWatch.mockClear();

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const { appServerService } = await import("../shell/ipc/app-server");
    expect(appServerService.readPrimaryGitRepository("claude", "thread-new")).toBeUndefined();

    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    const response = await watchHandler?.({
      backend: "claude",
      threadId: "thread-new",
      url: attached.url,
      notifyOn: ["merged", "closed"],
    });

    expect(response).toMatchObject({
      ok: true,
      data: { pullRequestWatch: {
        terminalWatch: { kind: "terminal", notifyOn: ["merged", "closed"], prUrl: attached.url },
      } },
    });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
    expect(appServerService.readPrimaryGitRepository("claude", "thread-new"))
      .toBe("github.com/pwrdrvr/pwragent");
  });

  it.each([
    { explicitlyAttached: undefined, org: "pwrdrvr", repo: "PwrAgent" },
    { explicitlyAttached: true, org: "pwrdrvr", repo: "docs.pwragent.ai" },
    { explicitlyAttached: true, org: "other", repo: "PwrAgent" },
  ] as const)("rejects a non-primary fork PR watch (%j)", async (identity) => {
    const attached = githubPr({
      ...identity, number: 3130, state: "pending", headSha: "e".repeat(40),
      sourceRepository: { provider: "github.com", org: "contributor", repo: identity.repo },
      url: `https://github.com/${identity.org}/${identity.repo}/pull/3130`,
    });
    registerThreadPrStatusWatch.mockClear();
    const response = await requestWatchForAttachedPr(attached, ["merged", "closed"], { url: attached.url });
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
    const owner = setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0];
    expect(owner(buildPullRequestStatusKey(attached))).toBe(false);
  });

  it("auto-attaches and arms an unattached primary-repo PR by url or number, with undo guidance", async () => {
    const pr777 = githubPr({
      number: 777, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headRefName: "dependabot/npm_and_yarn/fontsource/geist-sans-5.3.1",
      headSha: "6".repeat(40),
      url: "https://github.com/pwrdrvr/PwrGit/pull/777",
    });
    const pr779 = githubPr({
      number: 779, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headRefName: "dependabot/npm_and_yarn/fontsource/geist-mono-5.3.1",
      headSha: "7".repeat(40),
      url: "https://github.com/pwrdrvr/PwrGit/pull/779",
    });
    const storedOverlayPrs: PrSummary[] = [];
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-multi-pr"
      ? {
          id: "thread-multi-pr",
          title: "Prepare Dependabot font bumps",
          source: "codex",
          gitOriginUrl: "git@github.com:pwrdrvr/PwrGit.git",
          linkedDirectories: [{
            id: "/repo/PwrGit",
            kind: "worktree",
            label: "PwrGit",
            path: "/repo/PwrGit",
            worktreePath: "/worktrees/mxnvslww/PwrGit",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrGit",
    } as never);
    getThreadOverlayState.mockImplementation(async () => ({
      backend: "codex",
      threadId: "thread-multi-pr",
      executionMode: "full-access",
      extraLinkedDirectories: [],
      prs: [...storedOverlayPrs],
    }));
    addThreadPullRequestReference.mockImplementation(async ({ pr }) => {
      storedOverlayPrs.push(pr);
      return {
        backend: "codex",
        threadId: "thread-multi-pr",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [...storedOverlayPrs],
      };
    });
    fetchPullRequestByUrl.mockImplementation(async ({ url }) => {
      if (url.toLowerCase() === pr777.url.toLowerCase()) return pr777;
      if (url.toLowerCase() === pr779.url.toLowerCase()) return pr779;
      return undefined;
    });
    registerThreadPrStatusWatch.mockClear();
    addThreadPullRequestReference.mockClear();

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];

    const first = await watchHandler?.({
      backend: "codex",
      threadId: "thread-multi-pr",
      url: pr777.url,
    });
    expect(first).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          armed: true,
          autoAttached: {
            prKey: "github.com/pwrdrvr/pwrgit#777",
            prUrl: pr777.url,
            prNumber: 777,
          },
          watch: { prKey: "github.com/pwrdrvr/pwrgit#777", headSha: pr777.headSha },
        },
      },
    });
    if (first?.ok && "pullRequestWatch" in first.data) {
      expect(first.data.pullRequestWatch.message).toContain("github.com/pwrdrvr/PwrGit#777");
      expect(first.data.pullRequestWatch.message).toContain("detach_thread_pull_request");
      expect(first.data.pullRequestWatch.message).toContain("watch_thread_pull_request");
      expect(first.data.pullRequestWatch.message).toContain(first.data.pullRequestWatch.watch?.watchId ?? "");
    }

    // Second PR in the same turn works by bare PR number against the primary repo.
    const second = await watchHandler?.({
      backend: "codex",
      threadId: "thread-multi-pr",
      number: 779,
    });
    expect(second).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          armed: true,
          autoAttached: {
            prKey: "github.com/pwrdrvr/pwrgit#779",
            prUrl: pr779.url,
            prNumber: 779,
          },
          watch: { prKey: "github.com/pwrdrvr/pwrgit#779", headSha: pr779.headSha },
        },
      },
    });
    expect(addThreadPullRequestReference).toHaveBeenCalledTimes(2);
    expect(registerThreadPrStatusWatch).toHaveBeenCalledTimes(2);
  });

  it("property: watch_thread_pull_request auto-attaches iff the PR belongs to the thread's primary repository", async () => {
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 9999 }),
        fc.boolean(),
        fc.boolean(),
        async (prNumber, sameRepo, passNumberOnly) => {
          const repo = sameRepo ? "PwrGit" : "OtherRepo";
          const url = `https://github.com/pwrdrvr/${repo}/pull/${prNumber}`;
          const candidate = githubPr({
            number: prNumber,
            org: "pwrdrvr",
            repo,
            state: "pending",
            headSha: "a".repeat(40),
            url,
          });
          const threadId = `thread-prop-${prNumber}-${sameRepo}-${passNumberOnly}`;
          getCachedThreadSummary.mockImplementation(({ threadId: requestedId }) => requestedId === threadId
            ? {
                id: threadId,
                title: "Property check",
                source: "codex",
                gitOriginUrl: "git@github.com:pwrdrvr/PwrGit.git",
                linkedDirectories: [{
                  id: "/repo/PwrGit",
                  kind: "worktree",
                  label: "PwrGit",
                  path: "/repo/PwrGit",
                  worktreePath: "/worktrees/prop/PwrGit",
                }],
                updatedAt: 2000,
              } as never
            : undefined);
          resolveGitHubRepoForDirectory.mockResolvedValue({
            host: "github.com", owner: "pwrdrvr", repo: "PwrGit",
          } as never);
          getThreadOverlayState.mockResolvedValue({
            backend: "codex",
            threadId,
            executionMode: "full-access",
            extraLinkedDirectories: [],
            prs: [],
          });
          addThreadPullRequestReference.mockClear();
          registerThreadPrStatusWatch.mockClear();
          fetchPullRequestByUrl.mockImplementation(async ({ url: requested }) =>
            requested.toLowerCase() === url.toLowerCase() ? candidate : undefined
          );

          const args = passNumberOnly && sameRepo
            ? { backend: "codex" as const, threadId, number: prNumber }
            : { backend: "codex" as const, threadId, url };
          const response = await watchHandler?.(args);
          if (sameRepo) {
            expect(response).toMatchObject({
              ok: true,
              data: {
                pullRequestWatch: {
                  armed: true,
                  autoAttached: { prNumber, repo: "PwrGit" },
                },
              },
            });
            expect(addThreadPullRequestReference).toHaveBeenCalledOnce();
          } else {
            expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
            expect(addThreadPullRequestReference).not.toHaveBeenCalled();
            expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("hydrates a stub attached PR without headSha before arming a CI watch", async () => {
    const stubPr = githubPr({
      number: 780, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headSha: undefined,
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrGit/pull/780",
    });
    const livePr = githubPr({
      number: 780, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headSha: "8".repeat(40),
      url: "https://github.com/pwrdrvr/PwrGit/pull/780",
    });
    fetchPullRequestByUrl.mockImplementation(async ({ url }) =>
      url === stubPr.url ? livePr : undefined
    );
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(stubPr, ["success", "failure"], {
      url: stubPr.url,
      gitOriginUrl: "git@github.com:pwrdrvr/PwrGit.git",
    });
    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          armed: true,
          watch: { prKey: "github.com/pwrdrvr/pwrgit#780", headSha: livePr.headSha },
        },
      },
    });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
  });

  it("updates prKey on repo rename during stub hydration and passes hydrated headRefName to local head check", async () => {
    const stubPr = githubPr({
      number: 781, org: "legacyorg", repo: "PwrGit", state: "pending",
      headSha: undefined,
      headRefName: undefined,
      explicitlyAttached: true,
      linkedDirectoryPaths: ["/worktrees/hydrate/PwrGit"],
      url: "https://github.com/legacyorg/PwrGit/pull/781",
    });
    const renamedLivePr = githubPr({
      number: 781, org: "pwrdrvr", repo: "PwrGit", state: "failing",
      headRefName: "dependabot/font-rename",
      headSha: "9".repeat(40),
      url: "https://github.com/pwrdrvr/PwrGit/pull/781",
    });
    fetchPullRequestByUrl.mockImplementation(async ({ url }) =>
      url.toLowerCase() === stubPr.url.toLowerCase() ? renamedLivePr : undefined
    );
    readLocalHeadPastPrHead.mockResolvedValueOnce("1".repeat(40));
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(stubPr, ["success", "failure"], {
      url: stubPr.url,
      gitOriginUrl: "git@github.com:legacyorg/PwrGit.git",
    });
    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          armed: true,
          watch: {
            prKey: "github.com/pwrdrvr/pwrgit#781",
            prUrl: renamedLivePr.url,
            headSha: renamedLivePr.headSha,
          },
        },
      },
    });
    expect(readLocalHeadPastPrHead).toHaveBeenCalledWith(expect.objectContaining({
      cachedHeadSha: renamedLivePr.headSha,
      headRefName: "dependabot/font-rename",
    }));
  });

  it("filters action list by number and rejects invalid number values", async () => {
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    const watch777 = {
      watchId: "watch-777",
      backend: "codex" as const,
      threadId: "thread-list-num",
      prKey: "github.com/pwrdrvr/pwrgit#777",
      prUrl: "https://github.com/pwrdrvr/PwrGit/pull/777",
      prNumber: 777,
      headSha: "6".repeat(40),
      notifyOn: ["success" as const],
      createdAt: 1000,
      createdBy: "agent" as const,
      kind: "checks" as const,
      status: "waiting" as const,
    };
    const watch779 = {
      ...watch777,
      watchId: "watch-779",
      prKey: "github.com/pwrdrvr/pwrgit#779",
      prUrl: "https://github.com/pwrdrvr/PwrGit/pull/779",
      prNumber: 779,
    };
    listActiveThreadPrStatusWatches.mockResolvedValue([watch777, watch779] as never);

    const filtered = await watchHandler?.({
      backend: "codex",
      threadId: "thread-list-num",
      action: "list",
      number: 777,
    });
    expect(filtered).toMatchObject({
      ok: true,
      data: {
        pullRequestWatches: {
          action: "list",
          watches: [watch777],
        },
      },
    });

    const invalid = await watchHandler?.({
      backend: "codex",
      threadId: "thread-list-num",
      action: "list",
      number: 0,
    });
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
  });

  it("does not double-attach or re-probe primary repo on concurrent auto-attach watch calls", async () => {
    const pr782 = githubPr({
      number: 782, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headRefName: "dependabot/concurrent",
      headSha: "c".repeat(40),
      url: "https://github.com/pwrdrvr/PwrGit/pull/782",
    });
    const storedOverlayPrs: PrSummary[] = [];
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-concurrent-watch"
      ? {
          id: "thread-concurrent-watch",
          title: "Concurrent watch",
          source: "codex",
          linkedDirectories: [{
            id: "/repo/PwrGit",
            kind: "worktree",
            label: "PwrGit",
            path: "/repo/PwrGit",
            worktreePath: "/worktrees/concurrent/PwrGit",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockReset().mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrGit",
    } as never);
    getThreadOverlayState.mockImplementation(async () => {
      // Yield asynchronously so concurrent calls truly overlap across the
      // overlay-read -> attach critical section unless serialized by a lock.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return {
        backend: "codex",
        threadId: "thread-concurrent-watch",
        executionMode: "full-access",
        extraLinkedDirectories: [],
        prs: [...storedOverlayPrs],
      };
    });
    addThreadPullRequestReference.mockReset().mockImplementation(async ({ pr }) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!storedOverlayPrs.some((existing) => existing.number === pr.number)) {
        storedOverlayPrs.push(pr);
      }
      return {
        backend: "codex",
        threadId: "thread-concurrent-watch",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [...storedOverlayPrs],
      };
    });

    let releaseFirstFetch!: () => void;
    let releaseSecondFetch!: () => void;
    let fetchCount = 0;
    fetchPullRequestByUrl.mockImplementation(async () => {
      const idx = ++fetchCount;
      await new Promise<void>((resolve) => {
        if (idx === 1) releaseFirstFetch = resolve;
        else releaseSecondFetch = resolve;
      });
      return pr782;
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];

    // Single-call probe budget: auto-attach resolves primary repo once, not twice.
    resolveGitHubRepoForDirectory.mockClear();
    const p1 = watchHandler?.({
      backend: "codex",
      threadId: "thread-concurrent-watch",
      url: pr782.url,
    });
    const p2 = watchHandler?.({
      backend: "codex",
      threadId: "thread-concurrent-watch",
      url: pr782.url,
    });
    // Wait until both fetch calls are in flight.
    for (let i = 0; i < 20 && fetchCount < 2; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Release both fetches simultaneously so both post-fetch critical sections
    // truly overlap and rely on the per-thread auto-attach lock.
    releaseFirstFetch();
    releaseSecondFetch();
    const [r1, r2] = await Promise.all([p1, p2]);

    const autoAttachedCount = [r1, r2].filter(
      (res) => res?.ok && "pullRequestWatch" in res.data && Boolean(res.data.pullRequestWatch.autoAttached),
    ).length;
    expect(r1).toMatchObject({ ok: true });
    expect(r2).toMatchObject({ ok: true });
    expect(autoAttachedCount).toBe(1);
    expect(addThreadPullRequestReference).toHaveBeenCalledTimes(1);
    // Each unattached call checks primary repo once (2 total for 2 parallel calls, not 3+ from publishThreadPullRequestsUpdated).
    expect(resolveGitHubRepoForDirectory).toHaveBeenCalledTimes(2);
  });

  it("uses ForgeHostRegistry host kind for number-only auto-attach on custom-hostname GitLab", async () => {
    const { getForgeHostRegistry } = await import("../pr-status/forge-host-registry");
    const hostKindSpy = vi.spyOn(getForgeHostRegistry(), "resolveHostKind").mockImplementation(
      (host) => host.toLowerCase() === "git.corp.example.com" ? "gitlab" : undefined,
    );
    const customMr: PrSummary = {
      provider: "git.corp.example.com",
      org: "platform",
      repo: "api",
      number: 55,
      state: "pending",
      checkState: "pending",
      lifecycleState: "open",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      headRefName: "fix/custom-gitlab",
      headSha: "4".repeat(40),
      url: "https://git.corp.example.com/platform/api/-/merge_requests/55",
    };
    const storedOverlayPrs: PrSummary[] = [];
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-custom-gitlab"
      ? {
          id: "thread-custom-gitlab",
          title: "Custom GitLab MR",
          source: "codex",
          gitOriginUrl: "git@git.corp.example.com:platform/api.git",
          linkedDirectories: [{
            id: "/repo/api",
            kind: "worktree",
            label: "api",
            path: "/repo/api",
            worktreePath: "/worktrees/api",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      provider: "gitlab", host: "git.corp.example.com", owner: "platform", repo: "api",
    } as never);
    getThreadOverlayState.mockImplementation(async () => ({
      backend: "codex",
      threadId: "thread-custom-gitlab",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [...storedOverlayPrs],
    }));
    addThreadPullRequestReference.mockReset().mockImplementation(async ({ pr }) => {
      storedOverlayPrs.push(pr);
      return {
        backend: "codex",
        threadId: "thread-custom-gitlab",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [...storedOverlayPrs],
      };
    });
    fetchPullRequestByUrl.mockReset().mockImplementation(async ({ url }) =>
      url === customMr.url ? customMr : undefined
    );

    try {
      registerAppServerIpcHandlers();
      await refreshOwnerMetadata();
      const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
      const response = await watchHandler?.({
        backend: "codex",
        threadId: "thread-custom-gitlab",
        number: 55,
      });
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({
        url: "https://git.corp.example.com/platform/api/-/merge_requests/55",
      }));
      expect(response).toMatchObject({
        ok: true,
        data: {
          pullRequestWatch: {
            armed: true,
            autoAttached: {
              prKey: "git.corp.example.com/platform/api#55",
              prUrl: customMr.url,
              prNumber: 55,
            },
          },
        },
      });
    } finally {
      hostKindSpy.mockRestore();
    }
  });

  it("reports ambiguous number match instead of not-attached error when multiple primary PRs share a number", async () => {
    const forkLocalPr = githubPr({
      number: 42, org: "contributor", repo: "PwrGit", state: "pending",
      headSha: "1".repeat(40), explicitlyAttached: true,
      url: "https://github.com/contributor/PwrGit/pull/42",
    });
    const upstreamForkPr = githubPr({
      number: 42, org: "pwrdrvr", repo: "PwrGit", state: "pending",
      headSha: "2".repeat(40), explicitlyAttached: true,
      sourceRepository: { provider: "github.com", org: "contributor", repo: "PwrGit" },
      url: "https://github.com/pwrdrvr/PwrGit/pull/42",
    });
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-ambiguous-num"
      ? {
          id: "thread-ambiguous-num",
          title: "Fork checkout",
          source: "codex",
          gitOriginUrl: "git@github.com:contributor/PwrGit.git",
          linkedDirectories: [{
            id: "/repo/fork",
            kind: "worktree",
            label: "PwrGit",
            path: "/repo/fork",
            worktreePath: "/worktrees/fork",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "contributor", repo: "PwrGit",
    } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-ambiguous-num",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [forkLocalPr, upstreamForkPr],
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];
    const response = await watchHandler?.({
      backend: "codex",
      threadId: "thread-ambiguous-num",
      number: 42,
    });
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "invalid_arguments",
        message: expect.stringContaining("Multiple attached pull requests match #42"),
      },
    });
  });

  it("skips forge fetch when primary workspace is missing or on a different forge host", async () => {
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];

    // Case 1: Thread has no primary workspace repository.
    getCachedThreadSummary.mockReturnValue(undefined);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-no-workspace",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [],
    });
    fetchPullRequestByUrl.mockReset();
    const noWorkspace = await watchHandler?.({
      backend: "codex",
      threadId: "thread-no-workspace",
      url: "https://github.com/pwrdrvr/PwrGit/pull/777",
    });
    expect(noWorkspace).toMatchObject({
      ok: false,
      error: {
        code: "not_found",
        message: expect.stringContaining("does not have a primary workspace repository"),
      },
    });
    expect(fetchPullRequestByUrl).not.toHaveBeenCalled();

    // Case 2: Thread primary workspace is on github.com, requested URL is on gitlab.com.
    getCachedThreadSummary.mockImplementation(({ threadId }) => threadId === "thread-cross-host"
      ? {
          id: "thread-cross-host",
          title: "GitHub workspace",
          source: "codex",
          gitOriginUrl: "git@github.com:pwrdrvr/PwrGit.git",
          linkedDirectories: [{
            id: "/repo/PwrGit",
            kind: "worktree",
            label: "PwrGit",
            path: "/repo/PwrGit",
            worktreePath: "/worktrees/cross-host/PwrGit",
          }],
          updatedAt: 2000,
        } as never
      : undefined);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrGit",
    } as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-cross-host",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [],
    });
    fetchPullRequestByUrl.mockReset();
    const crossHost = await watchHandler?.({
      backend: "codex",
      threadId: "thread-cross-host",
      url: "https://gitlab.com/pwrdrvr/PwrGit/-/merge_requests/777",
    });
    expect(crossHost).toMatchObject({
      ok: false,
      error: {
        code: "not_found",
        message: expect.stringContaining("does not belong to this thread's primary workspace repository"),
      },
    });
    expect(fetchPullRequestByUrl).not.toHaveBeenCalled();
  });

  it("model: PR watch auto-attach, list, cancel, and detach stay consistent with the reference model", async () => {
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const { appServerService } = await import("../shell/ipc/app-server");
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const watchHandler = setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0];

    type Cmd =
      | { kind: "watch"; target: 777 | 779 | 999; byNumber: boolean }
      | { kind: "list"; filter: "all" | 777 | 779 }
      | { kind: "cancel"; target: 777 | 779 }
      | { kind: "detach"; target: 777 | 779 };

    const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
      fc.record({
        kind: fc.constant("watch" as const),
        target: fc.constantFrom<777 | 779 | 999>(777, 779, 999),
        byNumber: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("list" as const),
        filter: fc.constantFrom<"all" | 777 | 779>("all", 777, 779),
      }),
      fc.record({
        kind: fc.constant("cancel" as const),
        target: fc.constantFrom<777 | 779>(777, 779),
      }),
      fc.record({
        kind: fc.constant("detach" as const),
        target: fc.constantFrom<777 | 779>(777, 779),
      }),
    );

    const catalog: Record<777 | 779 | 999, PrSummary> = {
      777: githubPr({
        number: 777, org: "pwrdrvr", repo: "PwrGit", state: "pending",
        headRefName: "dependabot/777", headSha: "6".repeat(40),
        url: "https://github.com/pwrdrvr/PwrGit/pull/777",
      }),
      779: githubPr({
        number: 779, org: "pwrdrvr", repo: "PwrGit", state: "pending",
        headRefName: "dependabot/779", headSha: "7".repeat(40),
        url: "https://github.com/pwrdrvr/PwrGit/pull/779",
      }),
      999: githubPr({
        number: 999, org: "pwrdrvr", repo: "OtherRepo", state: "pending",
        headRefName: "other/999", headSha: "9".repeat(40),
        url: "https://github.com/pwrdrvr/OtherRepo/pull/999",
      }),
    };

    const temp = createTempStateDb("pr-watch-mbt-");
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const serviceOverlaySpy = vi.spyOn(
      appServerService as unknown as { getOverlayStore: () => typeof store },
      "getOverlayStore",
    ).mockReturnValue(store);
    const tokenBucketSpy = vi.spyOn(
      appServerService as unknown as { takePrPollingToken: () => boolean },
      "takePrPollingToken",
    ).mockReturnValue(true);

    let runIdx = 0;
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(cmdArb, { minLength: 1, maxLength: 16, size: "max" }),
          async (commands) => {
            const threadId = `thread-mbt-${++runIdx}`;
            const modelAttached = new Set<number>();
            const modelWatched = new Map<number, string>();

            getCachedThreadSummary.mockImplementation(({ threadId: reqId }) => reqId === threadId
              ? {
                  id: threadId,
                  title: "MBT PR watch",
                  source: "codex",
                  gitOriginUrl: "git@github.com:pwrdrvr/PwrGit.git",
                  linkedDirectories: [{
                    id: "/repo/PwrGit",
                    kind: "worktree",
                    label: "PwrGit",
                    path: "/repo/PwrGit",
                    worktreePath: "/worktrees/mbt/PwrGit",
                  }],
                  updatedAt: 2000,
                } as never
              : undefined);
            resolveGitHubRepoForDirectory.mockResolvedValue({
              host: "github.com", owner: "pwrdrvr", repo: "PwrGit",
            } as never);
            fetchPullRequestByUrl.mockImplementation(async ({ url }) =>
              Object.values(catalog).find((pr) => pr.url.toLowerCase() === url.toLowerCase())
            );

            for (const cmd of commands) {
              if (cmd.kind === "watch") {
                const pr = catalog[cmd.target];
                const isPrimary = cmd.target !== 999;
                const useNumber = cmd.byNumber && isPrimary;
                const res = await watchHandler?.({
                  backend: "codex",
                  threadId,
                  ...(useNumber ? { number: pr.number } : { url: pr.url }),
                });
                if (!isPrimary) {
                  expect(res).toMatchObject({ ok: false, error: { code: "not_found" } });
                } else {
                  const wasAttached = modelAttached.has(cmd.target);
                  expect(res).toMatchObject({ ok: true });
                  if (res?.ok && "pullRequestWatch" in res.data) {
                    if (!wasAttached) {
                      expect(res.data.pullRequestWatch.autoAttached?.prNumber).toBe(cmd.target);
                    } else {
                      expect(res.data.pullRequestWatch.autoAttached).toBeUndefined();
                    }
                    modelAttached.add(cmd.target);
                    modelWatched.set(cmd.target, res.data.pullRequestWatch.watch!.watchId);
                  }
                }
              } else if (cmd.kind === "list") {
                const res = await watchHandler?.({
                  backend: "codex",
                  threadId,
                  action: "list",
                  ...(cmd.filter === "all" ? {} : { number: cmd.filter }),
                });
                expect(res).toMatchObject({ ok: true });
                if (res?.ok && "pullRequestWatches" in res.data) {
                  const actualNumbers = res.data.pullRequestWatches.watches
                    .map((w: { prNumber: number }) => w.prNumber)
                    .sort();
                  const expectedNumbers = Array.from(modelWatched.keys())
                    .filter((num) => cmd.filter === "all" || num === cmd.filter)
                    .sort();
                  expect(actualNumbers).toEqual(expectedNumbers);
                }
              } else if (cmd.kind === "cancel") {
                const watchId = modelWatched.get(cmd.target);
                if (!watchId) continue;
                const res = await watchHandler?.({
                  backend: "codex",
                  threadId,
                  action: "cancel",
                  watchId,
                });
                expect(res).toMatchObject({ ok: true });
                modelWatched.delete(cmd.target);
              } else if (cmd.kind === "detach") {
                await appServerService.detachThreadPullRequest({
                  backend: "codex",
                  threadId,
                  pr: catalog[cmd.target],
                });
                modelAttached.delete(cmd.target);
                modelWatched.delete(cmd.target);
              }

              // Oracle invariant after every step: SQLite overlay PRs and active watches match model.
              const overlay = await store.getThreadOverlayState({ backend: "codex", threadId });
              const activeWatches = await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId });
              expect((overlay?.prs ?? []).map((pr) => pr.number).sort()).toEqual(Array.from(modelAttached).sort());
              expect(activeWatches.map((w) => w.prNumber).sort()).toEqual(
                Array.from(modelWatched.keys()).sort(),
              );
            }
          },
        ),
        { numRuns: Number(process.env.MBT_RUNS ?? 10) },
      );
    } finally {
      tokenBucketSpy.mockRestore();
      serviceOverlaySpy.mockRestore();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  describe("after a cross-project workspace move", () => {
    const oldWorktree = "/worktrees/old/disktree";
    const newWorktree = "/worktrees/new/PwrAgent";
    const oldProjectPr = githubPr({
      number: 39, org: "pwrdrvr", repo: "PwrDisk", state: "pending", headSha: "d".repeat(40),
      explicitlyAttached: true, linkedDirectoryPaths: [oldWorktree],
      url: "https://github.com/pwrdrvr/PwrDisk/pull/39",
    });
    // attach_thread_pull_request records a bare reference: no directory yet.
    const newProjectPr = githubPr({
      number: 3160, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headSha: "5".repeat(40),
      explicitlyAttached: true,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3160",
    });

    async function startMovedThread(options: { newWorkspaceRepo?: string } = {}) {
      const { appServerService } = await import("../shell/ipc/app-server");
      readPrStatusCache.mockResolvedValueOnce(Object.fromEntries([oldProjectPr, newProjectPr].map((pr) => [
        buildPullRequestStatusKey(pr),
        { provider: "github.com", prKey: buildPullRequestStatusKey(pr), fetchedAt: Date.now() - 60_000, pr },
      ])));
      resolveGitHubRepoForDirectory.mockImplementation(async (cwd?: string) => {
        if (cwd === newWorktree) {
          return options.newWorkspaceRepo === undefined
            ? { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" }
            : options.newWorkspaceRepo
              ? { host: "github.com", owner: "pwrdrvr", repo: options.newWorkspaceRepo }
              : undefined;
        }
        return cwd === oldWorktree ? { host: "github.com", owner: "pwrdrvr", repo: "PwrDisk" } : undefined;
      });
      listThreads.mockResolvedValueOnce([{
        id: "thread-1", title: "Moved thread", titleSource: "explicit", source: "codex",
        projectKey: newWorktree,
        // Codex keeps the git info captured where the session started.
        gitOriginUrl: "git@github.com:pwrdrvr/PwrDisk.git",
        linkedDirectories: [
          { id: oldWorktree, kind: "worktree", label: "disktree", path: "/repo/disktree", worktreePath: oldWorktree },
          { id: "pwragent-handoff:codex:thread-1", kind: "worktree", label: "PwrAgent", path: "/repo/PwrAgent", worktreePath: newWorktree },
        ],
        prs: [oldProjectPr, newProjectPr],
        updatedAt: 2000,
      }] as never);
      getThreadOverlayState.mockResolvedValue({
        backend: "codex", threadId: "thread-1", executionMode: "default",
        extraLinkedDirectories: [], prs: [oldProjectPr, newProjectPr],
      });
      registerAppServerIpcHandlers();
      await refreshOwnerMetadata();
      const autoDispatchHandlers = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0];
      await vi.waitFor(async () => {
        const status = await autoDispatchHandlers?.inspect({ backend: "codex", threadId: "thread-1" });
        expect(status?.backgroundPollingEnabled).toBe(true);
      });
      return {
        service: appServerService,
        watch: setThreadPullRequestWatchToolHandler.mock.calls.at(-1)?.[0],
        owner: setLocalPullRequestAuthorityResolver.mock.calls.at(-1)?.[0],
      };
    }

    it("makes the moved-to project's PR primary and keeps the old project's PR unwatchable", async () => {
      registerThreadPrStatusWatch.mockClear();
      const { service, watch, owner } = await startMovedThread();

      expect(resolveGitHubRepoForDirectory.mock.calls.map(([cwd]) => cwd)).toContain(newWorktree);
      expect(service.readPrimaryGitRepository("codex", "thread-1")).toBe("github.com/pwrdrvr/pwragent");
      await expect(watch?.({
        backend: "codex", threadId: "thread-1", url: newProjectPr.url, notifyOn: ["merged", "closed"],
      })).resolves.toMatchObject({
        ok: true,
        data: { pullRequestWatch: { terminalWatch: { kind: "terminal", prUrl: newProjectPr.url } } },
      });
      expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
      // Primary-only watching: the PR left behind in the old project stays attached but is not ours to watch.
      await expect(watch?.({
        backend: "codex", threadId: "thread-1", url: oldProjectPr.url, notifyOn: ["merged", "closed"],
      })).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
      expect(registerThreadPrStatusWatch).toHaveBeenCalledOnce();
      expect(owner(buildPullRequestStatusKey(newProjectPr))).toBe(true);
      expect(owner(buildPullRequestStatusKey(oldProjectPr))).toBe(false);
      const internals = service as unknown as {
        collectPrPollTargets: () => { prKey: string; threadKeys: string[] }[];
      };
      expect(internals.collectPrPollTargets().map((target) => target.prKey)).toEqual([
        buildPullRequestStatusKey(newProjectPr),
      ]);
    });

    it("keeps sandbox cleanup waiting for the old project's open PR", async () => {
      const { service } = await startMovedThread();
      const cleanupThread = vi.fn(async () => ({}));
      const internals = service as unknown as {
        getSandboxPrCleanup: () => unknown;
        rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
        cleanupThreadSandboxesIfDone: (backend: "codex", threadId: string) => Promise<unknown>;
      };
      vi.spyOn(internals, "getSandboxPrCleanup").mockReturnValue({ cleanupThread });
      internals.rememberPrStatuses([{
        ...newProjectPr, lifecycleState: "merged", mergedAt: Date.parse("2026-10-31T12:00:00.000Z"),
      }], Date.now(), "test-merge");

      await expect(internals.cleanupThreadSandboxesIfDone("codex", "thread-1")).resolves.toBeUndefined();
      expect(cleanupThread).not.toHaveBeenCalled();
    });

    it.each([
      ["has no GitHub remote", ""],
      ["belongs to a third repository", "PwrSnap"],
    ])("does not fall back to the session's original origin when the moved workspace %s", async (_case, repo) => {
      registerThreadPrStatusWatch.mockClear();
      const { service, watch, owner } = await startMovedThread({ newWorkspaceRepo: repo });

      expect(service.readPrimaryGitRepository("codex", "thread-1"))
        .toBe(repo ? `github.com/pwrdrvr/${repo.toLowerCase()}` : undefined);
      for (const pr of [oldProjectPr, newProjectPr]) {
        await expect(watch?.({
          backend: "codex", threadId: "thread-1", url: pr.url, notifyOn: ["merged", "closed"],
        })).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
        expect(owner(buildPullRequestStatusKey(pr))).toBe(false);
      }
      expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
    });
  });

  it("returns merge details at once when the PR merged before the watch was requested", async () => {
    const merged = githubPr({
      number: 1131,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Already merged",
      state: "passing",
      lifecycleState: "merged",
      baseRefName: "main",
      mergedAt: Date.parse("2026-10-25T12:00:00.000Z"),
      headSha: "b".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1131",
    });
    fetchPullRequestTerminalDetails.mockResolvedValueOnce({
      outcome: "merged",
      prKey: "github.com/pwrdrvr/pwragent#1131",
      prUrl: merged.url,
      prNumber: 1131,
      baseBranch: "main",
      mergeMethod: "squash",
      mergeMethodEvidence: "The merge commit has one parent and is a new commit.",
      mergeCommitSha: "c".repeat(40),
      mergedBy: "octocat",
      mergedAt: "2026-10-25T12:00:00.000Z",
    });
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(merged, ["merged", "closed"]);

    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          currentOutcome: "merged",
          terminal: {
            outcome: "merged",
            mergeMethod: "squash",
            mergeCommitSha: "c".repeat(40),
            mergedBy: "octocat",
            baseBranch: "main",
          },
        },
      },
    });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
  });

  it("answers a merged PR with no recorded head instead of asking for one", async () => {
    const merged = githubPr({
      number: 1133,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Merged before any poll",
      state: "passing",
      lifecycleState: "merged",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1133",
    });
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(merged, ["success", "failure"]);

    expect(response).toMatchObject({
      ok: true,
      data: { pullRequestWatch: { currentOutcome: "success", terminal: { outcome: "merged" } } },
    });
    expect(registerThreadPrStatusWatch).not.toHaveBeenCalled();
  });

  it("registers a CI watch and a separate merge/close watch for one request", async () => {
    const open = githubPr({
      number: 1132,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Still open",
      state: "pending",
      headSha: "d".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1132",
    });
    registerThreadPrStatusWatch.mockClear();

    const response = await requestWatchForAttachedPr(open, ["success", "merged", "closed"]);

    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestWatch: {
          watch: { kind: "checks", notifyOn: ["success"], headSha: "d".repeat(40) },
          terminalWatch: { kind: "terminal", notifyOn: ["merged", "closed"] },
        },
      },
    });
    expect(registerThreadPrStatusWatch).toHaveBeenCalledTimes(2);
  });

  it("serves the last remote navigation snapshot during an expected disconnect", async () => {
    const { FederationPeerUnavailableError } = await import(
      "../federation/federation-peer-unavailable-error"
    );
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer_navigation_stale",
    };
    const fresh = {
      backend: "all" as const,
      fetchedAt: 1_000,
      federationTarget,
      unchanged: false,
      threads: [{
        id: "remote-thread",
        title: "Remote thread",
        titleSource: "explicit" as const,
        source: "codex" as const,
        linkedDirectories: [],
        inbox: { inInbox: true },
        federation: {
          ref: {
            backend: "codex" as const,
            target: federationTarget,
            threadId: "remote-thread",
          },
          instanceLabel: "Remote fixture",
          peerStatus: "connected" as const,
        },
      }],
      inboxThreadKeys: ["codex:remote-thread"],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    federationMock.runtime.remoteNavigationSnapshot
      .mockResolvedValueOnce(fresh)
      .mockRejectedValueOnce(
        new FederationPeerUnavailableError("peer_navigation_stale"),
      );

    registerAppServerIpcHandlers();
    const handler = readLegacyOwnerMaterialization;

    await expect(handler?.({}, { federationTarget })).resolves.toBe(fresh);
    const stale = await handler?.({}, {
      federationTarget,
      forceRefresh: true,
    }) as typeof fresh;
    expect(stale).toMatchObject({
      federationTarget,
      unchanged: false,
      threads: [{
        id: "remote-thread",
        federation: { peerStatus: "disconnected" },
      }],
    });
  });

  // Remote thread names are remembered here because a federation window's
  // navigation never reaches RemoteThreadSummaryCache. That is a side errand:
  // the operator asked for a snapshot, and losing a name costs a thread id in
  // a quit dialog somewhere, not this window's contents.
  it("remembers remote thread names without letting that break the snapshot", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer_remembers_names",
    };
    const snapshot = {
      backend: "all" as const,
      fetchedAt: 1_000,
      federationTarget,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    // These three carry calls over from earlier cases, and the assertions below
    // read call zero rather than any call.
    federationMock.runtime.remoteNavigationSnapshot.mockClear();
    federationMock.remoteThreadSummaries.rememberThreadNames.mockClear();
    federationMock.remoteThreadSummaries.reserveThreadNameObservation.mockClear();
    federationMock.runtime.remoteNavigationSnapshot
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot);

    registerAppServerIpcHandlers();
    const handler = readLegacyOwnerMaterialization;

    await expect(handler?.({}, { federationTarget })).resolves.toBe(snapshot);
    const reserve =
      federationMock.remoteThreadSummaries.reserveThreadNameObservation;
    expect(
      federationMock.remoteThreadSummaries.rememberThreadNames,
    ).toHaveBeenCalledWith(
      "peer_remembers_names",
      snapshot.threads,
      reserve.mock.results[0]?.value,
    );
    // The sequence is taken before the peer is asked, so a snapshot that
    // starts first and finishes last cannot revert a newer refresh's names.
    expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(
      federationMock.runtime.remoteNavigationSnapshot.mock
        .invocationCallOrder[0],
    );

    federationMock.remoteThreadSummaries.rememberThreadNames.mockImplementationOnce(
      () => {
        throw new Error("federation runtime unavailable");
      },
    );
    await expect(
      handler?.({}, { federationTarget, forceRefresh: true }),
    ).resolves.toBe(snapshot);
  });

  it("routes every local navigation read through one owner dispatcher with window-owned demand", async () => {
    const { registerAppServerIpcHandlers, appServerService } = await import("../shell/ipc/app-server");
    registerAppServerIpcHandlers();
    const dispatch = handlers.get("owner:request");
    expect(dispatch).toBeTypeOf("function");
    for (const channel of ["navigation:get-query-page", "navigation:get-selected-detail",
      "navigation:get-queue-projection", "navigation:get-launchpad-config"]) {
      expect(handlers.has(channel)).toBe(false);
    }
    const methods = ["getNavigationQueryPage", "getNavigationSelectedDetail", "getNavigationQueueProjection",
      "getNavigationLaunchpadConfig"] as const;
    await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 100_000, max: 999_999 }),
      fc.string({ minLength: 1, maxLength: 30 }), async (index, senderId, consumerId) => {
        const method = methods[index]!;
        const response = { protocol: 2, revision: consumerId };
        // A window's page read takes the compact form and fills rows in itself.
        const read = vi.spyOn(appServerService, method === "getNavigationQueryPage" ? "getNavigationQueryWirePage" : method)
          .mockResolvedValue(response as never);
        try {
          const request = { protocol: 2, inventory: "viewer", query: { kind: "lens", lens: "inbox" } };
          const result = await dispatch!({ sender: { id: senderId, once: vi.fn() } },
            { method: `backend.${method}`, params: request }, consumerId);
          expect(result).toEqual({ ok: true, value: response });
          expect(read).toHaveBeenCalledExactlyOnceWith(request, JSON.stringify([senderId, consumerId]));
        } finally { read.mockRestore(); }
      }));
  });

  it("returns all typed navigation failures as data through the registered handler", async () => {
    const { registerAppServerIpcHandlers, appServerService } = await import("../shell/ipc/app-server");
    registerAppServerIpcHandlers();
    const read = vi.spyOn(appServerService, "getNavigationQueryWirePage");
    try {
      for (const code of Object.values(WireErrorCode)) {
        const error = { code, retryable: wireRetryable[code], message: "[navigation_busy] retained-page budget",
          detail_code: 17, retry_after_ms: 123 };
        read.mockRejectedValueOnce(error);
        const result = await handlers.get("owner:request")!({ sender: { id: 99509, once: vi.fn() } }, {
          method: "backend.getNavigationQueryPage", params: { protocol: 2, query: { kind: "lens", lens: "inbox" } },
        });
        expect(structuredClone(result)).toEqual({ ok: false, error });
      }
    } finally { read.mockRestore(); }
  });

  it("admits native demand before allocating an Attention lease", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { NavigationAttentionViewLeases } = await import("../app-server/navigation-attention-view-leases");
    const qualify = vi.spyOn(NavigationAttentionViewLeases.prototype, "qualify");
    registerAppServerIpcHandlers();
    try {
      await fc.assert(fc.asyncProperty(fc.oneof(fc.constant(""), fc.string({ minLength: 129, maxLength: 150 }), fc.integer()), async (consumer) => {
        await expect(handlers.get("owner:request")!({ sender: { id: 99501, once: vi.fn() } }, {
          method: "backend.getNavigationQueryPage", params: { protocol: 2, consumer: "main-sidebar",
            query: { kind: "lens", lens: "attention" }, attentionView: { id: "invalid-demand", promoteOnTurnEnd: true } },
        }, consumer)).resolves.toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_INVALID_REQUEST } });
        expect(qualify).not.toHaveBeenCalled();
      }));
    } finally { qualify.mockRestore(); }
  });

  it.skipIf(!process.env.PWRAGENT_NAVIGATION_BENCHMARK)("measures local sidebar navigation read latency", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    listThreads.mockResolvedValue(Array.from({ length: 1000 }, (_, index) => ({ id: `benchmark-${index}`,
      source: "codex", title: `Benchmark thread ${index}`, titleSource: "explicit", updatedAt: index,
      createdAt: index, linkedDirectories: [] })) as never);
    registerAppServerIpcHandlers();
    const read = process.env.PWRAGENT_NAVIGATION_BENCHMARK_TRANSPORT === "legacy"
      ? handlers.get("navigation:get-query-page")! : navigationReadHandler("backend.getNavigationQueryPage");
    const event = { sender: { id: 999_999, once: vi.fn() } };
    const measurements: unknown[] = [];
    for (const scenario of ["warm", "changed-query"] as const) {
      const samples: number[] = [];
      for (let index = 0; index < 120; index += 1) {
        const request = { protocol: 2, consumer: "main-sidebar", inventory: "viewer", backend: "all",
          query: { kind: "lens", lens: "inbox", ...(scenario === "changed-query" ? { filter: String(index) } : {}) } };
        const start = performance.now();
        await read(event, request, "sidebar-benchmark");
        if (index >= 20) samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      measurements.push({ benchmark: "local-sidebar-main-read", scenario, rows: 1000, samples: samples.length,
        p50Ms: samples[50], p95Ms: samples[95], totalMs: samples.reduce((sum, value) => sum + value, 0) });
      await writeFile(`.local/pwr50-navigation-${process.env.PWRAGENT_NAVIGATION_BENCHMARK}.json`, JSON.stringify(measurements, null, 2));
    }
    await handlers.get("navigation:release-query")?.(event, "sidebar-benchmark");
  });

  it("answers a group-members read made during the startup provider check once the check ends", async () => {
    // Archive planning accepts only complete coverage. A read in the first
    // seconds after launch got `checking` and the archive failed with
    // "membership is incomplete or changed during discovery".
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { STARTUP_COVERAGE_WAIT_MARGIN_MS } = await import("../app-server/navigation-query-source");
    listThreads.mockResolvedValue([]);
    readNavigationQueryIndex.mockReturnValue({ threads: [], directories: [] });
    registerAppServerIpcHandlers();
    let run = 0;
    await fc.assert(fc.asyncProperty(fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }), async (endsAfterMs) => {
      run += 1;
      let state = "checking";
      getStartupProviderRefreshStatus.mockImplementation(() => ({ state }));
      const timer = endsAfterMs === undefined ? undefined : setTimeout(() => {
        state = "ready";
        emitRegistryEvent({ backend: "codex",
          notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } } });
      }, endsAfterMs);
      const event = { sender: { id: 91_000 + run, once: vi.fn() } };
      const consumerId = `archive-group:${run}`;
      // A check that never ends is answered before the caller's deadline.
      const deadlineAt = Date.now() + STARTUP_COVERAGE_WAIT_MARGIN_MS + 300;
      try {
        const page = await navigationReadHandler("backend.getNavigationQueryPage")(event, {
          protocol: 2, consumer: "main-sidebar", inventory: "owner", pageSize: 10, deadlineAt,
          query: { kind: "group-members", roots: [{ backend: "codex", threadId: `root-${run}` }] },
        }, consumerId) as import("@pwragent/shared/contracts/navigation").NavigationQueryPage;
        expect(page.coverage.state).toBe(endsAfterMs === undefined ? "checking" : "complete");
        expect(Date.now()).toBeLessThan(deadlineAt);
      } finally {
        clearTimeout(timer);
        state = "ready";
        await handlers.get("navigation:release-query")?.(event, consumerId);
      }
    }), { numRuns: 8 });
  });

  it("returns saved sidebar and project rows while provider and Git enrichment are held open", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const { getDesktopStackReader } = await import("../stacks/stack-reader");
    const { NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD } = await import("@pwragent/shared/navigation-query-events");
    const provider = Promise.withResolvers<void>();
    const git = Promise.withResolvers<void>();
    overlayStoreFixture.stable = getDesktopOverlayStore();
    // Keep one provider path Windows-native even when this test runs on POSIX.
    const root = "C:\\pwragent-test\\saved-project";
    const alternate = path.join(PWRAGENT_ROOT, "second-project");
    const rows: NavigationThreadSummary[] = Array.from({ length: 174 }, (_, index) => ({
      id: `saved-${index}`, source: "codex", title: `Saved ${index}`, titleSource: "explicit",
      updatedAt: 200 - index, createdAt: 200 - index, threadStatus: index === 0 ? "active" : "idle",
      inbox: { inInbox: false }, ...(index === 0 ? { gitBranch: "topic", pinnedRank: "1024" } : {}),
      linkedDirectories: [{ id: index % 2 ? alternate : root, path: index % 2 ? alternate : root,
        label: index % 2 ? "Second project" : "Saved project", kind: "local" }],
    }));
    const directories = buildDirectorySummaries({ threads: rows }).flatMap((directory) =>
      directory.path ? [{ ...directory, path: directory.path }] : []);
    const projectKey = `directory:${canonicalizeNavigationPath(root)}`;
    const secondProjectKey = `directory:${canonicalizeNavigationPath(alternate)}`;
    const selected = { backend: "codex" as const, threadId: rows[0]!.id };
    const pr = githubPr({ number: 1, org: "fixture", repo: "project", state: "passing",
      url: "https://github.com/fixture/project/pull/1", headRefName: "topic", linkedDirectoryPaths: [root] });
    rows[0]!.prs = [pr];
    listThreads.mockImplementation(async () => { await provider.promise; return rows as never; });
    readStartupNavigationThreads.mockResolvedValue(rows);
    getStartupProviderRefreshStatus.mockReturnValue({ state: "checking" });
    readNavigationQueryIndex.mockReturnValue({ threads: rows, directories });
    readNavigationPullRequests.mockImplementation((refs) => refs.map(({ threadId }) => threadId === selected.threadId ? [pr] : []));
    canonicalizeNavigationPullRequests.mockImplementation(async (prs, _demand, verify) => {
      if (verify === false) return prs;
      await git.promise;
      return [];
    });
    const stackRead = vi.spyOn(getDesktopStackReader(), "read").mockImplementation(async () => {
      await git.promise;
      return { catalogs: [], stacks: [{ key: "saved-stack", name: "Saved stack", repository: "github.com:fixture/project",
        inferred: false, trunk: "main", layers: [{ role: "layer", branch: "topic", parent: "main", health: "in_sync",
          thread: { key: `codex:${selected.threadId}`, title: rows[0]!.title } }] }] };
    });
    registerAppServerIpcHandlers();
    const event = { sender: { id: 90903, once: vi.fn() } };
    const handler = navigationReadHandler("backend.getNavigationQueryPage");
    const consumers: string[] = [];
    const read = (query: NavigationQueryRequest["query"], readReason?: NavigationQueryRequest["readReason"]) => {
      const consumer = `startup-sidebar:${consumers.length}`;
      consumers.push(consumer);
      return handler(event, { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 10,
        query, readReason, deadlineAt: Date.now() + 2_000 }, consumer) as Promise<NavigationQueryPage>;
    };
    const lens = { kind: "lens", lens: "attention" } as const;
    const groupQuery: NavigationQueryRequest["query"] = { kind: "group-members", roots: [selected], membershipOnly: true };
    let archiveSettled = false;
    const archive = read(groupQuery).then((page) => { archiveSettled = true; return page; });
    void archive.catch(() => {});
    try {
      const [index, attention, opened, pin] = await Promise.all([
        read({ kind: "directory-index" }), read(lens), read({ kind: "directory", directoryKey: projectKey, roots: "pinned" }),
        read(groupQuery, "pins"),
      ]);
      expect(index.directories?.map(({ key }) => key)).toEqual(expect.arrayContaining([projectKey, secondProjectKey]));
      expect(index.counts.total).toBe(174);
      expect(attention.entries[0]?.row.id).toBe(selected.threadId);
      expect(attention.entries[0]?.row.prs ?? []).toEqual([]);
      expect(opened.entries.map(({ row }) => row.id)).toEqual([selected.threadId]);
      expect(pin.coverage.state).toBe("checking");
      expect(archiveSettled).toBe(false);
      expect(listThreads).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(canonicalizeNavigationPullRequests).toHaveBeenCalledWith([pr], expect.anything()));
      expect(stackRead).not.toHaveBeenCalled();

      provider.resolve();
      readStartupNavigationThreads.mockReturnValue(undefined);
      getStartupProviderRefreshStatus.mockReturnValue({ state: "ready" });
      emitRegistryEvent({ backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } } });
      expect((await archive).coverage.state).toBe("complete");
      await vi.waitFor(async () => expect((await read(lens)).coverage.state).toBe("complete"));
      const live = await read(lens);
      await vi.waitFor(() => expect(stackRead).toHaveBeenCalledOnce());
      expect(live.entries[0]?.row.stackMemberships).toBeUndefined();
      const [switched, selection] = await Promise.all([read({ kind: "directory", directoryKey: secondProjectKey }),
        read({ kind: "exact", identities: [selected], ancestryScope: "directory" })]);
      expect(switched.entries[0]?.row.id).toBe(rows[1]!.id);
      expect(selection.selectionDirectory?.key).toBe(projectKey);
      expect(selection.entries[0]?.row.id).toBe(selected.threadId);
      expect(stackRead).toHaveBeenCalledOnce();

      git.resolve();
      await vi.waitFor(async () => {
        expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ notification: {
          method: NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD, params: { sidebarEnrichmentRows: [selected] },
        } }));
        const enriched = (await read(lens)).entries[0]?.row;
        expect(enriched?.stackMemberships).toEqual([expect.objectContaining({ key: "saved-stack" })]);
        expect(enriched?.prs ?? []).toEqual([]);
      });
    } finally {
      provider.resolve();
      git.resolve();
      stackRead.mockRestore();
      await Promise.all(consumers.map((consumer) => handlers.get("navigation:release-query")?.(event, consumer)));
      await Promise.allSettled([archive]);
    }
  });

  it("carries renderer causes across IPC into the physical owner and index reads", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { listingDiagnostics } = await import("../diagnostics/listing-diagnostics");
    listThreads.mockResolvedValueOnce([]);
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [], directories: [] });
    registerAppServerIpcHandlers();
    listingDiagnostics.setEnabled(true);
    try {
      const before = listingDiagnostics.snapshot().recorded;
      await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90299, once: vi.fn() } }, {
        protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "lens", lens: "inbox" },
        diagnostic: { view: 44, effect: 2, logical: 6, attempt: 1, cause: "turn", trigger: "turn/completed", invalidations: 2 },
      });
      const snapshot = listingDiagnostics.snapshot();
      const events = snapshot.events.slice(-(snapshot.recorded - before));
      const ipc = events.find((event) => event.stage === "ipc" && event.phase === "start")!;
      expect(ipc).toMatchObject({ sender: 90299, view: 44, effect: 2, logical: 6, reason: "turn", trigger: "turn/completed" });
      const navigation = events.find((event) => event.stage === "navigation" && event.phase === "start")!;
      expect(navigation.parentId).toBe(ipc.id);
      const owner = events.find((event) => event.stage === "owner-page" && event.phase === "start")!;
      expect(owner.parentId).toBe(navigation.id);
      const execution = events.find((event) => event.stage === "owner-read" && event.phase === "start")!;
      expect(execution.parentId).toBe(owner.id);
      // Lens reads enrich the shared membership index in a separate projection.
      const projection = events.find((event) => event.stage === "viewer-index" && event.phase === "start")!;
      expect(projection.parentId).toBe(execution.id);
      expect(events.some((event) => event.stage === "index" && (event.parentId === projection.id || event.id === projection.id))).toBe(true);
    } finally { listingDiagnostics.setEnabled(false); }
  });

  it("reconciles compact saved pins through the owner cache before projecting viewer Attention", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "saved-active", instanceId: "peer-idle" });
    const saved: NavigationThreadSummary = { id: ref.threadId, source: "codex", title: "Saved active", titleSource: "explicit",
      threadStatus: "active", updatedAt: 1, linkedDirectories: [], inbox: { inInbox: false },
      federation: { ref, instanceLabel: "Peer" } };
    const idle = { ...saved, threadStatus: "idle" as const, updatedAt: 2 };
    listThreads.mockResolvedValueOnce([]);
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [], directories: [] });
    readRemoteThreadPinNavigationRows.mockResolvedValueOnce([saved]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [idle], refreshed: [{ ref, summary: idle, instanceLabel: "Peer" }], archived: [],
    });
    registerAppServerIpcHandlers();
    const page = await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90201, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "lens", lens: "attention" },
    }) as { counts: { active: number }; entries: unknown[] };
    expect(page.counts.active).toBe(0);
    expect(page.entries).toEqual([]);
    expect(federationMock.remoteThreadSummaries.resolvePinnedThreads).toHaveBeenLastCalledWith([
      expect.objectContaining({ ref, summary: saved }),
    ]);
    expect(updateRemoteThreadPinSnapshots).toHaveBeenLastCalledWith([{ ref, summary: idle, instanceLabel: "Peer" }]);
  });

  it("rescues an existing summaryless mount when its exact owner row loads", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "child", instanceId: "peer" });
    const row = { id: "child", source: "codex", title: "Child", titleSource: "explicit", linkedDirectories: [],
      inbox: { inInbox: false }, ref: { backend: "codex", threadId: "child", ownerInstanceId: "peer" },
      federation: { ref, instanceLabel: "Peer" }, parentThreadId: "local-parent", parentThreadInstanceId: "pwr_local" };
    federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({ protocol: 2,
      entries: [{ row, placement: { kind: "root" } }], complete: true, coverage: { state: "complete" } });
    federationMock.runtime.remoteNavigationOwner.mockReturnValueOnce({ instanceId: "peer", instanceLabel: "Peer" });
    updateRemoteThreadPinSnapshots.mockResolvedValueOnce(true);
    registerAppServerIpcHandlers();
    await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90203, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "owner", federationTarget: { scope: "remote", instanceId: "peer" },
      query: { kind: "exact", identities: [row.ref], includeAncestry: true },
    });
    expect(updateRemoteThreadPinSnapshots).toHaveBeenCalledWith([{ ref, summary: row, instanceLabel: "Peer" }], { onlyMissing: true });
    expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ notification: {
      method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer" },
    } }));
  });

  it("projects a mounted remote child beneath its local parent through viewer IPC", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const parent: NavigationThreadSummary = { id: "local-parent", source: "codex", title: "Parent", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false } };
    const child: NavigationThreadSummary = { ...parent, id: "remote-child", parentThreadId: parent.id,
      parentThreadBackend: "codex", parentThreadInstanceId: "pwr_local",
      federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: "remote-child", instanceId: "peer" }), instanceLabel: "Peer" } };
    listThreads.mockResolvedValueOnce([]);
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [parent], directories: [] });
    readRemoteThreadPinNavigationRows.mockResolvedValueOnce([child]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({ threads: [child], refreshed: [], archived: [] });
    registerAppServerIpcHandlers();
    const page = await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90202, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "children", parent: { backend: "codex", threadId: parent.id } },
    }) as import("@pwragent/shared/contracts/navigation").NavigationQueryPage;
    expect(page.entries.map(({ row }) => row.id)).toEqual([child.id]);
    expect(page.entries[0]?.placement).toEqual({ kind: "child", parent: { backend: "codex", threadId: parent.id } });
  });

  it.each(["main-sidebar", "exact-link"] as const)("reads viewer exact rows without waiting on a peer (consumer=%s)", async (consumer) => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const base = { source: "codex" as const, titleSource: "explicit" as const, linkedDirectories: [], inbox: { inInbox: false } };
    const localParent: NavigationThreadSummary = { ...base, id: "local-parent", title: "Local parent" };
    const localDraft: NavigationThreadSummary = { ...base, id: "local-draft", title: "Local draft" };
    const peerRef = buildFederatedThreadRef({ backend: "codex", threadId: "peer-draft", instanceId: "peer-a" });
    const heldRef = buildFederatedThreadRef({ backend: "codex", threadId: "held-draft", instanceId: "peer-b" });
    const pinnedRef = buildFederatedThreadRef({ backend: "codex", threadId: "pinned-draft", instanceId: "peer-a" });
    const peerDraft: NavigationThreadSummary = { ...base, id: "peer-draft", title: "Peer draft", pinnedRank: "a0",
      parentThreadId: localParent.id, parentThreadBackend: "codex", parentThreadInstanceId: "pwr_local",
      federation: { ref: peerRef, instanceLabel: "Peer A", peerStatus: "connected" } };
    const heldDraft: NavigationThreadSummary = { ...base, id: "held-draft", title: "Held draft",
      federation: { ref: heldRef, instanceLabel: "Peer B", peerStatus: "disconnected" } };
    const pinnedDraft: NavigationThreadSummary = { ...base, id: "pinned-draft", title: "Pinned draft",
      federation: { ref: pinnedRef, instanceLabel: "Peer A", peerStatus: "connected" } };
    listThreads.mockResolvedValueOnce([]);
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [localParent, localDraft], directories: [] });
    readRemoteThreadPinNavigationRows.mockResolvedValueOnce([pinnedDraft]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({ threads: [pinnedDraft], refreshed: [], archived: [] });
    federationMock.remoteThreadSummaries.resolveWatchedThreads.mockReturnValueOnce([peerDraft, heldDraft]);
    federationMock.runtime.remoteNavigationQueryPage.mockClear();
    registerAppServerIpcHandlers();
    const identities = [
      { backend: "codex" as const, threadId: "local-draft" },
      { backend: "codex" as const, threadId: "peer-draft", ownerInstanceId: "peer-a" },
      { backend: "codex" as const, threadId: "held-draft", ownerInstanceId: "peer-b" },
      { backend: "codex" as const, threadId: "pinned-draft", ownerInstanceId: "peer-a" },
    ];
    const page = await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90204, once: vi.fn() } }, {
      protocol: 2, consumer, inventory: "viewer",
      query: { kind: "exact", identities, includeAncestry: true, resolveFromOwners: true },
    }) as import("@pwragent/shared/contracts/navigation").NavigationQueryPage;
    // A pinned draft already comes from the pins; only the others are watched.
    expect(federationMock.remoteThreadSummaries.resolveWatchedThreads).toHaveBeenLastCalledWith([peerRef, heldRef],
      { cacheOnly: consumer === "exact-link" });
    expect(federationMock.runtime.remoteNavigationQueryPage).not.toHaveBeenCalled();
    const byId = new Map(page.entries.map((entry) => [entry.row.id, entry]));
    expect([...byId.keys()].sort()).toEqual(["held-draft", "local-draft", "local-parent", "peer-draft", "pinned-draft"]);
    expect(byId.get("peer-draft")?.placement).toEqual({ kind: "child", parent: { backend: "codex", threadId: localParent.id } });
    expect(byId.get("peer-draft")?.row.pinnedRank).toBeUndefined();
    expect(byId.get("held-draft")?.row.federation?.peerStatus).toBe("disconnected");
  });

  it("resolves a selected peer draft's local project", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const ref = buildFederatedThreadRef({ backend: "codex", threadId: "peer-draft", instanceId: "peer-a" });
    const peerDraft: NavigationThreadSummary = { source: "codex", id: "peer-draft", title: "Peer draft", titleSource: "explicit",
      linkedDirectories: [{ path: "/peer/src/PwrAgent", label: "PwrAgent", kind: "local" }], inbox: { inInbox: false },
      federation: { ref, instanceLabel: "Peer A", peerStatus: "connected" } } as NavigationThreadSummary;
    listThreads.mockResolvedValueOnce([]);
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [], directories: [{ key: "directory:/local/PwrAgent",
      kind: "directory", label: "PwrAgent", path: "/local/PwrAgent", threadKeys: [], needsAttentionCount: 0 }] });
    readRemoteThreadPinNavigationRows.mockResolvedValueOnce([]);
    federationMock.remoteThreadSummaries.resolveWatchedThreads.mockReturnValueOnce([peerDraft]);
    registerAppServerIpcHandlers();
    const page = await navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90206, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "viewer",
      query: { kind: "exact", identities: [{ backend: "codex", threadId: "peer-draft", ownerInstanceId: "peer-a" }],
        includeAncestry: true, resolveFromOwners: true },
    }) as import("@pwragent/shared/contracts/navigation").NavigationQueryPage;
    expect(page.entries.map(({ row }) => row.id)).toEqual(["peer-draft"]);
    expect(page.selectionDirectory?.key).toBe("directory:/local/PwrAgent");
  });

  it("never sends an owner-resolved read to a remote owner", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    federationMock.runtime.remoteNavigationQueryPage.mockClear();
    registerAppServerIpcHandlers();
    await expect(navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90205, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", inventory: "owner", federationTarget: { scope: "remote", instanceId: "peer-a" },
      query: { kind: "exact", identities: [{ backend: "codex", threadId: "t1" }], resolveFromOwners: true },
    })).rejects.toThrow("Owner-resolved navigation is available only to this machine's viewer inventory.");
    expect(federationMock.runtime.remoteNavigationQueryPage).not.toHaveBeenCalled();
  });

  it.each(["FEDERATION_PEER_UNAVAILABLE", "navigation_busy"])("transports %s and unexpected failures through the Electron result", async (code) => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    registerAppServerIpcHandlers();
    const handler = navigationReadHandler("backend.getNavigationQueryPage")!;
    const event = { sender: { id: 90009, once: vi.fn() } };
    const request = { protocol: 2, consumer: "main-sidebar", federationTarget: { scope: "remote", instanceId: "offline-peer" },
      query: { kind: "directory-index" } };
    const offline = Object.assign(new Error("Federation peer offline-peer is not connected."), {
      code, instanceId: "offline-peer",
    });
    federationMock.runtime.remoteNavigationQueryPage.mockRejectedValueOnce(offline);
    await expect(handler(event, request)).rejects.toMatchObject({
      code: code === "navigation_busy" ? WireErrorCode.ERR_OVERLOADED_BUSY : WireErrorCode.ERR_PEER_OFFLINE,
      instanceId: offline.instanceId, message: offline.message,
    });
    federationMock.runtime.remoteNavigationQueryPage.mockRejectedValueOnce(new Error("Unexpected projection failure"));
    await expect(handler(event, request)).rejects.toThrow("Unexpected projection failure");
  });

  it("returns a Federation-wrapped owner read race without rejecting the Electron handler", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    registerAppServerIpcHandlers();
    const error = Object.assign(new Error("handler_failed: [navigation_busy] Navigation changed during its owner read. Refresh the retained range."), {
      code: "handler_failed",
    });
    federationMock.runtime.remoteNavigationQueryPage.mockRejectedValueOnce(error);
    await expect(navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90010, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", federationTarget: { scope: "remote", instanceId: "busy-peer" },
      query: { kind: "directory-index" },
    })).rejects.toMatchObject({ code: WireErrorCode.ERR_OVERLOADED_BUSY, message: error.message });
  });

  it("overlays only a bounded remote page's viewer directory preferences without accepting owner-only unchanged proof", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const federationTarget = { scope: "remote" as const, instanceId: "peer_v2_disclosure" };
    // This peer advertises the legacy complete-page acknowledgment only.
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(false);
    const directoryKey = "directory:/remote/project";
    readRemoteDirectoryOverlays.mockResolvedValueOnce({ [directoryKey]: { directoryKey, directoryThreadsCollapsed: true } });
    const counts = { total: 100, active: 0, unread: 0, review: 0 };
    const forgeAutomation = { ...DEFAULT_PROJECT_FORGE_AUTOMATION, paused: true, pausedAt: 7 };
    const directory = { key: directoryKey, kind: "directory", label: "Project", counts,
      pinnedRootCount: 0, unpinnedRootCount: 100, launchpadPresent: true, directoryThreadsCollapsed: false,
      forgeAutomation };
    federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({ protocol: 2, queryKey: "directories", generation: "g",
      ownerEpoch: "owner", countsRevision: "r", counts, coverage: { state: "complete" }, entries: [],
      directories: [directory], selectionDirectory: directory, complete: true });
    registerAppServerIpcHandlers();
    // The owner's directories arrive unchanged; this viewer's disclosure is in the block.
    const page = expandNavigationRemoteOwner(await navigationReadHandler("backend.getNavigationQueryPage")?.({ sender: { id: 90001, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", federationTarget, query: { kind: "directory-index" },
      completeBaselineRevision: "owner-only-revision",
    }) as NavigationQueryPage) as unknown as {
      directories: Array<{ directoryThreadsCollapsed: boolean; forgeAutomation?: unknown }>;
      selectionDirectory: { directoryThreadsCollapsed: boolean; forgeAutomation?: unknown };
    };
    expect(federationMock.runtime.remoteNavigationQueryPage).toHaveBeenLastCalledWith(federationTarget,
      expect.objectContaining({ completeBaselineRevision: undefined }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(readRemoteDirectoryOverlays).toHaveBeenLastCalledWith({ instanceId: federationTarget.instanceId, directoryKeys: [directoryKey] });
    expect(page.directories[0]?.directoryThreadsCollapsed).toBe(true);
    expect(page.selectionDirectory.directoryThreadsCollapsed).toBe(true);
    // The owner's Forge Automation reaches its window as the owner stored it.
    expect(page.directories[0]?.forgeAutomation).toEqual(forgeAutomation);
    expect(page.selectionDirectory.forgeAutomation).toEqual(forgeAutomation);
    expect(directory.directoryThreadsCollapsed).toBe(false);
    // The owner is unchanged while the viewer changes disclosure locally.
    readRemoteDirectoryOverlays.mockResolvedValueOnce({ [directoryKey]: { directoryKey, directoryThreadsCollapsed: false } });
    federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({ protocol: 2, queryKey: "directories", generation: "g",
      ownerEpoch: "owner", countsRevision: "r", counts, coverage: { state: "complete" }, entries: [], complete: true, unchanged: true });
    const refreshed = expandNavigationRemoteOwner(await navigationReadHandler("backend.getNavigationQueryPage")?.({ sender: { id: 90001, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", federationTarget, query: { kind: "directory-index" },
    }) as NavigationQueryPage) as unknown as typeof page;
    expect(federationMock.runtime.remoteNavigationQueryPage).toHaveBeenLastCalledWith(federationTarget,
      expect.objectContaining({ completeBaselineRevision: "r" }), expect.anything());
    expect(refreshed.directories[0]?.directoryThreadsCollapsed).toBe(false);
    expect(refreshed.selectionDirectory.directoryThreadsCollapsed).toBe(false);

  });

  it("refreshes viewer federation metadata when unchanged owner pages are expanded", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { stampRemoteNavigationQueryPage } = await import("../federation/federation-navigation-query");
    const target: FederationRemoteTarget = { scope: "remote", instanceId: "peer-metadata" };
    let metadata: { instanceLabel: string; capabilities: FederationCapability[];
      peerStatus: FederationPeerSummary["status"]; celestialIcon?: FederationPeerSummary["celestialIcon"] } = {
      instanceLabel: "Old label", capabilities: ["thread_navigation"], peerStatus: "connected", celestialIcon: "moon",
    };
    const stamp = (page: NavigationQueryPage) => stampRemoteNavigationQueryPage({ page, target, ...metadata });
    federationMock.runtime.remoteNavigationOwner.mockImplementation(() => ({ instanceId: target.instanceId, ...metadata }));
    const ownerPage: NavigationQueryPage = {
      protocol: 2, queryKey: "metadata", generation: "g", ownerEpoch: "owner", countsRevision: "stable",
      counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
      entries: [{ orderKey: "one", placement: { kind: "root" }, row: {
        id: "one", source: "codex", title: "One", titleSource: "explicit", linkedDirectories: [],
        ref: { backend: "codex", threadId: "one" }, inbox: { inInbox: false },
        rowRevision: "row-stable", ordinaryChildCount: 0, nativeSubAgentGroupPresent: false,
        queueCount: 0, queueState: "ready",
      } }],
    };
    const { FederationNavigationPageDeltas } = await import("../federation/federation-navigation-page-deltas");
    const deltas = new FederationNavigationPageDeltas();
    const connection = {};
    federationMock.runtime.remoteNavigationQueryPage.mockClear().mockImplementation(async (_target, request) =>
      deltas.encode("viewer", connection, request, ownerPage));
    registerAppServerIpcHandlers();
    const read = async () => navigationReadHandler("backend.getNavigationQueryPage")!({ sender: { id: 90205, once: vi.fn() } }, {
      protocol: 2, consumer: "main-sidebar", federationTarget: target, query: { kind: "lens", lens: "inbox" },
    }).then((page) => expandNavigationRemoteOwner(page as NavigationQueryPage));
    const first = await read();
    // The window gets the owner's rows and one block, and fills the rows in.
    expect({ ...first, remoteOwner: undefined }).toEqual({ ...stamp(ownerPage), remoteOwner: undefined });
    expect(first.entries[0]?.row.federation).toMatchObject(metadata);
    metadata = { instanceLabel: "Renamed peer", capabilities: ["thread_navigation", "turn_control"],
      peerStatus: "connected", celestialIcon: "black-hole" };
    const granted = await read();
    expect(granted.entries[0]?.row.federation).toMatchObject(metadata);
    metadata = { instanceLabel: "Renamed again", capabilities: [], peerStatus: "disconnected" };
    const revoked = await read();
    expect(revoked.entries[0]?.row.federation).toMatchObject(metadata);
    expect(revoked.entries[0]?.row.federation?.celestialIcon).toBeUndefined();
    expect(first.entries[0]?.row.federation?.instanceLabel).toBe("Old label");
    expect(federationMock.runtime.remoteNavigationQueryPage).toHaveBeenCalledTimes(3);
    for (const call of federationMock.runtime.remoteNavigationQueryPage.mock.calls.slice(1)) {
      expect(call[1].ownerPageBase).toEqual(expect.any(String));
      expect(call[1].ownerPageBase).not.toBe("");
    }
    expect(granted).not.toHaveProperty("ownerPagePatch");
    expect(revoked).not.toHaveProperty("ownerPagePatch");
  });

  it("shares exact owner reads across native windows and aborts only after the last window releases", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { NAVIGATION_QUERY_RELEASE_CHANNEL } = await import("../../shared/ipc");
    let finish!: (value: unknown) => void;
    federationMock.runtime.remoteNavigationSelectedDetail.mockReset().mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    registerAppServerIpcHandlers();
    const a = { sender: { id: 90011, once: vi.fn() } };
    const b = { sender: { id: 90012, once: vi.fn() } };
    const request = { protocol: 2, federationTarget: { scope: "remote", instanceId: "exact-owner" },
      ref: { backend: "codex", threadId: "same", ownerInstanceId: "exact-owner" } };
    const first = navigationReadHandler("backend.getNavigationSelectedDetail")!(a, request, "detail");
    const second = navigationReadHandler("backend.getNavigationSelectedDetail")!(b, request, "detail");
    const settled = Promise.allSettled([first, second]);
    expect(federationMock.runtime.remoteNavigationSelectedDetail).toHaveBeenCalledTimes(1);
    const options = federationMock.runtime.remoteNavigationSelectedDetail.mock.calls[0]![2] as { signal: AbortSignal; deadlineAt: number };
    expect(options.deadlineAt).toBeGreaterThan(Date.now());
    await handlers.get(NAVIGATION_QUERY_RELEASE_CHANNEL)!(a, "detail");
    expect(options.signal.aborted).toBe(false);
    const onDestroyed = b.sender.once.mock.calls.find(([name]) => name === "destroyed")?.[1] as () => void;
    onDestroyed();
    expect(options.signal.aborted).toBe(true);
    expect(await settled).toEqual([
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: WireErrorCode.ERR_OVERLOADED_BUSY }) }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: WireErrorCode.ERR_OVERLOADED_BUSY }) }),
    ]);
    finish({ protocol: 2, ref: request.ref, revision: "late", readiness: "ready", identity: "unresolved" });
  });

  it.each(["detail", "queue"])("quietly cancels a Star Map %s waiting for owner read capacity", async (kind) => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { NAVIGATION_QUERY_RELEASE_CHANNEL } = await import("../../shared/ipc");
    const finish: Array<() => void> = [];
    federationMock.runtime.remoteNavigationSelectedDetail.mockReset().mockImplementation((_target, request) =>
      new Promise((resolve) => finish.push(() => resolve({ protocol: 2, ref: request.ref,
        revision: "ready", readiness: "ready", identity: "unresolved" }))));
    federationMock.runtime.remoteNavigationQueueProjection.mockClear();
    registerAppServerIpcHandlers();
    const event = { sender: { id: kind === "detail" ? 90013 : 90014, once: vi.fn() } };
    const request = { protocol: 2, federationTarget: { scope: "remote", instanceId: "busy-map-owner" },
      ref: { backend: "codex", threadId: "waiting" } };
    const detail = navigationReadHandler("backend.getNavigationSelectedDetail")!;
    const release = handlers.get(NAVIGATION_QUERY_RELEASE_CHANNEL)!;
    const active = Array.from({ length: 8 }, (_, index) => detail(event,
      { ...request, ref: { ...request.ref, threadId: `active-${index}` } }, `active-${index}`));
    const handler = navigationReadHandler(kind === "detail" ? "backend.getNavigationSelectedDetail" : "backend.getNavigationQueueProjection")!;
    const waiting = handler(event, request, "unmounted-card");
    const settled = Promise.allSettled([waiting]);
    await release(event, "unmounted-card");
    const [result] = await settled;
    expect(federationMock.runtime.remoteNavigationSelectedDetail).toHaveBeenCalledTimes(8);
    expect(federationMock.runtime.remoteNavigationQueueProjection).not.toHaveBeenCalled();
    for (const done of finish) done();
    await Promise.all(active);
    for (let index = 0; index < 8; index += 1) await release(event, `active-${index}`);
    expect(result).toMatchObject({ status: "rejected", reason: { code: WireErrorCode.ERR_OVERLOADED_BUSY } });
  });

  it("overlays viewer-owned directory disclosure state on remote snapshots", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer_navigation_preferences",
    };
    const directoryKey = "directory:/Users/remote/repos/PwrAgent";
    readRemoteDirectoryOverlays.mockResolvedValueOnce({
      [directoryKey]: {
        directoryKey,
        directoryThreadsCollapsed: true,
      },
    });
    federationMock.runtime.remoteNavigationSnapshot.mockResolvedValueOnce({
      backend: "all",
      fetchedAt: 1_000,
      federationTarget,
      unchanged: true,
      threads: [],
      inboxThreadKeys: [],
      directories: [{
        key: directoryKey,
        kind: "directory",
        label: "PwrAgent",
        path: "/Users/remote/repos/PwrAgent",
        threadKeys: [],
        needsAttentionCount: 0,
        directoryThreadsCollapsed: false,
        forgeAutomation: { ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixCiFailures: false },
      }],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });

    registerAppServerIpcHandlers();
    const snapshot = await readLegacyOwnerMaterialization?.({}, {
      federationTarget,
    }) as {
      unchanged: boolean;
      directories: Array<{ directoryThreadsCollapsed?: boolean; forgeAutomation?: unknown }>;
    };

    expect(readRemoteDirectoryOverlays).toHaveBeenCalledWith({
      instanceId: federationTarget.instanceId,
    });
    expect(snapshot.directories[0]?.directoryThreadsCollapsed).toBe(true);
    expect(snapshot.directories[0]?.forgeAutomation)
      .toEqual({ ...DEFAULT_PROJECT_FORGE_AUTOMATION, autoFixCiFailures: false });
    expect(snapshot.unchanged).toBe(false);
  });

  it("stores a remote directory disclosure on the viewer without publishing it", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer_navigation_preferences",
    };
    const directoryKey = "directory:/Users/remote/repos/PwrAgent";

    registerAppServerIpcHandlers();
    const response = await handlers.get(
      NAVIGATION_SET_DIRECTORY_THREADS_COLLAPSED_CHANNEL,
    )?.({}, {
      directoryKey,
      collapsed: true,
      federationTarget,
    });

    expect(setRemoteDirectoryThreadsCollapsedOverlay).toHaveBeenCalledWith({
      instanceId: federationTarget.instanceId,
      directoryKey,
      collapsed: true,
    });
    expect(setDirectoryThreadsCollapsedOverlay).not.toHaveBeenCalled();
    expect(publishLocalEvent).not.toHaveBeenCalled();
    expect(response).toEqual({ directoryKey, collapsed: true });
  });

  it("keeps unexpected remote navigation failures actionable", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    federationMock.runtime.remoteNavigationSnapshot.mockRejectedValueOnce(
      new Error("invalid remote navigation payload"),
    );

    registerAppServerIpcHandlers();

    await expect(readLegacyOwnerMaterialization?.({}, {
      federationTarget: {
        scope: "remote",
        instanceId: "peer_navigation_broken",
      },
    })).rejects.toThrow("invalid remote navigation payload");
  });

  it("reads messaging bindings once for the whole navigation snapshot", async () => {
    const messagingStoreModule = await import("../messaging/desktop-messaging-store");
    const binding = (id: string, backend: string | undefined, createdAt: number) => ({
      id, backend, threadId: "thread-1", authorizedActorIds: [], createdAt, updatedAt: 10 - createdAt,
      channel: { channel: "telegram", conversation: { kind: "topic", id: `${id}:topic`, title: id } },
    });
    const store = {
      // The store lists by updated_at DESC; chips stay in creation order.
      findActiveBindings: vi.fn(async () => [
        binding("grok-binding", "acp:grok", 3),
        binding("legacy-binding", undefined, 2),
        binding("codex-binding", "codex", 1),
      ]),
      findActiveBindingsForThread: vi.fn(async () => []),
    };
    messagingStoreModule.setDesktopMessagingStoreForTests(
      store as unknown as Parameters<typeof messagingStoreModule.setDesktopMessagingStoreForTests>[0],
    );
    try {
      registerAppServerIpcHandlers();
      await readLegacyOwnerMaterialization?.({}, {} satisfies GetNavigationSnapshotRequest);

      expect(store.findActiveBindings).toHaveBeenCalledTimes(1);
      expect(store.findActiveBindingsForThread).not.toHaveBeenCalled();
      const chipIds = (bindings: Array<{ bindingId: string }> | undefined) =>
        bindings?.map((chip) => chip.bindingId);
      const { messagingBindingsByThreadKey } = reconcileNavigationSnapshot.mock.lastCall![0] as {
        messagingBindingsByThreadKey: Record<string, Array<{ bindingId: string }>>;
      };
      // Both threads share an id. A binding with no backend belongs to each.
      expect(chipIds(messagingBindingsByThreadKey["codex:thread-1"]))
        .toEqual(["codex-binding", "legacy-binding"]);
      expect(chipIds(messagingBindingsByThreadKey["acp:grok:thread-1"]))
        .toEqual(["legacy-binding", "grok-binding"]);
    } finally {
      messagingStoreModule.resetDesktopMessagingStoreForTests();
    }
  });

  it("aggregates navigation snapshots across backends by default", async () => {
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "checking" });

    registerAppServerIpcHandlers();

    const response = await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    );

    expect(listThreads).toHaveBeenCalledWith({
      backend: undefined,
      callerReason: "navigation-snapshot",
      filter: undefined,
      forceRefresh: undefined,
    });
    expect(reconcileNavigationSnapshot).toHaveBeenCalledWith({
      backend: "all",
      fetchedAt: expect.any(Number),
      messagingBindingsByThreadKey: undefined,
      queuedExecutionModesByThreadKey: {},
      queuedTurnsByThreadKey: {},
      threads: [
        expect.objectContaining({ source: "codex", id: "thread-1" }),
        expect.objectContaining({ source: "acp:grok", id: "thread-1" }),
      ],
      workspaceRoots: [
        path.join(PWRAGENT_ROOT, "profiles", "default", "projects"),
        path.join(PWRAGENT_ROOT, "projects"),
        path.join(os.homedir(), ".pwragnt", "projects"),
      ],
    });
    expect(rememberCompleteNavigationSnapshot).toHaveBeenCalledWith(response);
    expect(response).toEqual({
      backend: "all",
      fetchedAt: 1234,
      unchanged: false,
      threads: [
        expect.objectContaining({ source: "codex", id: "thread-1" }),
        expect.objectContaining({ source: "acp:grok", id: "thread-1" }),
      ],
      inboxThreadKeys: ["acp:grok:thread-1"],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory",
          label: "app",
          path: "/repo/app",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 1,
          latestUpdatedAt: 2000,
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      providerRefresh: { state: "checking" },
    });
  });

  it("merges pinned remote threads into the main-window navigation snapshot", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-1",
    });
    const pin = {
      ref,
      addedAt: 1_000,
      instanceLabel: "Laptop",
    };
    const remoteRow = {
      source: "codex" as const,
      id: "remote-1",
      title: "Remote fix",
      titleSource: "derived" as const,
      // Pinned on the OWNER's list; must not leak into the viewer's
      // pinned section or wire the pin chip to an owner-side unpin.
      pinnedRank: "1024",
      // Peer path differs from any local checkout; consolidation into the
      // local project group matches by label / path basename.
      linkedDirectories: [
        {
          id: "dir-remote",
          label: "app",
          path: "/peer/dev/app",
          kind: "local" as const,
        },
      ],
      inbox: { inInbox: true, reason: "updated-since-seen" as const },
      updatedAt: 9_000,
      federation: {
        ref,
        instanceLabel: "Laptop",
        peerStatus: "connected" as const,
        capabilities: [],
      },
    };
    listRemoteThreadPins.mockResolvedValueOnce([pin]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [remoteRow],
      refreshed: [{ ref, summary: remoteRow, instanceLabel: "Laptop" }],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as {
      threads: Array<{ id: string }>;
      inboxThreadKeys: string[];
      unchanged: boolean;
      directories: Array<{
        key: string;
        threadKeys: string[];
        needsAttentionCount: number;
      }>;
    };

    expect(
      federationMock.remoteThreadSummaries.resolvePinnedThreads,
    ).toHaveBeenCalledWith([pin]);
    expect(updateRemoteThreadPinSnapshots).toHaveBeenCalledWith([
      { ref, summary: remoteRow, instanceLabel: "Laptop" },
    ]);
    expect(response.threads).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "remote-1" })]),
    );
    const mergedRemoteRow = response.threads.find(
      (thread) => thread.id === "remote-1",
    ) as { pinnedRank?: string } | undefined;
    expect(mergedRemoteRow?.pinnedRank).toBeUndefined();
    // Unified inbox ranking over local + remote rows: the fresher remote
    // unread (updatedAt 9000) outranks the stale local unread (1000)
    // instead of always trailing every local key.
    expect(response.inboxThreadKeys).toEqual([
      "codex:remote-1",
      "acp:grok:thread-1",
    ]);
    // A newly appearing remote row must defeat the unchanged optimization.
    expect(response.unchanged).toBe(false);
    // Consolidated into the matching LOCAL project group (label "app"), so
    // the Directories lens shows it and the breadcrumb resolves the project.
    const appDirectory = response.directories.find(
      (directory) => directory.key === "directory:/repo/app",
    );
    expect(appDirectory?.threadKeys).toContain(
      "remote:peer-laptop:codex:remote-1",
    );
    // The unread remote row bumps the group's "N to review" badge past the
    // reconcile-computed local count.
    expect(appDirectory?.needsAttentionCount).toBe(2);
    expect(rememberCompleteNavigationSnapshot).toHaveBeenCalledWith(response);
  });

  it("shows an unconfigured project for a mounted remote thread until Add Directory matches it", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-grok-build",
    });
    const pin = { ref, addedAt: 1_000, instanceLabel: "Laptop" };
    const remoteRow = {
      source: "codex" as const,
      id: "remote-grok-build",
      title: "grok-build fork and ACP review",
      titleSource: "explicit" as const,
      projectKey: "/peer/.codex/worktrees/abc/grok-build",
      linkedDirectories: [
        {
          id: "/peer/repos/grok-build",
          label: "grok-build",
          path: "/peer/repos/grok-build",
          worktreePath: "/peer/.codex/worktrees/abc/grok-build",
          kind: "worktree" as const,
        },
        {
          id: "/peer/repos/PwrAgent",
          label: "PwrAgent",
          path: "/peer/repos/PwrAgent",
          kind: "local" as const,
        },
      ],
      inbox: { inInbox: true, reason: "updated-since-seen" as const },
      federation: {
        ref,
        instanceLabel: "Laptop",
        peerStatus: "connected" as const,
        capabilities: [],
      },
    };
    const localSnapshot = (directories: Array<{
      key: string;
      kind: "directory";
      label: string;
      path: string;
      threadKeys: string[];
      needsAttentionCount: number;
      latestUpdatedAt: number;
    }>) => ({
      backend: "all" as const,
      fetchedAt: 1_234,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories,
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    });
    reconcileNavigationSnapshot
      .mockResolvedValueOnce(localSnapshot([]))
      .mockResolvedValueOnce(localSnapshot([
        {
          key: "directory:/viewer/repos/grok-build",
          kind: "directory" as const,
          label: "grok-build",
          path: "/viewer/repos/grok-build",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2_000,
        },
      ]));
    listRemoteThreadPins.mockResolvedValue([pin]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValue({
      threads: [remoteRow],
      refreshed: [],
      archived: [],
    });
    registerAppServerIpcHandlers();

    const first = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as { directories: Array<{
      key: string;
      label: string;
      localAvailability?: string;
      threadKeys: string[];
      needsAttentionCount: number;
    }> };
    expect(first.directories).toContainEqual({
      key: "unconfigured-directory:grok-build",
      kind: "directory",
      label: "grok-build",
      localAvailability: "unconfigured",
      threadKeys: ["remote:peer-laptop:codex:remote-grok-build"],
      needsAttentionCount: 1,
    });

    // Registering the same project locally gives the next snapshot a real
    // directory row. The mounted thread converges into it by project identity;
    // the temporary owner-path-free placeholder does not survive beside it.
    const second = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as typeof first;
    expect(second.directories).toContainEqual(expect.objectContaining({
      key: "directory:/viewer/repos/grok-build",
      label: "grok-build",
      threadKeys: ["remote:peer-laptop:codex:remote-grok-build"],
    }));
    expect(second.directories).not.toContainEqual(expect.objectContaining({
      localAvailability: "unconfigured",
    }));
  });

  it("marks a pinned remote snapshot changed when only reactions change", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-reactions",
    });
    const pin = { ref, addedAt: 1_000, instanceLabel: "Laptop" };
    const localSnapshot = (unchanged: boolean) => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged,
      threads: [],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    });
    const remoteRow = (reactions: string[]) => ({
      source: "codex" as const,
      id: "remote-reactions",
      title: "Remote reactions",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      reactions,
      federation: {
        ref,
        instanceLabel: "Laptop",
        peerStatus: "connected" as const,
        capabilities: [],
      },
    });
    reconcileNavigationSnapshot
      .mockResolvedValueOnce(localSnapshot(false))
      .mockResolvedValueOnce(localSnapshot(true));
    listRemoteThreadPins
      .mockResolvedValueOnce([pin])
      .mockResolvedValueOnce([pin]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads
      .mockResolvedValueOnce({
        threads: [remoteRow(["✋"])],
        refreshed: [],
        archived: [],
      })
      .mockResolvedValueOnce({
        threads: [remoteRow(["✋", "👀"])],
        refreshed: [],
        archived: [],
      });
    registerAppServerIpcHandlers();

    const first = await readLegacyOwnerMaterialization?.({}, {});
    const second = await readLegacyOwnerMaterialization?.({}, {});

    expect(first).toMatchObject({ unchanged: false });
    expect(second).toMatchObject({
      unchanged: false,
      threads: [expect.objectContaining({ reactions: ["✋", "👀"] })],
    });
  });

  it("rejects both retired snapshot wire formats before reading owner data", async () => {
    const { NAVIGATION_SNAPSHOT_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const handler = handlers.get(NAVIGATION_SNAPSHOT_CHANNEL);
    await expect(handler?.({}, {})).rejects.toThrow("navigation query protocol 2");
    await expect(handler?.({}, { transport: { protocol: 1 } })).rejects.toThrow("navigation query protocol 2");
    expect(listThreads).not.toHaveBeenCalled();
    expect(reconcileNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("removes a viewer-side remote pin when the owner proves it is archived", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-archived",
    });
    const pin = { ref, addedAt: 1_000, instanceLabel: "Laptop", mountToken: "A1" };
    removeRemoteThreadPinStore.mockClear();
    listRemoteThreadPins.mockResolvedValueOnce([pin]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [],
      refreshed: [],
      archived: [ref],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as { threads: Array<{ id: string }> };

    expect(removeRemoteThreadPinStore).toHaveBeenCalledWith({ ref, mountToken: pin.mountToken });
    expect(response.threads).not.toContainEqual(
      expect.objectContaining({ id: "remote-archived" }),
    );
  });

  it("groups a multi-directory remote thread into exactly one local project", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    // Two local project groups; "agent-kit" sorts before "PwrAgent", which is
    // what made the duplicated row "jump" groups on selection.
    reconcileNavigationSnapshot.mockImplementationOnce(async (params: unknown) => ({
      backend: (params as { backend: "all" | "codex" | "acp:grok" }).backend,
      fetchedAt: 1234,
      unchanged: false,
      threads: (params as { threads: object[] }).threads.map((thread) => ({
        inbox: { inInbox: false },
        ...thread,
      })),
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repo/agent-kit",
          kind: "directory" as const,
          label: "agent-kit",
          path: "/repo/agent-kit",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2000,
        },
        {
          key: "directory:/repo/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/repo/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2000,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-multi",
    });
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref, addedAt: 1_000, instanceLabel: "Laptop" },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [
        {
          source: "codex" as const,
          id: "remote-multi",
          title: "MCP registration",
          titleSource: "derived" as const,
          // Home directory on the owner is the first linked project; only a
          // tool-managed worktree folder ranks last. A `worktree` link's path
          // is its repo checkout, so PwrAgent wins over the later plain
          // agent-kit folder. The extra links must not duplicate the row into
          // other local groups — one row per thread, like local threads.
          linkedDirectories: [
            {
              id: "dir-a",
              label: "PwrAgent",
              path: "/peer/dev/PwrAgent",
              kind: "worktree" as const,
              worktreePath: "/peer/.pwragent/worktrees/x/PwrAgent",
            },
            {
              id: "dir-b",
              label: "agent-kit",
              path: "/peer/dev/agent-kit",
              kind: "local" as const,
            },
          ],
          inbox: { inInbox: false },
          federation: {
            ref,
            instanceLabel: "Laptop",
            peerStatus: "connected" as const,
            capabilities: [],
          },
        },
      ],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as {
      directories: Array<{ key: string; threadKeys: string[] }>;
    };

    const byKey = new Map(
      response.directories.map((directory) => [directory.key, directory]),
    );
    expect(byKey.get("directory:/repo/PwrAgent")?.threadKeys).toContain(
      "remote:peer-laptop:codex:remote-multi",
    );
    expect(byKey.get("directory:/repo/agent-kit")?.threadKeys).not.toContain(
      "remote:peer-laptop:codex:remote-multi",
    );
  });

  it("keeps a pinned remote thread in its owner's primary project", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    reconcileNavigationSnapshot.mockImplementationOnce(async (params: unknown) => ({
      backend: (params as { backend: "all" | "codex" | "acp:grok" }).backend,
      fetchedAt: 1234,
      unchanged: false,
      threads: (params as { threads: object[] }).threads.map((thread) => ({
        inbox: { inInbox: false },
        ...thread,
      })),
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repo/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/repo/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2000,
        },
        {
          key: "directory:/repo/PwrSuiteLab",
          kind: "directory" as const,
          label: "PwrSuiteLab",
          path: "/repo/PwrSuiteLab",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2000,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-primary-project",
    });
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref, addedAt: 1_000, instanceLabel: "Laptop" },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [
        {
          source: "codex" as const,
          id: "remote-primary-project",
          title: "Review #1317: bind remote threads",
          titleSource: "explicit" as const,
          // This is the owner's authoritative project. The PwrSuiteLab link
          // was added later by a composer @-reference and must not re-home
          // the pinned row in this viewer's Directories lens.
          projectKey: "C:\\peer\\.codex\\worktrees\\federated-bind\\PwrAgent",
          linkedDirectories: [
            {
              id: "pwragent",
              label: "PwrAgent",
              path: "/peer/pwrdrvr/PwrAgent",
              worktreePath: "C:/peer/.codex/worktrees/federated-bind/PwrAgent",
              kind: "worktree" as const,
            },
            {
              id: "pwrsuitelab",
              label: "PwrSuiteLab",
              path: "/peer/pwrdrvr/PwrSuiteLab",
              kind: "local" as const,
            },
          ],
          inbox: { inInbox: false },
          federation: {
            ref,
            instanceLabel: "Laptop",
            peerStatus: "connected" as const,
            capabilities: [],
          },
        },
      ],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as {
      directories: Array<{ key: string; threadKeys: string[] }>;
    };

    const byKey = new Map(
      response.directories.map((directory) => [directory.key, directory]),
    );
    expect(byKey.get("directory:/repo/PwrAgent")?.threadKeys).toContain(
      "remote:peer-laptop:codex:remote-primary-project",
    );
    expect(byKey.get("directory:/repo/PwrSuiteLab")?.threadKeys).not.toContain(
      "remote:peer-laptop:codex:remote-primary-project",
    );
  });

  it("keeps a partial remote pin summary ungrouped", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-partial-summary",
    });
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref, addedAt: 1_000, instanceLabel: "Laptop" },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      // Cached pin payloads are untrusted JSON. A partial record must stay
      // visible in Updated / Created rather than throwing during projection.
      threads: [{
        source: "codex" as const,
        id: "remote-partial-summary",
        title: "Partial remote summary",
        titleSource: "explicit" as const,
        projectKey: "/peer/.codex/worktrees/partial/PwrAgent",
        inbox: { inInbox: false },
        federation: {
          ref,
          instanceLabel: "Laptop",
          peerStatus: "disconnected" as const,
          capabilities: [],
        },
      }],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as { threads: Array<{ id: string }> };

    expect(response.threads).toContainEqual(
      expect.objectContaining({ id: "remote-partial-summary" }),
    );
  });

  it("stamps the viewer-owned local rank onto merged remote rows", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-ranked",
    });
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref, addedAt: 1_000, instanceLabel: "Laptop", localPinnedRank: "3072" },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [
        {
          source: "codex" as const,
          id: "remote-ranked",
          title: "Ranked remote",
          titleSource: "derived" as const,
          // Owner-side rank must still be discarded; the VIEWER rank wins.
          pinnedRank: "9999",
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref,
            instanceLabel: "Laptop",
            peerStatus: "connected" as const,
            capabilities: [],
          },
        },
      ],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as { threads: Array<{ id: string; pinnedRank?: string }> };

    const row = response.threads.find((thread) => thread.id === "remote-ranked");
    expect(row?.pinnedRank).toBe("3072");
  });

  it("keeps viewer pin ranks separate across colliding remote owners", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
    const firstRef = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-first",
      threadId: "shared-thread",
    });
    const secondRef = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-second",
      threadId: "shared-thread",
    });
    listRemoteThreadPins.mockResolvedValueOnce([
      {
        ref: firstRef,
        addedAt: 1_000,
        instanceLabel: "First",
        localPinnedRank: "1024",
      },
      {
        ref: secondRef,
        addedAt: 2_000,
        instanceLabel: "Second",
        localPinnedRank: "2048",
      },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [
        {
          source: "codex" as const,
          id: "shared-thread",
          title: "First owner",
          titleSource: "derived" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref: firstRef,
            instanceLabel: "First",
            peerStatus: "connected" as const,
            capabilities: [],
          },
        },
        {
          source: "codex" as const,
          id: "shared-thread",
          title: "Second owner",
          titleSource: "derived" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref: secondRef,
            instanceLabel: "Second",
            peerStatus: "connected" as const,
            capabilities: [],
          },
        },
      ],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();
    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as {
      threads: Array<{
        federation?: { ref: { target: { instanceId?: string } } };
        pinnedRank?: string;
      }>;
    };

    expect(response.threads
      .filter((thread) => thread.federation)
      .map((thread) => ({
        instanceId: thread.federation?.ref.target.instanceId,
        pinnedRank: thread.pinnedRank,
      }))).toEqual([
      { instanceId: "peer-first", pinnedRank: "1024" },
      { instanceId: "peer-second", pinnedRank: "2048" },
    ]);
  });

  it("routes pin reorders per key: viewer rank for remote pins, overlay for local", async () => {
    const { NAVIGATION_REORDER_THREAD_PINS_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const remoteRef = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-pin",
    });
    reorderThreadPinsStore.mockClear();
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref: remoteRef, addedAt: 1_000, instanceLabel: "Laptop" },
    ]);

    registerAppServerIpcHandlers();

    const response = (await handlers.get(NAVIGATION_REORDER_THREAD_PINS_CHANNEL)?.(
      {},
      {
        threadKeys: [
          "remote:peer-laptop:codex:remote-pin",
          "codex:local-pin",
        ],
      },
    )) as { pinnedRanks: Record<string, string> };

    // The store gets the FULL order plus the remote-key routing map so both
    // kinds interleave in one atomic write.
    expect(reorderThreadPinsStore).toHaveBeenCalledWith({
      threadKeys: [
        "remote:peer-laptop:codex:remote-pin",
        "codex:local-pin",
      ],
      remoteRefsByKey: {
        "remote:peer-laptop:codex:remote-pin": remoteRef,
      },
    });
    expect(response.pinnedRanks).toEqual({
      "remote:peer-laptop:codex:remote-pin": "1024",
      "codex:local-pin": "2048",
    });
  });

  it("auto-ranks a remote pin whose home directory group is collapsed", async () => {
    const { NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-hidden",
    });
    setRemoteThreadLocalPin.mockClear();
    // The visibility check reads the CACHED directory summaries from the
    // last snapshot build (never a fresh snapshot) — warm the cache with a
    // snapshot whose "app" group reports Unpinned collapsed.
    reconcileNavigationSnapshot.mockImplementationOnce(async (params: unknown) => ({
      backend: (params as { backend: "all" | "codex" | "acp:grok" }).backend,
      fetchedAt: 1234,
      unchanged: false,
      threads: (params as { threads: unknown[] }).threads,
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2000,
          directoryThreadsCollapsed: true,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    registerAppServerIpcHandlers();
    await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    );

    // The pinned section is in use locally, and the freshly added pin's
    // payload carries the home-directory link.
    listPinnedThreadOverlayRanks.mockResolvedValueOnce([{ pinnedRank: "0" }]);
    listRemoteThreadPins.mockResolvedValueOnce([
      {
        ref,
        addedAt: 1_000,
        instanceLabel: "Laptop",
        summary: {
          source: "codex" as const,
          id: "remote-hidden",
          title: "Hidden remote",
          titleSource: "derived" as const,
          linkedDirectories: [
            {
              id: "dir-app",
              label: "app",
              path: "/peer/dev/app",
              kind: "local" as const,
            },
          ],
          inbox: { inInbox: false },
        },
      },
    ]);

    await handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
      ref,
      instanceLabel: "Laptop",
      summary: {
        source: "codex" as const,
        id: "remote-hidden",
        title: "Hidden remote",
        titleSource: "derived" as const,
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
    });

    expect(setRemoteThreadLocalPin).toHaveBeenCalledTimes(1);
    expect(setRemoteThreadLocalPin.mock.calls[0][0]).toMatchObject({ ref });
    expect(
      typeof (setRemoteThreadLocalPin.mock.calls[0][0] as { pinnedRank?: string })
        .pinnedRank,
    ).toBe("string");
  });

  it.each([false, true])("publishes one remote sub-thread mount with companion auto-rank %s", async (autoRank) => {
    const { NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const parentRef = buildFederatedThreadRef({ backend: "codex", instanceId: "peer-parent", threadId: "parent-1" });
    const parentSummary = {
      ref: { backend: "codex", threadId: "parent-1", ownerInstanceId: "peer-parent" },
      rowRevision: "parent-revision",
      source: "codex" as const,
      id: "parent-1",
      title: "MCP registration",
      titleSource: "explicit" as const,
      linkedDirectories: [{ id: "dir-app", kind: "local" as const, label: "app", path: "/peer/app" }],
      inbox: { inInbox: false },
    };
    registerAppServerIpcHandlers();
    if (autoRank) {
      reconcileNavigationSnapshot.mockImplementationOnce(async (params: unknown) => ({
        backend: "all", fetchedAt: 1234, unchanged: false,
        threads: (params as { threads: unknown[] }).threads, inboxThreadKeys: [],
        directories: [{ key: "directory:/repo/app", kind: "directory", label: "app", path: "/repo/app",
          threadKeys: [], needsAttentionCount: 0, latestUpdatedAt: 2000, directoryThreadsCollapsed: true }],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      }));
      await readLegacyOwnerMaterialization?.({}, {} satisfies GetNavigationSnapshotRequest);
      listPinnedThreadOverlayRanks.mockResolvedValueOnce([{ pinnedRank: "0" }]);
      listRemoteThreadPins.mockResolvedValueOnce([{ ref: parentRef, addedAt: 1_000, instanceLabel: "Parent peer", summary: parentSummary }]);
    }
    addRemoteThreadPinStore.mockClear();
    publishLocalEvent.mockClear();
    listThreads.mockClear();
    setRemoteThreadLocalPin.mockClear();
    federationMock.runtime.remoteNavigationQueryPage.mockClear();
    hasRemoteThreadPin.mockClear();
    hasRemoteThreadPin.mockResolvedValueOnce(false);
    federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({
      protocol: 2, queryKey: "parent-exact", generation: "g", ownerEpoch: "owner", countsRevision: "r",
      counts: { total: 1, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true,
      entries: [{ row: parentSummary, orderKey: "0", placement: { kind: "root" } }],
    });

    const childRef = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "child-1",
    });
    const reply = await handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
      ref: childRef,
      instanceLabel: "Laptop",
      summary: {
        source: "codex" as const,
        id: "child-1",
        title: "Fix PwrSnap controls",
        titleSource: "explicit" as const,
        parentThreadId: "parent-1",
        parentThreadInstanceId: "peer-parent",
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
    });

    expect(addRemoteThreadPinStore).toHaveBeenCalledTimes(2);
    expect(addRemoteThreadPinStore.mock.calls[0][0]).toMatchObject({
      ref: childRef,
      pinnedVia: "explicit",
    });
    expect(addRemoteThreadPinStore.mock.calls[1][0]).toMatchObject({
      ref: parentRef,
      summary: parentSummary,
      pinnedVia: "companion",
    });
    expect(
      federationMock.runtime.remoteNavigationQueryPage,
    ).toHaveBeenLastCalledWith({ scope: "remote", instanceId: "peer-parent" }, expect.objectContaining({
      protocol: 2, consumer: "remote-window", inventory: "owner", pageSize: 1,
      query: { kind: "exact", identities: [{ backend: "codex", threadId: "parent-1", ownerInstanceId: "peer-parent" }], includeAncestry: false },
    }), expect.objectContaining({ signal: expect.any(AbortSignal), deadlineAt: expect.any(Number) }));
    expect(federationMock.remoteThreadSummaries.threadFromPeer).not.toHaveBeenCalled();
    expect(federationMock.runtime.remoteNavigationQueryPage).toHaveBeenCalledTimes(1);
    expect(listThreads).not.toHaveBeenCalled();
    // The explicit mount and companion form one membership publication. A
    // viewer consuming the first notice must be able to see both writes.
    const pinNotices = publishLocalEvent.mock.calls.flatMap(([event]) => {
      const notice = (event as AgentEvent | undefined)?.notification;
      return notice?.method === "navigation/remoteThreadPins/changed" ? [notice.params] : [];
    });
    expect(pinNotices).toHaveLength(1);
    expect(reply).toMatchObject({ publication: pinNotices[0] });
    expect(pinNotices[0]).toMatchObject({ publicationId: expect.any(String), ...(autoRank ? {
      instanceId: "peer-parent", threadId: "parent-1", anchorChanges: [parentSummary.ref,
        { backend: "codex", ownerInstanceId: "peer-laptop", threadId: "child-1" }],
    } : { instanceId: "peer-laptop", threadId: "child-1" }) });
    expect(setRemoteThreadLocalPin).toHaveBeenCalledTimes(autoRank ? 1 : 0);
  });

  it("does not companion-pin an already-pinned or unreachable parent", async () => {
    const { NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    registerAppServerIpcHandlers();
    const handler = handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL);
    const childRequest = (threadId: string) => ({
      ref: buildFederatedThreadRef({
        backend: "codex" as const,
        instanceId: "peer-laptop",
        threadId,
      }),
      instanceLabel: "Laptop",
      summary: {
        source: "codex" as const,
        id: threadId,
        title: "Child",
        titleSource: "explicit" as const,
        parentThreadId: "parent-1",
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
    });

    // Parent already pinned (e.g. explicitly, earlier): keep that pin as-is.
    addRemoteThreadPinStore.mockClear();
    hasRemoteThreadPin.mockResolvedValueOnce(true);
    await handler?.({}, childRequest("child-1"));
    expect(addRemoteThreadPinStore).toHaveBeenCalledTimes(1);

    // Parent missing from the exact owner query (archived / peer gone): no
    // phantom row.
    addRemoteThreadPinStore.mockClear();
    hasRemoteThreadPin.mockResolvedValueOnce(false);
    federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({
      protocol: 2, queryKey: "parent-exact", generation: "g", ownerEpoch: "owner", countsRevision: "r",
      counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true, entries: [],
    });
    await handler?.({}, childRequest("child-2"));
    expect(addRemoteThreadPinStore).toHaveBeenCalledTimes(1);
    expect(addRemoteThreadPinStore.mock.calls[0][0]).toMatchObject({
      pinnedVia: "explicit",
    });
  });

  it.each(["wrong-owner", "wrong-backend", "archived", "incomplete", "unchanged", "cursor"])(
    "keeps the explicit pin without accepting a %s companion parent page", async (failure) => {
      const { NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL } = await import("../../shared/ipc");
      const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");
      registerAppServerIpcHandlers();
      addRemoteThreadPinStore.mockClear();
      hasRemoteThreadPin.mockResolvedValueOnce(false);
      const parent = {
        ref: { backend: failure === "wrong-backend" ? "acp:test" : "codex", threadId: "parent-1",
          ownerInstanceId: failure === "wrong-owner" ? "another-peer" : "peer-laptop" },
        rowRevision: "r", source: "codex", id: "parent-1", title: "Parent", titleSource: "explicit",
        linkedDirectories: [], inbox: { inInbox: false }, archivedAt: failure === "archived" ? 1 : undefined,
      };
      federationMock.runtime.remoteNavigationQueryPage.mockResolvedValueOnce({
        protocol: 2, queryKey: "parent-exact", generation: "g", ownerEpoch: "owner", countsRevision: "r",
        counts: { total: 1, active: 0, unread: 0, review: 0 },
        coverage: { state: failure === "incomplete" ? "checking" : "complete" }, complete: true,
        unchanged: failure === "unchanged", nextCursor: failure === "cursor" ? "next" : undefined,
        entries: [{ row: parent, orderKey: "0", placement: { kind: "root" } }],
      });
      await handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
        ref: buildFederatedThreadRef({ backend: "codex", instanceId: "peer-laptop", threadId: "child-1" }),
        instanceLabel: "Laptop",
        summary: { source: "codex", id: "child-1", title: "Child", titleSource: "explicit", parentThreadId: "parent-1",
          linkedDirectories: [], inbox: { inInbox: false } },
      });
      expect(addRemoteThreadPinStore).toHaveBeenCalledTimes(1);
      expect(addRemoteThreadPinStore.mock.calls[0][0]).toMatchObject({ pinnedVia: "explicit" });
      expect(federationMock.remoteThreadSummaries.threadFromPeer).not.toHaveBeenCalled();
    },
  );

  it("rejects malformed pin refs at the service boundary", async () => {
    const { registerAppServerIpcHandlers } = await import("../shell/ipc/app-server");
    const {
      NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL,
      NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL,
      NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL,
    } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();
    addRemoteThreadPinStore.mockClear();
    setRemoteThreadLocalPin.mockClear();

    // A malformed instance id (spaces, punctuation) must never reach the
    // store — the sqlite key would persist a row that dims forever.
    const badInstanceRef = {
      backend: "codex" as const,
      target: { scope: "remote" as const, instanceId: "peer laptop!" },
      threadId: "thread-1",
    };
    // An unknown backend kind is equally unresolvable later.
    const badBackendRef = {
      backend: "not-a-backend",
      target: { scope: "remote" as const, instanceId: "peer-laptop" },
      threadId: "thread-1",
    };
    await expect(
      handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
        ref: badInstanceRef,
        instanceLabel: "Laptop",
      }),
    ).rejects.toThrow(/remote federation target/i);
    await expect(
      handlers.get(NAVIGATION_ADD_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
        ref: badBackendRef,
        instanceLabel: "Laptop",
      }),
    ).rejects.toThrow(/backend/i);
    await expect(
      handlers.get(NAVIGATION_REMOVE_REMOTE_THREAD_PIN_CHANNEL)?.({}, {
        ref: badInstanceRef,
      }),
    ).rejects.toThrow(/remote federation target/i);
    await expect(
      handlers.get(NAVIGATION_SET_REMOTE_THREAD_LOCAL_PIN_CHANNEL)?.({}, {
        ref: badInstanceRef,
        pinnedRank: "1024",
      }),
    ).rejects.toThrow(/remote federation target/i);
    expect(addRemoteThreadPinStore).not.toHaveBeenCalled();
    expect(setRemoteThreadLocalPin).not.toHaveBeenCalled();
  });

  it("keeps pinned remote rows, dimmed, when the owner is unreachable", async () => {
    const { buildFederatedThreadRef } = await import("@pwragent/shared/contracts/federation");

    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "peer-laptop",
      threadId: "remote-1",
    });
    updateRemoteThreadPinSnapshots.mockClear();
    listRemoteThreadPins.mockResolvedValueOnce([
      { ref, addedAt: 1_000, instanceLabel: "Laptop" },
    ]);
    federationMock.remoteThreadSummaries.resolvePinnedThreads.mockResolvedValueOnce({
      threads: [
        {
          source: "codex" as const,
          id: "remote-1",
          title: "Cached remote title",
          titleSource: "derived" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref,
            instanceLabel: "Laptop",
            peerStatus: "disconnected" as const,
            capabilities: [],
          },
        },
      ],
      refreshed: [],
      archived: [],
    });

    registerAppServerIpcHandlers();

    const response = (await readLegacyOwnerMaterialization?.(
      {},
      {} satisfies GetNavigationSnapshotRequest,
    )) as {
      threads: Array<{
        id: string;
        title: string;
        federation?: { peerStatus?: string };
      }>;
      inboxThreadKeys: string[];
    };

    const remoteRow = response.threads.find(
      (thread) => thread.id === "remote-1",
    );
    expect(remoteRow?.federation?.peerStatus).toBe("disconnected");
    expect(remoteRow?.title).toBe("Cached remote title");
    expect(updateRemoteThreadPinSnapshots).not.toHaveBeenCalled();
    expect(response.inboxThreadKeys).not.toContain("codex:remote-1");
  });

  it("publishes the primary repository resolved from a worktree to the composer", async () => {
    const thread = {
      id: "thread-1",
      title: "Clipboard fallback",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [
        {
          id: "directory:/repo/PwrAgent",
          kind: "worktree" as const,
          label: "PwrAgent",
          path: "/repo/PwrAgent",
          worktreePath: "/repo/.worktrees/clipboard-fallback",
        },
      ],
      updatedAt: 2000,
    };
    listThreads.mockResolvedValueOnce([thread] as never);
    resolveGitHubRepoForDirectory.mockResolvedValueOnce({
      host: "github.com",
      owner: "pwrdrvr",
      repo: "PwrAgent",
    });

    registerAppServerIpcHandlers();
    const response = await readLegacyOwnerMaterialization?.({}, {});

    expect(resolveGitHubRepoForDirectory).toHaveBeenCalledWith(
      "/repo/.worktrees/clipboard-fallback",
    );
    expect(response).toMatchObject({
      threads: [
        {
          id: "thread-1",
          primaryGitRepository: "github.com/pwrdrvr/pwragent",
        },
      ],
    });
  });

  it("publishes PwrDisk for PR #115 despite the session's old disktree origin", async () => {
    const worktreePath = "/Users/fixture/.codex/worktrees/mw2h6pqb/disktree";
    listThreads.mockResolvedValueOnce([{
      id: "thread-1",
      title: "Order-independent partial estimates",
      titleSource: "explicit",
      source: "codex",
      gitOriginUrl: "git@github.com:pwrdrvr/disktree.git",
      linkedDirectories: [{
        id: "/Users/fixture/github/disktree",
        kind: "worktree",
        label: "disktree",
        path: "/Users/fixture/github/disktree",
        worktreePath,
      }],
      prs: [githubPr({ org: "pwrdrvr", repo: "PwrDisk", number: 115, state: "passing",
        url: "https://github.com/pwrdrvr/PwrDisk/pull/115" })],
      updatedAt: 2000,
    }] as never);
    resolveGitHubRepoForDirectory.mockResolvedValue({
      host: "github.com", owner: "pwrdrvr", repo: "PwrDisk",
    });

    registerAppServerIpcHandlers();
    const response = await readLegacyOwnerMaterialization?.({}, {});

    expect(resolveGitHubRepoForDirectory).toHaveBeenCalledWith(worktreePath);
    expect(response).toMatchObject({ threads: [{
      id: "thread-1", primaryGitRepository: "github.com/pwrdrvr/pwrdisk",
    }] });
    const { appServerService } = await import("../shell/ipc/app-server");
    expect(appServerService.readPrimaryGitRepository("codex", "thread-1"))
      .toBe("github.com/pwrdrvr/pwrdisk");
  });

  it("invalidates unchanged snapshots when primary repository resolution recovers", async () => {
    const thread = {
      id: "thread-1",
      title: "Clipboard fallback",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [
        {
          id: "directory:/repo/PwrAgent",
          kind: "worktree" as const,
          label: "PwrAgent",
          path: "/repo/PwrAgent",
          worktreePath: "/repo/.worktrees/clipboard-fallback",
        },
      ],
      updatedAt: 2_000,
    };
    const snapshot = (fetchedAt: number, unchanged: boolean) => ({
      backend: "all" as const,
      fetchedAt,
      unchanged,
      threads: [thread],
      inboxThreadKeys: ["codex:thread-1"],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    });
    listThreads
      .mockResolvedValueOnce([thread] as never)
      .mockResolvedValueOnce([thread] as never)
      .mockResolvedValueOnce([thread] as never);
    reconcileNavigationSnapshot
      .mockResolvedValueOnce(snapshot(1_234, false))
      .mockResolvedValueOnce(snapshot(5_678, true))
      .mockResolvedValueOnce(snapshot(9_012, true));
    resolveGitHubRepoForDirectory
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        host: "github.com",
        owner: "pwrdrvr",
        repo: "PwrAgent",
      })
      .mockResolvedValueOnce({
        host: "github.com",
        owner: "pwrdrvr",
        repo: "PwrAgent",
      });

    registerAppServerIpcHandlers();
    const first = await readLegacyOwnerMaterialization?.({}, {});
    const recovered = await readLegacyOwnerMaterialization?.({}, {});
    const stable = await readLegacyOwnerMaterialization?.({}, {});

    expect(first).toMatchObject({
      unchanged: false,
      threads: [{ id: "thread-1" }],
    });
    expect(recovered).toMatchObject({
      unchanged: false,
      threads: [{
        id: "thread-1",
        primaryGitRepository: "github.com/pwrdrvr/pwragent",
      }],
    });
    expect(stable).toMatchObject({
      unchanged: true,
      threads: [{
        id: "thread-1",
        primaryGitRepository: "github.com/pwrdrvr/pwragent",
      }],
    });
  });

  it("returns backend scope all when listing threads without a backend filter", async () => {
    const { APP_SERVER_LIST_THREADS_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_LIST_THREADS_CHANNEL)?.(
      {},
      {} satisfies AppServerListThreadsRequest,
    );

    expect(response).toEqual({
      backend: "all",
      fetchedAt: expect.any(Number),
      threads: [
        expect.objectContaining({ source: "codex", id: "thread-1" }),
        expect.objectContaining({ source: "acp:grok", id: "thread-1" }),
      ],
      workspaceRoots: [
        path.join(PWRAGENT_ROOT, "profiles", "default", "projects"),
        path.join(PWRAGENT_ROOT, "projects"),
        path.join(os.homedir(), ".pwragnt", "projects"),
      ],
    });
  });

  it("preserves complete transcript messages and command output across readThread IPC", async () => {
    const { APP_SERVER_READ_THREAD_CHANNEL } = await import("../../shared/ipc");
    const oversizedOutput =
      `{"backend":"codex","captureId":"2026-04-19T01-40-27-292Z-codex"}` +
      "x".repeat(80_000) +
      "protocol-tail";

    const markdown = "| Contract | Regression |\n| --- | --- |\n"
      + "| Preserve membership | Preserve every table row |\n".repeat(900)
      + "\nFinal paragraph after the table.";
    const messages = (["user", "assistant"] as const).map((role) => ({
      type: "message" as const,
      id: role,
      role,
      text: markdown,
      parts: [{ type: "text" as const, text: markdown }],
    }));
    const oversizedReadThreadResponse: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1234,
      threadId: "thread-large",
      replay: {
        entries: [
          ...messages,
          {
            type: "activity",
            id: "activity-1",
            summary: "Ran command",
            status: "completed",
            details: [
              {
                id: "cmd-1",
                kind: "command",
                label: "cat protocol-capture.json",
                command: {
                  displayCommand: "cat protocol-capture.json",
                  output: oversizedOutput,
                },
              },
            ],
          },
        ],
        messages,
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
      threadStatus: "idle",
    };
    readThread.mockResolvedValueOnce(oversizedReadThreadResponse as never);

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      { backend: "codex", threadId: "thread-large" },
    ) as AppServerReadThreadResponse | undefined;
    const entry = response?.replay.entries[2];
    const output =
      entry?.type === "activity"
        ? entry.details[0]?.command?.output ?? ""
        : "";

    expect(readThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-large",
      includeAllToolInvocations: undefined,
      includeTurns: undefined,
      before: undefined,
      limit: undefined,
      viewOnly: undefined,
    });
    expect(
      federationMock.runtime.hydrateThreadMessageOrigins,
    ).toHaveBeenCalledWith(oversizedReadThreadResponse);
    expect(output === oversizedOutput).toBe(true);
    expect(response?.replay.messages).toHaveLength(2);
    expect(response?.replay.entries).toHaveLength(3);
    expect(response?.replay.messages.every((message) => message.text === markdown)).toBe(true);
    for (const message of response?.replay.entries.slice(0, 2) ?? []) {
      expect(message.type).toBe("message");
      if (message.type === "message") {
        expect(message.parts?.[0]?.type).toBe("text");
        expect(message.parts?.[0]?.type === "text" && message.parts[0].text === markdown).toBe(true);
      }
    }
  });

  it("forwards inspection-only full-accounting reads to the backend registry", async () => {
    const { APP_SERVER_READ_THREAD_CHANNEL } = await import("../../shared/ipc");
    readThread.mockResolvedValueOnce({
      backend: "codex",
      fetchedAt: 1234,
      threadId: "sub-agent-1",
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
      threadStatus: "idle",
    } as never);

    registerAppServerIpcHandlers();

    await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      {
        backend: "codex",
        includeAllToolInvocations: true,
        threadId: "sub-agent-1",
        viewOnly: true,
      },
    );

    expect(readThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "sub-agent-1",
      includeAllToolInvocations: true,
      includeTurns: undefined,
      before: undefined,
      limit: undefined,
      viewOnly: true,
    });
    expect(getThreadTranscriptImageRoots).not.toHaveBeenCalled();
  });

  it("forwards includeAccounting, readReason, allowProviderWake, and countsAsActivity through both local and remote readThread paths", async () => {
    const { APP_SERVER_READ_THREAD_CHANNEL } = await import("../../shared/ipc");
    const emptyReplay = {
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    };
    readThread.mockResolvedValueOnce({
      backend: "codex",
      fetchedAt: 1234,
      threadId: "thread-local-policy",
      replay: emptyReplay,
      threadStatus: "idle",
    } as never);
    federationMock.remoteBackend.readThread.mockReset().mockResolvedValueOnce({
      backend: "codex",
      fetchedAt: 1235,
      threadId: "thread-remote-policy",
      replay: emptyReplay,
      threadStatus: "idle",
    });

    registerAppServerIpcHandlers();

    await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      {
        backend: "codex",
        threadId: "thread-local-policy",
        countsAsActivity: false,
        allowProviderWake: false,
        readReason: "star-map-card",
        includeAccounting: false,
        viewOnly: true,
        knownRevision: "rev-local",
        federationTarget: { scope: "local" },
      },
    );

    expect(readThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-local-policy",
      countsAsActivity: false,
      allowProviderWake: false,
      readReason: "star-map-card",
      includeAccounting: false,
      viewOnly: true,
    });
    const localCall = readThread.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(localCall.federationTarget).toBeUndefined();
    expect(localCall.knownRevision).toBeUndefined();

    const remoteTarget = { scope: "remote" as const, instanceId: "peer-1" };
    await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      {
        backend: "codex",
        threadId: "thread-remote-policy",
        countsAsActivity: false,
        allowProviderWake: false,
        readReason: "star-map-card",
        includeAccounting: false,
        viewOnly: true,
        knownRevision: "rev-remote",
        knownPrefixes: [{ count: 1, lastEntryId: "entry-1", hash: "abc" }],
        federationTarget: remoteTarget,
      },
    );

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(remoteTarget);
    expect(federationMock.remoteBackend.readThread).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-remote-policy",
      countsAsActivity: false,
      allowProviderWake: false,
      readReason: "star-map-card",
      includeAccounting: false,
      viewOnly: true,
      knownRevision: "rev-remote",
      knownPrefixes: [{ count: 1, lastEntryId: "entry-1", hash: "abc" }],
    });
    const remoteCall = federationMock.remoteBackend.readThread.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(remoteCall.federationTarget).toBeUndefined();
  });

  it("keeps typed owner read refusals intact without classifying a provider message as a wire code", async () => {
    const { APP_SERVER_READ_THREAD_CHANNEL } = await import("../../shared/ipc");
    const owner = federationMock.remoteBackend.readThread.mockReset();
    registerAppServerIpcHandlers();
    const read = () => handlers.get(APP_SERVER_READ_THREAD_CHANNEL)!({}, {
      backend: "codex", threadId: "busy", viewOnly: true,
      federationTarget: { scope: "remote", instanceId: "peer-1" },
    });
    for (const code of [WireErrorCode.ERR_OVERLOADED_BUSY, WireErrorCode.ERR_CONFLICT,
      WireErrorCode.ERR_DEADLINE_EXCEEDED, WireErrorCode.ERR_CURSOR_EXPIRED, WireErrorCode.ERR_SCOPE_DENIED]) {
      const message = "Owner read failed";
      owner.mockRejectedValueOnce(Object.assign(new Error(message), { code, instanceId: "peer-1", retry_after_ms: 17 }));
      await expect(read()).resolves.toEqual({
        ok: false, instanceId: "peer-1", error: { code, message, retryable: wireRetryable[code], retry_after_ms: 17 },
      });
    }
    owner.mockRejectedValueOnce(new Error("PWF3 request failed (1025)"));
    await expect(read()).rejects.toThrow("PWF3 request failed (1025)");
    expect(owner).toHaveBeenCalledTimes(6);
  });

  it("revalidates a local display page against the viewer's known revision", async () => {
    const { APP_SERVER_READ_THREAD_CHANNEL } = await import("../../shared/ipc");
    const page = {
      backend: "codex",
      fetchedAt: 1234,
      threadId: "thread-1",
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: true, hasPreviousPage: false },
      },
      display: { revision: "pricing-r1" },
    };
    readThread
      .mockResolvedValueOnce(page as never)
      .mockResolvedValueOnce(page as never)
      .mockResolvedValueOnce({ ...page, display: { revision: "pricing-r2" } } as never);
    registerAppServerIpcHandlers();
    const read = async (knownRevision: string) => await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      {
        backend: "codex",
        display: { resource: "pricing", limit: 20 },
        includeTurns: false,
        knownRevision,
        threadId: "thread-1",
        viewOnly: true,
      },
    ) as AppServerReadThreadResponse;

    // Read all three pages before asserting, so no queued response leaks.
    const first = await read("");
    const second = await read(first.replayRevision ?? "missing");
    const third = await read(first.replayRevision ?? "missing");

    // A first read gets the page and the revision that names it.
    expect(first.unchanged).toBeUndefined();
    expect(first.display).toEqual({ revision: "pricing-r1" });
    expect(first.replayRevision).toMatch(/^[0-9a-f]{64}$/);

    // The same page again: the viewer keeps the copy it holds.
    expect(second).toMatchObject({ unchanged: true, replayRevision: first.replayRevision });
    expect(second.display).toBeUndefined();
    expect(second.replay.entries).toEqual([]);

    // A changed page is sent in full under a new revision.
    expect(third.unchanged).toBeUndefined();
    expect(third.display).toEqual({ revision: "pricing-r2" });
    expect(third.replayRevision).not.toBe(first.replayRevision);
  });

  it("strips readThread file diffs behind fetchable refs before crossing IPC", async () => {
    const {
      APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL,
      APP_SERVER_READ_THREAD_CHANNEL,
    } = await import("../../shared/ipc");
    const diff = [
      "@@ -1,2 +1,4 @@",
      " existing",
      "+added one",
      "+added two",
    ].join("\n");
    const readThreadResponse: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1234,
      threadId: "thread-diff-ref",
      replay: {
        entries: [
          {
            type: "activity",
            id: "activity-1",
            summary: "Edited 1 file",
            details: [
              {
                id: "detail-1",
                kind: "write",
                label: "Update file.ts",
                path: "/repo/file.ts",
                fileDiff: {
                  kind: "update",
                  diff,
                  additions: 2,
                  removals: 0,
                },
              },
            ],
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
      threadStatus: "idle",
    };
    readThread.mockResolvedValueOnce(readThreadResponse as never);

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_READ_THREAD_CHANNEL)?.(
      {},
      { backend: "codex", threadId: "thread-diff-ref" },
    ) as AppServerReadThreadResponse | undefined;
    const entry = response?.replay.entries[0];
    const detail = entry?.type === "activity" ? entry.details[0] : undefined;

    expect(detail?.fileDiff).toMatchObject({
      diff: "",
      additions: 2,
      removals: 0,
      diffRef: {
        source: "thread",
        backend: "codex",
        threadId: "thread-diff-ref",
        entryId: "activity-1",
        detailId: "detail-1",
      },
    });
    expect(JSON.stringify(response)).not.toContain("+added one");

    const fetched = await handlers.get(APP_SERVER_GET_THREAD_FILE_DIFF_CHANNEL)?.(
      {},
      { ref: detail!.fileDiff!.diffRef! },
    );

    expect(fetched).toEqual({ diff });
  });

  it("routes Agent and Token Miser mutations to the owner without accessing the local registry", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const federationTarget = { scope: "remote" as const, instanceId: "owner-one" };
    backendRegistryLifecycle.get.mockClear();
    for (const agent of [{ name: "Manager" }, null]) {
      const request = { backend: "codex" as const, threadId: "collision", agent };
      federationMock.remoteBackend.setThreadAgent.mockResolvedValueOnce({ ...request, agent: agent ?? undefined });
      await expect(appServerService.setThreadAgent({ ...request, federationTarget })).resolves.toMatchObject({ agent: agent ?? undefined });
      expect(federationMock.remoteBackend.setThreadAgent).toHaveBeenLastCalledWith(request);
    }
    for (const enabled of [true, false, null]) {
      const request = { backend: "codex" as const, threadId: "collision", enabled };
      federationMock.remoteBackend.setThreadTokenMiser.mockResolvedValueOnce({ backend: "codex", threadId: "collision", tokenMiserEnabled: enabled ?? undefined });
      await expect(appServerService.setThreadTokenMiser({ ...request, federationTarget })).resolves.toMatchObject({ tokenMiserEnabled: enabled ?? undefined });
      expect(federationMock.remoteBackend.setThreadTokenMiser).toHaveBeenLastCalledWith(request);
    }
    federationMock.remoteBackend.setThreadAgent.mockRejectedValueOnce(new Error("Wait for the current turn"));
    await expect(appServerService.setThreadAgent({ federationTarget, threadId: "collision", agent: null })).rejects.toThrow("Wait for the current turn");
    federationMock.remoteBackend.setThreadTokenMiser.mockRejectedValueOnce(new Error("Owner disconnected"));
    await expect(appServerService.setThreadTokenMiser({ federationTarget, threadId: "collision", enabled: null })).rejects.toThrow("Owner disconnected");
    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(federationTarget);
    expect(backendRegistryLifecycle.get).not.toHaveBeenCalled();
  });

  it("routes output inspection to the owning instance without using the local store", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const target = { scope: "remote" as const, instanceId: "owner-one" };
    const request = { backend: "codex" as const, threadId: "thread-1", objectId: "object-1", source: "summary" as const, offset: 0 };
    backendRegistryLifecycle.get.mockClear();
    expect(await appServerService.inspectTokenMiserOutput({ ...request, federationTarget: target })).toEqual({ available: false });
    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(target);
    expect(federationMock.remoteBackend.inspectTokenMiserOutput).toHaveBeenCalledWith(request);
    expect(backendRegistryLifecycle.get).not.toHaveBeenCalled();
  });

  it("reads a remote thread's family from its owner and propagates the owner's failure", async () => {
    const { THREAD_FAMILY_PRICING_READ_CHANNEL } = await import("../../shared/ipc");
    const target = { scope: "remote" as const, instanceId: "owner-one" };
    const request = { backend: "codex" as const, threadId: "parent" };
    const family = { readAt: 42, members: [
      { backend: "codex", threadId: "parent", title: "Parent", self: true, active: false,
        totalCostMicros: 1_000_000, usageLineCount: 1, unpricedUsageLineCount: 0 },
      { backend: "codex", threadId: "child", title: "Child", self: false, active: true,
        totalCostMicros: 2_000_000, usageLineCount: 2, unpricedUsageLineCount: 1 },
    ] };
    const readLocalSummaries = vi.fn(async () => []);
    overlayStoreFixture.stable = {
      readNavigationQueryIndex: vi.fn(),
      readRemoteThreadPinNavigationRows: vi.fn(async () => []),
      readThreadPricingSummaries: readLocalSummaries,
    };
    federationMock.remoteBackend.readThreadFamilyPricing.mockReset().mockResolvedValueOnce(family)
      .mockRejectedValueOnce(new Error("Owner disconnected"));
    registerAppServerIpcHandlers();
    const read = () => handlers.get(THREAD_FAMILY_PRICING_READ_CHANNEL)!({}, { ...request, federationTarget: target });
    const result = await read() as { members: Array<Record<string, unknown>> };
    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(target);
    // One bounded budget covers the owner read; a hung owner cannot hold the card.
    expect(federationMock.remoteBackend.readThreadFamilyPricing)
      .toHaveBeenCalledExactlyOnceWith(request, { deadlineAt: expect.any(Number) });
    // Every member is stamped with the owner that keeps its total.
    expect(result.members.map(({ threadId, self, ownerInstanceId, totalCostMicros }) =>
      ({ threadId, self, ownerInstanceId, totalCostMicros }))).toEqual([
      { threadId: "parent", self: true, ownerInstanceId: "owner-one", totalCostMicros: 1_000_000 },
      { threadId: "child", self: false, ownerInstanceId: "owner-one", totalCostMicros: 2_000_000 },
    ]);
    await expect(read()).rejects.toThrow("Owner disconnected");
    // This machine keeps no threads in that family, so nothing local is priced.
    expect(readLocalSummaries).not.toHaveBeenCalled();
  });

  it("hydrates retained worktree snapshots when listing archived threads", async () => {
    const { APP_SERVER_LIST_THREADS_CHANNEL } = await import("../../shared/ipc");
    getThreadOverlayStates.mockResolvedValue({
      "thread-archived": {
        backend: "codex",
        threadId: "thread-archived",
        executionMode: "default",
        extraLinkedDirectories: [],
        worktreeSnapshots: [
          {
            id: "snapshot-1",
            backend: "codex",
            threadId: "thread-archived",
            worktreePath: "/Users/test/.codex/worktrees/mp7efuda/PwrSnap",
            repositoryPath: "/Users/test/github/PwrSnap",
            snapshotRef: "refs/codex/snapshots/snapshot-1",
            snapshotCommit: "abc123",
            createdAt: 1000,
            archivedAt: 3000,
            state: "archived",
            ignoredFilesExcluded: true,
          },
        ],
      },
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_LIST_THREADS_CHANNEL)?.(
      {},
      { archived: true } satisfies AppServerListThreadsRequest,
    );

    expect(listThreads).toHaveBeenCalledWith(expect.objectContaining({
      archived: true,
      callerReason: "ipc-list-threads",
      forceRefresh: true,
    }));
    expect(getThreadOverlayStates).toHaveBeenCalledWith({
      backend: "codex",
      threadIds: ["thread-archived"],
    });
    expect(response).toEqual({
      backend: "all",
      fetchedAt: expect.any(Number),
      threads: [
        expect.objectContaining({
          id: "thread-archived",
          worktreeSnapshots: [
            expect.objectContaining({
              repositoryPath: "/Users/test/github/PwrSnap",
              worktreePath: "/Users/test/.codex/worktrees/mp7efuda/PwrSnap",
            }),
          ],
        }),
      ],
      workspaceRoots: [
        path.join(PWRAGENT_ROOT, "profiles", "default", "projects"),
        path.join(PWRAGENT_ROOT, "projects"),
        path.join(os.homedir(), ".pwragnt", "projects"),
      ],
    });
  });

  it("archives threads through the app-server IPC handler", async () => {
    const { APP_SERVER_ARCHIVE_THREAD_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_ARCHIVE_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      threadId: "thread-1",
    } satisfies ArchiveThreadRequest);

    expect(archiveThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      refuseBusy: true,
    });
    expect(
      federationMock.runtime.ungroupRemoteChildrenOfArchivedThread,
    ).toHaveBeenCalledWith({
      backend: "codex",
      parentThreadId: "thread-1",
      expectedParent: undefined,
    });
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      archivedAt: 3000,
      cleanup: [],
    });
  });

  it("archives remote threads on the selected federation peer", async () => {
    const { APP_SERVER_ARCHIVE_THREAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_ARCHIVE_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-remote",
    } satisfies ArchiveThreadRequest);

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(federationMock.remoteBackend.archiveThread).toHaveBeenCalledWith({
      acceptsRefusal: true,
      backend: "codex",
      threadId: "thread-remote",
    });
    expect(archiveThread).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      archivedAt: 6_000,
      cleanup: [],
    });
  });

  it("restores threads through the app-server IPC handler", async () => {
    const { APP_SERVER_RESTORE_THREAD_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_RESTORE_THREAD_CHANNEL)?.({}, {
      backend: "acp:grok",
      threadId: "thread-1",
    } satisfies RestoreThreadRequest);

    expect(restoreThread).toHaveBeenCalledWith({
      backend: "acp:grok",
      threadId: "thread-1",
    });
    expect(response).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
      restoredAt: 3000,
    });
  });

  it("archives worktrees through the app-server IPC handler", async () => {
    const { APP_SERVER_ARCHIVE_WORKTREE_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_ARCHIVE_WORKTREE_CHANNEL)?.({}, {
      backend: "codex",
      threadId: "thread-1",
      repositoryPath: "/repo",
      worktreePath: "/worktrees/thread-1",
    } satisfies ArchiveWorktreeRequest);

    expect(archiveWorktree).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      repositoryPath: "/repo",
      worktreePath: "/worktrees/thread-1",
    });
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      archivedAt: 3000,
      snapshot: expect.objectContaining({
        snapshotRef: "refs/codex/snapshots/snapshot-1",
        state: "archived",
      }),
    });
  });

  it("restores worktrees through the app-server IPC handler", async () => {
    const { APP_SERVER_RESTORE_WORKTREE_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_RESTORE_WORKTREE_CHANNEL)?.({}, {
      backend: "codex",
      threadId: "thread-1",
      snapshotRef: "refs/codex/snapshots/snapshot-1",
      worktreePath: "/worktrees/thread-1",
    } satisfies RestoreWorktreeRequest);

    expect(restoreWorktree).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      snapshotRef: "refs/codex/snapshots/snapshot-1",
      worktreePath: "/worktrees/thread-1",
    });
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      restoredAt: 4000,
      snapshot: expect.objectContaining({
        snapshotRef: "refs/codex/snapshots/snapshot-1",
        state: "restored",
      }),
    });
  });

  it("hands off thread workspaces through the app-server IPC handler", async () => {
    const { APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_HANDOFF_THREAD_WORKSPACE_CHANNEL)?.({}, {
      backend: "codex",
      threadId: "thread-1",
      direction: "local-to-worktree",
      repositoryPath: "/repo",
      sourcePath: "/repo",
      sourceBranch: "feature/handoff",
      leaveLocalBranch: "main",
    } satisfies HandoffThreadWorkspaceRequest);

    expect(handoffThreadWorkspace).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      direction: "local-to-worktree",
      repositoryPath: "/repo",
      sourcePath: "/repo",
      sourceBranch: "feature/handoff",
      leaveLocalBranch: "main",
    });
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      direction: "local-to-worktree",
      workMode: "worktree",
      branch: "feature/handoff",
      repositoryPath: "/repo",
      targetPath: "/repo/.worktrees/app-feature-handoff",
      linkedDirectory: expect.objectContaining({
        kind: "worktree",
      }),
      warnings: [],
      completedAt: 5000,
    });
  });

  it("renames threads through the app-server IPC handler", async () => {
    const { APP_SERVER_RENAME_THREAD_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(APP_SERVER_RENAME_THREAD_CHANNEL)?.({}, {
      backend: "acp:grok",
      threadId: "thread-1",
      name: "Renamed thread",
    } satisfies RenameThreadRequest);

    expect(renameThread).toHaveBeenCalledWith({
      backend: "acp:grok",
      threadId: "thread-1",
      name: "Renamed thread",
    });
    expect(response).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
      renamedAt: 3000,
    });
  });

  it("renames remote threads on the selected federation peer", async () => {
    const { APP_SERVER_RENAME_THREAD_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const response = await handlers.get(APP_SERVER_RENAME_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-remote",
      name: "Remote title",
    } satisfies RenameThreadRequest);

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(federationMock.remoteBackend.renameThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      name: "Remote title",
    });
    expect(renameThread).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      renamedAt: 6_000,
    });
  });

  it("routes remote unlinking to the owner and refreshes the mounted pin", async () => {
    const { NAVIGATION_SET_THREAD_PARENT_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "child-owner",
    };
    const ref = {
      backend: "codex" as const,
      target: federationTarget,
      threadId: "thread-child",
    };
    listRemoteThreadPins.mockResolvedValueOnce([{
      ref,
      instanceLabel: "Child Mac",
      pinnedVia: "child",
      addedAt: 1_000,
      summary: {
        source: "codex",
        id: "thread-child",
        title: "Remote child",
        titleSource: "explicit",
        linkedDirectories: [],
        inbox: { inInbox: false },
        parentThreadId: "thread-parent",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "parent-owner",
      },
    }]);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_SET_THREAD_PARENT_CHANNEL)?.(
      {},
      {
        backend: "codex",
        federationTarget,
        threadId: "thread-child",
      } satisfies SetThreadParentRequest,
    );

    expect(federationMock.remoteBackend.setThreadParent).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-child",
    });
    expect(updateRemoteThreadPinSnapshots).toHaveBeenCalledWith([{
      ref,
      instanceLabel: "Child Mac",
      summary: expect.not.objectContaining({
        parentThreadId: expect.anything(),
        parentThreadBackend: expect.anything(),
        parentThreadInstanceId: expect.anything(),
      }),
    }]);
    expect(federationMock.remoteThreadSummaries.invalidate).toHaveBeenCalledWith(
      "child-owner",
    );
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-child",
      parentThreadId: undefined,
      parentThreadBackend: undefined,
      parentThreadInstanceId: undefined,
    });
  });

  it("nests a pinned peer thread under a local thread and drops this viewer's pin", async () => {
    const { NAVIGATION_SET_THREAD_PARENT_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const federationTarget = { scope: "remote" as const, instanceId: "windows-peer" };
    const ref = { backend: "codex" as const, target: federationTarget, threadId: "thread-peer" };
    listRemoteThreadPins.mockResolvedValueOnce([{
      ref,
      instanceLabel: "Win PC / dev",
      pinnedVia: "explicit",
      addedAt: 1_000,
      localPinnedRank: "1024",
      summary: {
        source: "codex",
        id: "thread-peer",
        title: "Windows E2E",
        titleSource: "explicit",
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
    }]);
    setRemoteThreadLocalPin.mockClear();

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_SET_THREAD_PARENT_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-peer",
      parentThreadId: "thread-root",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "viewer",
    } satisfies SetThreadParentRequest);

    expect(federationMock.remoteBackend.setThreadParent).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-peer",
      parentThreadId: "thread-root",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "viewer",
    });
    expect(setRemoteThreadLocalPin.mock.calls.map(([params]) => params)).toEqual([{ ref, pinned: false }]);
  });

  it("marks Grok threads seen without rejecting the backend", async () => {
    const { NAVIGATION_MARK_THREAD_SEEN_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_MARK_THREAD_SEEN_CHANNEL)?.({}, {
      backend: "acp:grok",
      threadId: "thread-1",
      seenUpdatedAt: 3000,
    } satisfies MarkThreadSeenRequest);

    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "acp:grok",
      threadId: "thread-1",
      seenAt: undefined,
      seenUpdatedAt: 3000,
    });
    expect(withThreadLifecycleMutation).toHaveBeenCalledWith(
      { backend: "acp:grok", threadId: "thread-1" }, expect.any(Function),
    );
    // Opening a local thread is where restore_on = "open" brings a hibernated checkout back.
    expect(wakeHibernatedCheckoutOnOpen).toHaveBeenCalledWith({ backend: "acp:grok", threadId: "thread-1" });
    expect(response).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
      seenAt: 2000,
      seenUpdatedAt: 3000,
    });
  });

  it("marks remote threads seen on the owning federation peer", async () => {
    const { NAVIGATION_MARK_THREAD_SEEN_CHANNEL } = await import("../../shared/ipc");

    registerAppServerIpcHandlers();

    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const response = await handlers.get(NAVIGATION_MARK_THREAD_SEEN_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-remote",
      seenUpdatedAt: 3_000,
    } satisfies MarkThreadSeenRequest);

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(federationMock.remoteBackend.markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      seenUpdatedAt: 3_000,
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
    // The owning peer restores its own checkout; this instance has none.
    expect(wakeHibernatedCheckoutOnOpen).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      seenAt: 6_000,
      seenUpdatedAt: 3_000,
    });
  });

  it("routes environment continuation and acknowledgement to the remote owner", async () => {
    const { NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL, NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "windows-owner" };
    const identity = { backend: "codex", threadId: "failed-setup" };
    registerAppServerIpcHandlers();
    const continued = await handlers.get(NAVIGATION_CONTINUE_THREAD_ENVIRONMENT_STARTUP_CHANNEL)?.({}, { ...identity, federationTarget });
    expect(continued).toEqual({ ...identity, turnId: "owner-turn" });
    expect(federationMock.remoteBackend.continueThreadEnvironmentStartup).toHaveBeenCalledExactlyOnceWith(identity);
    const acknowledged = await handlers.get(NAVIGATION_ACKNOWLEDGE_THREAD_ENVIRONMENT_FAILURE_CHANNEL)?.({}, { ...identity, federationTarget });
    expect(acknowledged).toEqual({ ...identity, acknowledged: true });
    expect(federationMock.remoteBackend.acknowledgeThreadEnvironmentFailure).toHaveBeenCalledExactlyOnceWith(identity);
  });

  it("adds remote thread reactions on the owner without replacing its ordered reactions", async () => {
    const { NAVIGATION_SET_THREAD_REACTION_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_SET_THREAD_REACTION_CHANNEL,
    )?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-remote",
      emoji: "👀",
      present: true,
    });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(federationMock.remoteBackend.setThreadReaction).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      emoji: "👀",
      present: true,
    });
    expect(setThreadReactionOverlay).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      reactions: ["✋", "👀"],
    });
  });

  it("publishes local reaction mutations to navigation subscribers", async () => {
    const { NAVIGATION_SET_THREAD_REACTION_CHANNEL } = await import(
      "../../shared/ipc"
    );
    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_SET_THREAD_REACTION_CHANNEL)?.({}, {
      backend: "codex",
      threadId: "thread-local",
      emoji: "👀",
      present: true,
    });

    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/reactions/updated",
        params: {
          threadId: "thread-local",
          reactions: ["👀"],
        },
      },
    });
  });

  it("routes remote-window PR refreshes to the thread-owning instance", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "pwr_owner",
    };
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    const request = {
      backend: "codex",
      threadId: "thread-remote",
      trigger: "user" as const,
      branch: "fix/remote-pr-hover",
      directoryPaths: ["/remote/repo"],
      federationTarget,
    };
    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      request,
    );

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(
      federationMock.remoteBackend.refreshThreadPullRequests,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      trigger: "user",
    });
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      provider: "github.com",
      ghAvailable: true,
      prs: [],
    });
  });

  it.each([true, false])("quietly skips disconnected PR refreshes with remembered navigation support=%s and resumes after reconnect", async (supportsNavigation) => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "pwr_owner" };
    const request = {
      threadId: "thread-remote",
      trigger: "scheduled" as const,
      provider: "gitlab.com",
      branch: "fix/remote-pr-refresh",
      directoryPaths: ["/remote/repo"],
      federationTarget,
    };
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(supportsNavigation);
    registerAppServerIpcHandlers();
    const refresh = () => handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } }, request,
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(refresh()).resolves.toEqual({
        backend: "codex",
        threadId: "thread-remote",
        provider: "gitlab.com",
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "remote_peer_unavailable",
      });
    }
    expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
    expect(mockAppServerLog.info).not.toHaveBeenCalled();
    expect(mockAppServerLog.warn).not.toHaveBeenCalled();
    expect(mockAppServerLog.error).not.toHaveBeenCalled();

    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(true);
    await expect(refresh()).resolves.toMatchObject({ ghAvailable: true });
    expect(federationMock.remoteBackend.refreshThreadPullRequests).toHaveBeenCalledTimes(1);
  });

  it("quietly skips PR refresh when a peer disconnects during the request", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const { FederationPeerUnavailableError } = await import("../federation/federation-peer-unavailable-error");
    const federationTarget = { scope: "remote" as const, instanceId: "pwr_owner" };
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    federationMock.remoteBackend.refreshThreadPullRequests.mockRejectedValueOnce(
      new FederationPeerUnavailableError(federationTarget.instanceId),
    );
    registerAppServerIpcHandlers();

    await expect(handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      { threadId: "thread-remote", branch: "main", directoryPaths: ["/remote/repo"], federationTarget },
    )).resolves.toMatchObject({
      refreshStarted: false,
      skippedReason: "remote_peer_unavailable",
    });
    expect(mockAppServerLog.info).not.toHaveBeenCalled();
    expect(mockAppServerLog.warn).not.toHaveBeenCalled();
    expect(mockAppServerLog.error).not.toHaveBeenCalled();
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
  });

  it("keeps unexpected remote PR failures visible to the caller", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "pwr_owner" };
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    const failure = new Error("Owner PR cache is corrupt");
    federationMock.remoteBackend.refreshThreadPullRequests.mockRejectedValueOnce(failure);
    registerAppServerIpcHandlers();

    await expect(handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      { threadId: "thread-remote", branch: "main", directoryPaths: ["/remote/repo"], federationTarget },
    )).rejects.toBe(failure);
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
  });

  it("skips remote PR refresh when the attached profile lacks navigation support", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "pwr_owner",
    };
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValueOnce(
      false,
    );
    federationMock.runtime.connectedPeerTargets.mockReturnValueOnce([
      {
        target: federationTarget,
        label: "Mac-Mini-M4 / dev",
        capabilities: [],
      },
    ]);
    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      {
        backend: "codex",
        threadId: "thread-remote",
        trigger: "scheduled",
        branch: "fix/remote-pr-refresh",
        directoryPaths: ["/remote/repo"],
        federationTarget,
      },
    );

    expect(
      federationMock.remoteBackend.refreshThreadPullRequests,
    ).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-remote",
      provider: "github.com",
      ghAvailable: false,
      prs: [],
      refreshStarted: false,
      skippedReason: "remote_refresh_unsupported",
    });
    expect(mockAppServerLog.info).toHaveBeenCalledWith(
      "thread PR refresh skipped: attached instance \"Mac-Mini-M4 / dev\" does not support remote PR refresh",
      {
        backend: "codex",
        instanceId: "pwr_owner",
        reason: "missing-thread-navigation-capability",
        threadId: "thread-remote",
      },
    );
  });

  it("degrades missing remote PR refresh methods without surfacing an IPC error", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "pwr_owner",
    };
    federationMock.runtime.connectedPeerTargets.mockReturnValueOnce([
      {
        target: federationTarget,
        label: "Mac-Mini-M4 / default",
        capabilities: ["thread_navigation"],
      },
    ]);
    federationMock.remoteBackend.refreshThreadPullRequests.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "method_not_found: No federation handler registered for backend.refreshThreadPullRequests",
        ),
        { code: "method_not_found" },
      ),
    );
    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      {
        backend: "codex",
        threadId: "thread-remote",
        trigger: "scheduled",
        branch: "fix/remote-pr-refresh",
        directoryPaths: ["/remote/repo"],
        federationTarget,
      },
    );

    expect(response).toMatchObject({
      backend: "codex",
      threadId: "thread-remote",
      refreshStarted: false,
      skippedReason: "remote_refresh_unsupported",
    });
    expect(mockAppServerLog.info).toHaveBeenCalledWith(
      "thread PR refresh skipped: attached instance \"Mac-Mini-M4 / default\" does not support remote PR refresh",
      {
        backend: "codex",
        instanceId: "pwr_owner",
        reason: "remote-method-not-found",
        threadId: "thread-remote",
      },
    );
  });

  it("degrades legacy remote no-owner-PR-refresh-context errors into a clean skip instead of failing IPC", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "pwr_owner",
    };
    federationMock.runtime.connectedPeerTargets.mockReturnValueOnce([
      {
        target: federationTarget,
        label: "Mac-Mini-M4 / default",
        capabilities: ["thread_navigation"],
      },
    ]);
    federationMock.remoteBackend.refreshThreadPullRequests.mockRejectedValueOnce(
      new Error("No owner PR refresh context is available for acp:antigravity:thread-ag."),
    );
    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      { sender: { id: 999 } },
      {
        backend: "acp:antigravity",
        threadId: "thread-ag",
        trigger: "scheduled",
        branch: "main",
        directoryPaths: ["/remote/repo"],
        federationTarget,
      },
    );

    expect(response).toMatchObject({
      backend: "acp:antigravity",
      threadId: "thread-ag",
      ghAvailable: false,
      prs: [],
      refreshStarted: false,
      skippedReason: "no_refresh_context",
    });
  });

  it("routes federated remote thread PR refresh to the owning peer when it has no local owner context and skips cleanly without treating it as deleted", async () => {
    const {
      NAVIGATION_REFRESH_THREAD_PRS_CHANNEL,
    } = await import("../../shared/ipc");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const registry = getDesktopBackendRegistry() as unknown as {
      getThreadInfo: (ref: { backend: string; threadId: string }) => unknown;
    };
    const previousInfo = registry.getThreadInfo;
    const ownerTarget = { scope: "remote" as const, instanceId: "pwr_m5_max" };
    try {
      // Non-owning peer has no local thread row or PR refresh context for this remote thread.
      registry.getThreadInfo = () => undefined;
      federationMock.runtime.connectedPeerTargets.mockReturnValue([
        {
          target: ownerTarget,
          label: "Harold-MBP-M5-Max / default",
          capabilities: ["thread_navigation"],
        },
      ]);
      registerAppServerIpcHandlers();

      // 1. Connected owner with PR context answers via Federation RPC.
      federationMock.remoteBackend.refreshThreadPullRequests.mockResolvedValueOnce({
        backend: "claude",
        threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        provider: "github.com",
        ghAvailable: true,
        prs: [],
      });
      await expect(
        handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
          { sender: { id: 101 } },
          {
            backend: "claude",
            threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
            trigger: "scheduled",
            branch: "feat/dormer-v3",
            directoryPaths: ["/Users/harold/pwrdrvr/PwrAgnt"],
            federationTarget: ownerTarget,
          },
        ),
      ).resolves.toMatchObject({
        backend: "claude",
        threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        ghAvailable: true,
      });
      expect(federationMock.remoteBackend.refreshThreadPullRequests).toHaveBeenCalledWith({
        backend: "claude",
        threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        trigger: "scheduled",
      });

      // 2. Connected owner throwing legacy missing-context error degrades to no_refresh_context (not thread_not_found).
      federationMock.remoteBackend.refreshThreadPullRequests.mockRejectedValueOnce(
        new Error("No owner PR refresh context is available for claude:38b9a621-44ce-41bd-a9ce-2e9ccf685777."),
      );
      await expect(
        handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
          { sender: { id: 101 } },
          {
            backend: "claude",
            threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
            trigger: "scheduled",
            branch: "feat/dormer-v3",
            directoryPaths: ["/Users/harold/pwrdrvr/PwrAgnt"],
            federationTarget: ownerTarget,
          },
        ),
      ).resolves.toMatchObject({
        backend: "claude",
        threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "no_refresh_context",
      });

      // 3. Disconnected owner skips transiently as remote_peer_unavailable without throwing or marking deleted.
      federationMock.runtime.connectedPeerTargets.mockReturnValue([]);
      await expect(
        handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
          { sender: { id: 101 } },
          {
            backend: "claude",
            threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
            trigger: "scheduled",
            branch: "feat/dormer-v3",
            directoryPaths: ["/Users/harold/pwrdrvr/PwrAgnt"],
            federationTarget: ownerTarget,
          },
        ),
      ).resolves.toMatchObject({
        backend: "claude",
        threadId: "38b9a621-44ce-41bd-a9ce-2e9ccf685777",
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "remote_peer_unavailable",
      });
    } finally {
      registry.getThreadInfo = previousInfo;
    }
  });

  it("returns thread_not_found or no_refresh_context from refreshOwnedThreadPullRequests instead of throwing", async () => {
    const { appServerService } = await import("../app-server/desktop-app-server-service");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const registry = getDesktopBackendRegistry() as unknown as {
      getThreadInfo: (ref: { backend: string; threadId: string }) => unknown;
    };
    const previousInfo = registry.getThreadInfo;
    try {
      registry.getThreadInfo = () => undefined;
      await expect(
        appServerService.refreshOwnedThreadPullRequests({
          backend: "claude",
          threadId: "deleted-38b9a621",
          trigger: "scheduled",
        }),
      ).resolves.toMatchObject({
        backend: "claude",
        threadId: "deleted-38b9a621",
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "thread_not_found",
      });

      registry.getThreadInfo = () => ({
        backend: "acp:antigravity",
        id: "ag-thread-1",
        archived: false,
      });
      await expect(
        appServerService.refreshOwnedThreadPullRequests({
          backend: "acp:antigravity",
          threadId: "ag-thread-1",
          trigger: "scheduled",
        }),
      ).resolves.toMatchObject({
        backend: "acp:antigravity",
        threadId: "ag-thread-1",
        ghAvailable: false,
        prs: [],
        refreshStarted: false,
        skippedReason: "no_refresh_context",
      });
    } finally {
      registry.getThreadInfo = previousInfo;
    }
  });

  it("routes remote working-state hover refreshes to the thread-owning instance", async () => {
    const {
      NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
    } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "pwr_owner" };
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    registerAppServerIpcHandlers();

    await expect(handlers.get(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL)?.(
      { sender: { id: 999 } },
      { backend: "claude", threadId: "thread-remote", trigger: "user", federationTarget },
    )).resolves.toEqual({ scheduled: true });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(federationTarget);
    expect(
      federationMock.remoteBackend.refreshThreadGitWorkingState,
    ).toHaveBeenCalledExactlyOnceWith({
      backend: "claude",
      threadId: "thread-remote",
      trigger: "user",
    });
    expect(scheduleWorktreeGitWorkingStateRefresh).not.toHaveBeenCalled();
  });

  it("refuses an untargeted working-state refresh from a remote window", async () => {
    const {
      NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
    } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();

    await expect(handlers.get(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL)?.(
      { sender: { id: 999 } },
      { backend: "codex", threadId: "thread-remote", trigger: "user" },
    )).rejects.toThrow(/owning instance/);
    expect(federationMock.remoteBackend.refreshThreadGitWorkingState).not.toHaveBeenCalled();
    expect(scheduleWorktreeGitWorkingStateRefresh).not.toHaveBeenCalled();
  });

  it("quietly skips remote working-state refreshes the owner cannot take", async () => {
    const {
      NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
    } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "pwr_owner" };
    const request = { backend: "codex", threadId: "thread-remote", trigger: "user", federationTarget };
    registerAppServerIpcHandlers();
    const refresh = () => handlers.get(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL)?.(
      { sender: { id: 999 } }, request,
    );

    // Disconnected owner.
    await expect(refresh()).resolves.toEqual({ scheduled: false });
    expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();

    // An owner from before the method existed.
    federationMock.runtime.connectedPeerTargets.mockReturnValue([
      { target: federationTarget, label: "Owner", capabilities: ["thread_navigation"] },
    ]);
    federationMock.remoteBackend.refreshThreadGitWorkingState.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "method_not_found: No federation handler registered for backend.refreshThreadGitWorkingState",
        ),
        { code: "method_not_found" },
      ),
    );
    await expect(refresh()).resolves.toEqual({ scheduled: false });
    expect(scheduleWorktreeGitWorkingStateRefresh).not.toHaveBeenCalled();
    expect(mockAppServerLog.warn).not.toHaveBeenCalled();
    expect(mockAppServerLog.error).not.toHaveBeenCalled();
  });

  it("resolves federated PR refresh inputs from the owner's thread state", async () => {
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-owner",
        title: "Owner thread",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [
          {
            id: "directory:/owner/repo",
            kind: "local",
            label: "repo",
            path: "/owner/repo",
          },
        ],
        gitBranch: "owner/authoritative-branch",
        updatedAt: 2_000,
      },
    ] as never);
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    detectPullRequestsForThread.mockClear();

    const refreshFromOwnerState =
      setThreadPullRequestRefreshHandler.mock.calls.at(-1)?.[0];
    await refreshFromOwnerState({
      backend: "codex",
      threadId: "thread-owner",
      trigger: "user",
      branch: "viewer/stale-branch",
      directoryPaths: ["/viewer/unrelated-repo"],
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "owner/authoritative-branch",
        directoryPaths: ["/owner/repo"],
        allowPrimedBranchLookup: false,
      });
    });
  });

  it("runs a viewer's working-state hover refresh through the owner's Git info store", async () => {
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-owner",
        title: "Owner thread",
        titleSource: "explicit",
        source: "claude",
        projectKey: "/owner/worktree",
        linkedDirectories: [],
        updatedAt: 2_000,
      },
    ] as never);
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    scheduleWorktreeGitWorkingStateRefresh.mockClear();

    const refreshFromViewer =
      setThreadGitWorkingStateRefreshHandler.mock.calls.at(-1)?.[0];
    await expect(refreshFromViewer({
      backend: "claude",
      threadId: "thread-owner",
      trigger: "user",
    })).resolves.toEqual({ scheduled: true });

    expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
    expect(scheduleWorktreeGitWorkingStateRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: "/owner/worktree", userAction: true }),
    );
  });

  it("publishes a successful provider while retaining failed-provider status and freshness", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const oldObservedAt = Date.now() - 120_000;
    const github = githubPr({ number: 433, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/433" });
    const gitlab = { ...github, provider: "gitlab.com", number: 17,
      url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/17" };
    const updatedGithub = { ...github, state: "passing" as const, checkState: "passing" as const };
    getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId: "thread-1", executionMode: "default",
      extraLinkedDirectories: [], prs: [github, gitlab], prsFetchedAt: oldObservedAt });
    detectPullRequestsForThread.mockImplementationOnce(async (params) => {
      params?.onProviderFailure?.();
      return [updatedGithub];
    });
    fetchPullRequestByUrl.mockRejectedValueOnce(new Error("GitLab unavailable"));
    registerAppServerIpcHandlers();
    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, {
      backend: "codex", threadId: "thread-1", trigger: "user", branch: "feature", directoryPaths: ["/repo"],
    });
    await vi.waitFor(() => expect(setThreadPullRequests).toHaveBeenCalledWith(expect.objectContaining({
      fetchedAt: oldObservedAt,
      prs: expect.arrayContaining([expect.objectContaining(updatedGithub), expect.objectContaining(gitlab)]),
    })));
    expect(writePrStatusCacheEntries).toHaveBeenCalledWith([expect.objectContaining({
      pr: expect.objectContaining(updatedGithub), fetchedAt: expect.any(Number),
    })]);
    expect(writePrLookupCacheEntry).not.toHaveBeenCalled();
  });

  it("returns known PR chips immediately and refreshes mixed terminal/non-terminal state in the background", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "fix/desktop-source-link-goto",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "fix/desktop-source-link-goto",
      directoryPaths: ["/repo"],
    });
    const stalePassingPr = githubPr({
      number: 433,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/433",
    });
    const mergedPr = githubPr({
      number: 430,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "merged",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/430",
    });
    const refreshedPrs: PrSummary[] = [
      githubPr({
        number: stalePassingPr.number,
        org: stalePassingPr.org,
        repo: stalePassingPr.repo,
        state: "merged",
        url: stalePassingPr.url,
      }),
      mergedPr,
    ];
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePassingPr, mergedPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce(refreshedPrs);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [stalePassingPr, mergedPr],
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/desktop-source-link-goto",
        directoryPaths: ["/repo"],
        allowPrimedBranchLookup: false,
      });
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: refreshedPrs,
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: refreshedPrs,
        },
      },
    });
    expect(writePrStatusCacheEntries).toHaveBeenCalledWith([
      {
        provider: "github.com",
        prKey: "github.com/pwrdrvr/pwragent#433",
        fetchedAt: expect.any(Number),
        pr: refreshedPrs[0],
      },
      {
        provider: "github.com",
        prKey: "github.com/pwrdrvr/pwragent#430",
        fetchedAt: expect.any(Number),
        pr: refreshedPrs[1],
      },
    ]);
  });

  it("persists the linked directory that discovered a reviewable PR", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-worktree-pr",
      trigger: "user",
      branch: "fix/worktree-review",
      directoryPaths: ["/repo/worktrees/review"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: request.backend,
      threadId: request.threadId,
      branch: request.branch,
      directoryPaths: request.directoryPaths,
    });
    const discoveredPr = githubPr({
      number: 1849,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      headSha: "a".repeat(40),
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1849",
    });
    getThreadOverlayState.mockResolvedValueOnce(undefined);
    detectPullRequestsForThread.mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();
    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: request.threadId,
        prs: [{
          ...discoveredPr,
          commitShas: undefined,
          linkedDirectoryPaths: request.directoryPaths,
        }],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
  });

  it("does not associate a discovered PR with sibling repositories", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-multi-repository-pr",
      trigger: "user",
      branch: "fix/shared-branch-name",
      directoryPaths: ["/repo/catalog-service", "/repo/deployment-fixtures"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: request.backend,
      threadId: request.threadId,
      branch: request.branch,
      directoryPaths: request.directoryPaths,
    });
    const discoveredPr = githubPr({
      number: 1854,
      org: "ExampleOrg",
      repo: "catalog-service",
      state: "passing",
      headSha: "b".repeat(40),
      linkedDirectoryPaths: [request.directoryPaths[0]!],
      url: "https://github.com/ExampleOrg/catalog-service/pull/1854",
    });
    getThreadOverlayState.mockResolvedValueOnce(undefined);
    detectPullRequestsForThread.mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();
    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: request.threadId,
        prs: [{
          ...discoveredPr,
          commitShas: undefined,
        }],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
  });

  it.each(["user", "scheduled", "post-turn"] as const)("evaluates Auto-fix immediately after a %s lookup discovers a conflict", async (trigger) => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL, APP_SERVER_GET_PR_ACTIVITY_CHANNEL } = await import("../../shared/ipc");
    const conflict = githubPr({ number: 2359, org: "pwrdrvr", repo: "PwrAgent", state: "passing",
      headSha: "a".repeat(40), mergeState: "conflicting", url: "https://github.com/pwrdrvr/PwrAgent/pull/2359" });
    getPrAutoDispatchCandidateWinner.mockResolvedValue({ backend: "codex", threadId: "thread-lookup" } as never);
    detectPullRequestsForThread.mockResolvedValueOnce([conflict]);
    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    // Wait for settings initialization, without running a polling tick.
    const inspect = setThreadPrAutoDispatchHandler.mock.calls.at(-1)?.[0].inspect;
    await vi.waitFor(async () => expect(await inspect?.({ backend: "codex", threadId: "thread-lookup" }))
      .toMatchObject({ autoFixAllowed: true, backgroundPollingEnabled: true }));
    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, {
      backend: "codex", threadId: "thread-lookup", trigger, branch: "feature", directoryPaths: ["/repo"],
    });
    await vi.waitFor(() => expect(scheduleThreadPrAutoDispatch).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-lookup", pending: expect.objectContaining({ eventKinds: ["merge-conflict"] }),
      allowCancelledRearm: false,
    })));
    const activity = await handlers.get(APP_SERVER_GET_PR_ACTIVITY_CHANNEL)?.({});
    expect(activity).toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({
        category: "check", source: `thread lookup (${trigger})`, tone: "error",
        message: "Merge conflict, checks passing",
      })]),
      monitoring: {
        pollingBudget: { capacity: 120, refillPerMinute: 40 },
        repairBudget: expect.objectContaining({ capacity: expect.any(Number) }),
      },
    });
  });

  it("logs user-triggered PR refresh decisions and background completion with PR ids", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "019ed359-0b92-7ca2-ae05-a5837cc80df8",
      trigger: "user",
      branch: "fix/live-diff-activity-normalization",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: request.threadId,
      branch: request.branch,
      directoryPaths: request.directoryPaths,
    });
    const stalePr = githubPr({
      number: 845,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/845",
    });
    const passingPr = githubPr({
      number: 845,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/845",
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: request.threadId,
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([passingPr]);

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    expect(mockAppServerLog.debug).toHaveBeenCalledWith(
      "threadPullRequestsRefresh:requested",
      expect.objectContaining({
        branch: "fix/live-diff-activity-normalization",
        previousPrIds: ["github.com/pwrdrvr/pwragent#845"],
        threadId: "019ed359-0b92-7ca2-ae05-a5837cc80df8",
        trigger: "user",
      }),
    );
    expect(mockAppServerLog.debug).toHaveBeenCalledWith(
      "threadPullRequestsRefresh:background-start",
      expect.objectContaining({
        previousPrIds: ["github.com/pwrdrvr/pwragent#845"],
        threadId: "019ed359-0b92-7ca2-ae05-a5837cc80df8",
        trigger: "user",
      }),
    );
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/live-diff-activity-normalization",
        directoryPaths: ["/repo"],
        allowPrimedBranchLookup: false,
      });
    });
    await vi.waitFor(() => {
      expect(mockAppServerLog.debug).toHaveBeenCalledWith(
        "threadPullRequestsRefresh:background-complete",
        expect.objectContaining({
          changedThreadCount: 1,
          fetchedPrIds: ["github.com/pwrdrvr/pwragent#845"],
          previousPrIds: ["github.com/pwrdrvr/pwragent#845"],
          fetchedPrStatuses: [
            {
              prKey: "github.com/pwrdrvr/pwragent#845",
              checkState: "passing",
              checksStillRunning: false,
              lifecycleState: "open",
              mergeState: "unknown",
              reviewState: "ready_for_review",
              commitCount: 0,
            },
          ],
          subscriberCount: 1,
          threadId: "019ed359-0b92-7ca2-ae05-a5837cc80df8",
          trigger: "user",
        }),
      );
    });
    expect(mockAppServerLog.info).toHaveBeenCalledWith(
      "pr status transition",
      expect.objectContaining({
        changes: { checkState: "pending→passing" },
        observedAt: expect.any(Number),
        prKey: "github.com/pwrdrvr/pwragent#845",
        source: "thread-lookup:user",
      }),
    );
  });

  it("orders thread lookup observations by request start time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(3_000_000);
      const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
      const request = {
        backend: "codex",
        threadId: "thread-request-order",
        trigger: "user",
        branch: "fix/request-order",
        directoryPaths: ["/repo"],
      } satisfies RefreshThreadPullRequestsRequest;
      const requestKey = buildThreadPrRequestKey({
        backend: "codex",
        threadId: request.threadId,
        branch: request.branch,
        directoryPaths: request.directoryPaths,
      });
      const stalePr = githubPr({
        number: 846,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "passing",
        mergeState: "mergeable",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/846",
      });
      const freshPr = { ...stalePr, mergeState: "conflicting" as const };
      let resolveFetch: ((prs: PrSummary[]) => void) | undefined;

      getThreadOverlayState.mockResolvedValueOnce({
        backend: "codex",
        threadId: request.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [stalePr],
        prsFetchedAt: 2_000_000,
        prsRefreshKey: requestKey,
      });
      detectPullRequestsForThread.mockImplementationOnce(
        async () => await new Promise<PrSummary[]>((resolve) => {
          resolveFetch = resolve;
        }),
      );

      registerAppServerIpcHandlers();
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledOnce();
      });

      vi.setSystemTime(3_005_000);
      resolveFetch?.([freshPr]);

      await vi.waitFor(() => {
        expect(setThreadPullRequests).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: request.threadId,
            fetchedAt: 3_000_000,
          }),
        );
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an older PR lookup that finishes after a newer lookup", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(4_000_000);
      const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
      const stalePr = githubPr({
        number: 847,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "passing",
        mergeState: "mergeable",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/847",
      });
      const freshPr = { ...stalePr, mergeState: "conflicting" as const };
      const requests = ["/repo/older", "/repo/newer"].map((directoryPath, index) => ({
        backend: "codex" as const,
        threadId: `thread-request-order-${index}`,
        trigger: "user" as const,
        branch: "fix/request-order",
        directoryPaths: [directoryPath],
      }));
      const resolveFetches: Array<(prs: PrSummary[]) => void> = [];

      getThreadOverlayState.mockImplementation(async ({ threadId }) => {
        const request = requests.find((candidate) => candidate.threadId === threadId);
        if (!request) {
          return null;
        }
        return {
          backend: "codex",
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
          prs: [stalePr],
          prsFetchedAt: 3_000_000,
          prsRefreshKey: buildThreadPrRequestKey(request),
        };
      });
      detectPullRequestsForThread.mockImplementation(
        async () => await new Promise<PrSummary[]>((resolve) => {
          resolveFetches.push(resolve);
        }),
      );

      registerAppServerIpcHandlers();
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, requests[0]);
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, requests[1]);
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(2);

      resolveFetches[1]?.([freshPr]);
      await vi.waitFor(() => {
        expect(mockAppServerLog.info).toHaveBeenCalledWith(
          "pr status transition",
          expect.objectContaining({
            changes: { mergeState: "mergeable→conflicting" },
            observedAt: 4_000_001,
            source: "thread-lookup:user",
          }),
        );
      });

      resolveFetches[0]?.([stalePr]);
      // The losing observation is dropped quietly: one aggregated debug line,
      // never a per-PR info line, so a boot that reconciles hundreds of cached
      // PRs does not bury the log.
      await vi.waitFor(() => {
        expect(mockAppServerLog.debug).toHaveBeenCalledWith(
          "pr status observations ignored as stale",
          expect.objectContaining({
            observedAt: 4_000_000,
            staleCount: 1,
            prKeys: ["github.com/pwrdrvr/pwragent#847"],
            source: "thread-lookup:user",
          }),
        );
      });
      expect(mockAppServerLog.info).not.toHaveBeenCalledWith(
        "pr status observation ignored",
        expect.anything(),
      );
      expect(setThreadPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thread-request-order-0",
          prs: [freshPr],
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves the same canonical PR state across different thread overlays", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const stalePr = githubPr({
      number: 727,
      org: "OpenAI",
      repo: "codex",
      state: "pending",
      url: "https://github.com/OpenAI/codex/pull/727",
    });
    const passingPr = githubPr({
      number: stalePr.number,
      org: stalePr.org,
      repo: stalePr.repo,
      state: "passing",
      url: stalePr.url,
    });
    const baseRequest = {
      backend: "codex",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    } satisfies Omit<RefreshThreadPullRequestsRequest, "threadId">;
    const threadOneRequest = {
      ...baseRequest,
      trigger: "user",
      threadId: "019eb2a0-734b-7503-b0b8-9d3fa56203ba",
    } satisfies RefreshThreadPullRequestsRequest;
    const threadTwoRequest = {
      ...baseRequest,
      threadId: "019eb2e4-840b-7fb1-979c-af66091712c0",
    } satisfies RefreshThreadPullRequestsRequest;
    const threadOneRequestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: threadOneRequest.threadId,
      branch: baseRequest.branch,
      directoryPaths: baseRequest.directoryPaths,
    });
    const threadTwoRequestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: threadTwoRequest.threadId,
      branch: baseRequest.branch,
      directoryPaths: baseRequest.directoryPaths,
    });
    getThreadOverlayState
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: threadOneRequest.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [stalePr],
        prsFetchedAt: Date.now() - 120_000,
        prsRefreshKey: threadOneRequestKey,
      })
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: threadTwoRequest.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [stalePr],
        prsFetchedAt: Date.now() - 120_000,
        prsRefreshKey: threadTwoRequestKey,
      });
    detectPullRequestsForThread.mockResolvedValueOnce([passingPr]);

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      threadOneRequest,
    );
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: threadOneRequest.threadId,
          prs: [passingPr],
        }),
      );
    });

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      threadTwoRequest,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: threadTwoRequest.threadId,
      provider: "github.com",
      ghAvailable: true,
      prs: [passingPr],
    });
    expect(detectPullRequestsForThread).toHaveBeenCalledOnce();
  });

  it("never shares one thread's PR history with another thread on the same branch and checkout", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    // An older thread worked on a feature branch in the primary checkout,
    // kept that PR as history, and the checkout is now back on main.
    const historyPr = githubPr({
      number: 81,
      org: "pwrdrvr",
      repo: "PwrSuiteLab",
      state: "merged",
      headRefName: "fix/control-admission-guidance-build-identity",
      url: "https://github.com/pwrdrvr/PwrSuiteLab/pull/81",
    });
    const baseRequest = {
      backend: "codex",
      trigger: "scheduled",
      branch: "main",
      directoryPaths: ["/repo"],
    } satisfies Omit<RefreshThreadPullRequestsRequest, "threadId">;
    const olderRequest = {
      ...baseRequest,
      threadId: "older-thread",
    } satisfies RefreshThreadPullRequestsRequest;
    const newRequest = {
      ...baseRequest,
      threadId: "new-thread",
    } satisfies RefreshThreadPullRequestsRequest;
    getThreadOverlayState.mockImplementation(async (request: { threadId: string }) =>
      request.threadId === olderRequest.threadId
        ? {
            backend: "codex",
            threadId: olderRequest.threadId,
            executionMode: "default",
            extraLinkedDirectories: [],
            prs: [historyPr],
            prsFetchedAt: Date.now(),
            prsRefreshKey: buildThreadPrRequestKey({
              backend: "codex",
              threadId: olderRequest.threadId,
              branch: "main",
              directoryPaths: ["/repo"],
            }),
          }
        : undefined);
    // A default-branch lookup attaches nothing.
    detectPullRequestsForThread.mockResolvedValue([]);

    registerAppServerIpcHandlers();

    const olderResponse = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      olderRequest,
    ) as RefreshThreadPullRequestsResponse;
    expect(olderResponse.prs.map((pr) => pr.number)).toEqual([81]);

    const newResponse = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      newRequest,
    ) as RefreshThreadPullRequestsResponse;
    // Let the new thread's own background lookup answer and persist.
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: newRequest.threadId }),
      );
    });

    expect(newResponse.prs).toEqual([]);
    expect(setThreadPullRequests).not.toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: newRequest.threadId,
        prs: expect.arrayContaining([expect.objectContaining({ number: 81 })]),
      }),
    );
  });

  it("hydrates canonical PR state from persisted cache without scheduled GitHub refresh", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const stalePr = githubPr({
      number: 727,
      org: "OpenAI",
      repo: "codex",
      state: "pending",
      url: "https://github.com/OpenAI/codex/pull/727",
    });
    const cachedPr = githubPr({
      number: stalePr.number,
      org: stalePr.org,
      repo: stalePr.repo,
      state: "passing",
      url: stalePr.url,
    });
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "scheduled",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    const lookupKey = buildPrLookupKey({
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/openai/codex#727": {
        provider: "github.com",
        prKey: "github.com/openai/codex#727",
        fetchedAt: Date.now() - 120_000,
        pr: cachedPr,
      },
    });
    readPrLookupCache.mockResolvedValueOnce({
      [lookupKey]: {
        lookupKey,
        provider: "github.com",
        branch: "hot-cpu-capture-presets",
        directoryPaths: ["/repo"],
        fetchedAt: Date.now(),
        prs: [cachedPr],
      },
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePr],
      prsFetchedAt: Date.now() - 300_000,
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [cachedPr],
    });
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
  });

  it("skips user-triggered PR refresh when the persisted cache was fetched recently", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const cachedPr = githubPr({
      number: 727,
      org: "OpenAI",
      repo: "codex",
      state: "passing",
      url: "https://github.com/OpenAI/codex/pull/727",
    });
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    const lookupKey = buildPrLookupKey({
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/openai/codex#727": {
        provider: "github.com",
        prKey: "github.com/openai/codex#727",
        fetchedAt: Date.now(),
        pr: cachedPr,
      },
    });
    readPrLookupCache.mockResolvedValueOnce({
      [lookupKey]: {
        lookupKey,
        provider: "github.com",
        branch: "hot-cpu-capture-presets",
        directoryPaths: ["/repo"],
        fetchedAt: Date.now(),
        prs: [cachedPr],
      },
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [cachedPr],
      prsFetchedAt: Date.now(),
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [cachedPr],
    });
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
  });

  it("persists fresh lookup-cache hits to the requesting thread overlay", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const cachedPr = githubPr({
      number: 727,
      org: "OpenAI",
      repo: "codex",
      state: "passing",
      url: "https://github.com/OpenAI/codex/pull/727",
    });
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "scheduled",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    const fetchedAt = Date.now();
    const lookupKey = buildPrLookupKey({
      branch: "hot-cpu-capture-presets",
      directoryPaths: ["/repo"],
    });
    readPrLookupCache.mockResolvedValueOnce({
      [lookupKey]: {
        lookupKey,
        provider: "github.com",
        branch: "hot-cpu-capture-presets",
        directoryPaths: ["/repo"],
        fetchedAt,
        prs: [cachedPr],
      },
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [],
      prsFetchedAt: Date.now() - 300_000,
      prsRefreshKey: JSON.stringify({
        lookupVersion: 3,
        backend: "codex",
        threadId: "thread-1",
        provider: "github.com",
        branch: "old-branch",
        directoryPaths: ["/repo"],
      }),
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [cachedPr],
    });
    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
    expect(setThreadPullRequests).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      prs: [cachedPr],
      fetchedAt,
      refreshKey: requestKey,
    });
  });

  it("coalesces concurrent first-time PR lookups for the same branch and directories", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const firstRequest = {
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/pr-chip",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const secondRequest = {
      ...firstRequest,
      threadId: "thread-2",
    } satisfies RefreshThreadPullRequestsRequest;
    const fetchedPrs: PrSummary[] = [
      githubPr({
        number: 249,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "passing",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/249",
      }),
    ];
    let resolveFetch: ((prs: PrSummary[]) => void) | undefined;
    detectPullRequestsForThread.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    registerAppServerIpcHandlers();

    const handler = handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)!;
    const first = handler({}, firstRequest);
    const second = handler({}, secondRequest);
    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        backend: "codex",
        threadId: "thread-1",
        provider: "github.com",
        ghAvailable: true,
        prs: [],
      },
      {
        backend: "codex",
        threadId: "thread-2",
        provider: "github.com",
        ghAvailable: true,
        prs: [],
      },
    ]);
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledOnce();
    });
    resolveFetch?.(fetchedPrs);

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledTimes(2);
    });
    expect(setThreadPullRequests).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-1",
        prs: fetchedPrs,
      }),
    );
    expect(setThreadPullRequests).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-2",
        prs: fetchedPrs,
      }),
    );
  });

  it("queues an authoritative refresh behind a pending scheduled lookup", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const scheduledRequest = {
      backend: "codex",
      threadId: "thread-scheduled",
      trigger: "scheduled",
      branch: "feat/pr-chip",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const userRequest = {
      ...scheduledRequest,
      threadId: "thread-user",
      trigger: "user",
    } satisfies RefreshThreadPullRequestsRequest;
    const primedPr = githubPr({
      number: 250,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      mergeState: "mergeable",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/250",
    });
    const authoritativePr = {
      ...primedPr,
      mergeState: "conflicting" as const,
    };
    const resolveFetches: Array<(prs: PrSummary[]) => void> = [];
    detectPullRequestsForThread.mockImplementation(
      async () => await new Promise<PrSummary[]>((resolve) => {
        resolveFetches.push(resolve);
      }),
    );

    registerAppServerIpcHandlers();
    const handler = handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)!;
    await handler({}, scheduledRequest);
    await handler({}, userRequest);

    expect(detectPullRequestsForThread).toHaveBeenCalledOnce();
    resolveFetches[0]?.([primedPr]);

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(2);
    });
    expect(detectPullRequestsForThread).toHaveBeenLastCalledWith({
      fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
      branch: "feat/pr-chip",
      directoryPaths: ["/repo"],
      allowPrimedBranchLookup: false,
    });
    expect(setThreadPullRequests).not.toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-user",
        prs: [primedPr],
      }),
    );

    resolveFetches[1]?.([authoritativePr]);
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thread-user",
          prs: [authoritativePr],
        }),
      );
    });
  });

  it("refreshes retained PRs from all subscribers on a coalesced lookup", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const baseRequest = {
      backend: "codex",
      branch: "codex/reused-branch",
      directoryPaths: ["/repo"],
    } satisfies Omit<RefreshThreadPullRequestsRequest, "threadId">;
    const firstRequest = {
      ...baseRequest,
      threadId: "thread-1",
    } satisfies RefreshThreadPullRequestsRequest;
    const secondRequest = {
      ...baseRequest,
      threadId: "thread-2",
    } satisfies RefreshThreadPullRequestsRequest;
    const firstRequestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: firstRequest.threadId,
      branch: baseRequest.branch,
      directoryPaths: baseRequest.directoryPaths,
    });
    const secondRequestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: secondRequest.threadId,
      branch: baseRequest.branch,
      directoryPaths: baseRequest.directoryPaths,
    });
    const firstStalePr = githubPr({
      number: 255,
      org: "ExampleOrg",
      repo: "ExampleApp",
      state: "passing",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
    });
    const secondStalePr = githubPr({
      number: 256,
      org: "ExampleOrg",
      repo: "ExampleApp",
      state: "pending",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/256",
    });
    const firstMergedPr = githubPr({
      ...firstStalePr,
      state: "passing",
      lifecycleState: "merged",
    });
    const secondMergedPr = githubPr({
      ...secondStalePr,
      state: "passing",
      lifecycleState: "merged",
    });
    const firstStaleFetchedAt = Date.now() - 120_001;
    const secondStaleFetchedAt = firstStaleFetchedAt + 1;
    let releasePrLookupCache: (() => void) | undefined;
    readPrLookupCache.mockImplementationOnce(
      () => new Promise((resolve) => {
        releasePrLookupCache = () => resolve({});
      }),
    );
    getThreadOverlayState
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: firstRequest.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [firstStalePr],
        prsFetchedAt: firstStaleFetchedAt,
        prsRefreshKey: firstRequestKey,
      })
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: secondRequest.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: [secondStalePr],
        prsFetchedAt: secondStaleFetchedAt,
        prsRefreshKey: secondRequestKey,
      });
    let resolveFetch: ((prs: PrSummary[]) => void) | undefined;
    detectPullRequestsForThread.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );
    fetchPullRequestByUrl.mockImplementation(async ({ url }: { url: string }) => {
      if (url.endsWith("/255")) return firstMergedPr;
      if (url.endsWith("/256")) return secondMergedPr;
      return undefined;
    });

    registerAppServerIpcHandlers();

    const handler = handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)!;
    const first = handler({}, firstRequest);
    await vi.waitFor(() => {
      expect(readPrLookupCache).toHaveBeenCalledOnce();
    });
    const second = handler({}, secondRequest);
    await vi.waitFor(() => {
      expect(getThreadOverlayState).toHaveBeenCalledTimes(2);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(isGhAvailable).not.toHaveBeenCalled();
    releasePrLookupCache?.();
    await expect(Promise.all([first, second])).resolves.toEqual([
      {
        backend: "codex",
        threadId: "thread-1",
        provider: "github.com",
        ghAvailable: true,
        prs: [firstStalePr],
      },
      {
        backend: "codex",
        threadId: "thread-2",
        provider: "github.com",
        ghAvailable: true,
        prs: [secondStalePr],
      },
    ]);
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledOnce();
    });
    resolveFetch?.([]);

    await vi.waitFor(() => {
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo",
          url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
        }),
      );
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo",
          url: "https://github.com/ExampleOrg/ExampleApp/pull/256",
        }),
      );
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [firstMergedPr],
        fetchedAt: expect.any(Number),
        refreshKey: firstRequestKey,
      });
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-2",
        prs: [secondMergedPr],
        fetchedAt: expect.any(Number),
        refreshKey: secondRequestKey,
      });
    });
  });

  it("returns recent cached empty PR lookups without hitting GitHub", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/no-pr-yet",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/no-pr-yet",
      directoryPaths: ["/repo"],
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [],
      prsFetchedAt: Date.now(),
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
    expect(setThreadPullRequests).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [],
    });
  });

  it("returns stale cached empty PR lookups immediately and refreshes them in the background", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/no-pr-yet",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/no-pr-yet",
      directoryPaths: ["/repo"],
    });
    const fetchedPrs: PrSummary[] = [
      githubPr({
        number: 438,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "pending",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/438",
      }),
    ];
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce(fetchedPrs);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [],
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thread-1",
          prs: fetchedPrs,
        }),
      );
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: fetchedPrs,
        },
      },
    });
  });

  it("appends newly discovered PRs to the thread PR history", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "feat/reused-branch",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/reused-branch",
      directoryPaths: ["/repo"],
    });
    const previousPr = githubPr({
      number: 720,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "merged",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/720",
    });
    const discoveredPr = githubPr({
      number: 737,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Retain thread pull request history",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/737",
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [previousPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [previousPr],
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [previousPr, discoveredPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [previousPr, discoveredPr],
        },
      },
    });
  });

  it("publishes the store-filtered PR list after background refreshes", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "feat/detached-pr",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/detached-pr",
      directoryPaths: ["/repo"],
    });
    const previousPr = githubPr({
      number: 910,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/910",
    });
    const detachedPr = githubPr({
      number: 911,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/911",
    });
    const discoveredPr = githubPr({
      number: 912,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/912",
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      detachedPrKeys: ["github.com/pwrdrvr/pwragent#911"],
      prs: [previousPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([detachedPr, discoveredPr]);
    setThreadPullRequests.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [previousPr, discoveredPr],
      prsFetchedAt: Date.now(),
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [previousPr, detachedPr, discoveredPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [previousPr, discoveredPr],
        },
      },
    });
  });

  it("returns and publishes the store-filtered PR list for lookup-cache hits", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "feat/cached-detached-pr",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/cached-detached-pr",
      directoryPaths: ["/repo"],
    });
    const lookupKey = buildPrLookupKey({
      branch: "feat/cached-detached-pr",
      directoryPaths: ["/repo"],
    });
    const previousPr = githubPr({
      number: 920,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/920",
    });
    const detachedPr = githubPr({
      number: 921,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/921",
    });
    const cachedPr = githubPr({
      number: 922,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/922",
    });
    const fetchedAt = Date.now();
    readPrLookupCache.mockResolvedValueOnce({
      [lookupKey]: {
        lookupKey,
        provider: "github.com",
        branch: "feat/cached-detached-pr",
        directoryPaths: ["/repo"],
        fetchedAt,
        prs: [detachedPr, cachedPr],
      },
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      detachedPrKeys: ["github.com/pwrdrvr/pwragent#921"],
      prs: [previousPr],
      prsFetchedAt: fetchedAt - 120_000,
      prsRefreshKey: "old-refresh-key",
    });
    setThreadPullRequests.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [previousPr, cachedPr],
      prsFetchedAt: fetchedAt,
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [previousPr, cachedPr],
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [previousPr, cachedPr],
        },
      },
    });
  });

  it("keeps detached PRs hidden when gh is unavailable and lookup cache still has them", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "feat/cached-detached-pr",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const lookupKey = buildPrLookupKey({
      branch: "feat/cached-detached-pr",
      directoryPaths: ["/repo"],
    });
    const previousPr = githubPr({
      number: 920,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/920",
    });
    const detachedPr = githubPr({
      number: 921,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/921",
    });
    const cachedPr = githubPr({
      number: 922,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/922",
    });
    readPrLookupCache.mockResolvedValueOnce({
      [lookupKey]: {
        lookupKey,
        provider: "github.com",
        branch: "feat/cached-detached-pr",
        directoryPaths: ["/repo"],
        fetchedAt: Date.now(),
        prs: [detachedPr, cachedPr],
      },
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      detachedPrKeys: ["github.com/pwrdrvr/pwragent#921"],
      prs: [previousPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: "old-refresh-key",
    });
    isGhAvailable.mockResolvedValueOnce(false);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: false,
      prs: [previousPr, cachedPr],
    });
    expect(setThreadPullRequests).not.toHaveBeenCalled();
    expect(publishLocalEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        notification: expect.objectContaining({
          method: "thread/pullRequests/updated",
        }),
      }),
    );
  });

  it("persists and publishes title-only PR updates", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
      branch: "feat/title-update",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "feat/title-update",
      directoryPaths: ["/repo"],
    });
    const previousPr = githubPr({
      number: 737,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/737",
    });
    const titledPr = {
      ...previousPr,
      title: "Retain thread pull request history",
    };
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [previousPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([titledPr]);

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [titledPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [titledPr],
        },
      },
    });
  });

  it("rechecks PRs when cached PRs belong to a different lookup key", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "fix/new-branch",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "fix/new-branch",
      directoryPaths: ["/repo"],
    });
    const terminalPrs: PrSummary[] = [
      githubPr({
        number: 433,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "merged",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/433",
      }),
    ];
    const newBranchPrs: PrSummary[] = [
      githubPr({
        number: 438,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "pending",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/438",
      }),
    ];
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: terminalPrs,
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: buildThreadPrRequestKey({
        backend: "codex",
        threadId: "thread-1",
        branch: "fix/old-branch",
        directoryPaths: ["/repo"],
      }),
    });
    detectPullRequestsForThread.mockResolvedValueOnce(newBranchPrs);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: terminalPrs,
    });
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/new-branch",
        directoryPaths: ["/repo"],
      });
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [...terminalPrs, ...newBranchPrs],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
  });

  it("refreshes retained non-terminal PRs by URL when the current branch lookup is empty", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    });
    const lookupKey = buildPrLookupKey({
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    });
    const stalePr = githubPr({
      number: 255,
      org: "ExampleOrg",
      repo: "ExampleApp",
      title: "[codex] Fix upload button after reel switching",
      state: "passing",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
    });
    const mergedPr = githubPr({
      ...stalePr,
      state: "passing",
      lifecycleState: "merged",
      reviewState: "ready_for_review",
      mergeState: "unknown",
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([]);
    fetchPullRequestByUrl.mockResolvedValueOnce(mergedPr);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [stalePr],
    });
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "codex/fix-reel-upload-button-swift",
        directoryPaths: ["/repo"],
      });
    });
    await vi.waitFor(() => {
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo",
          url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
        }),
      );
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [mergedPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    expect(writePrStatusCacheEntries).toHaveBeenCalledWith([
      {
        provider: "github.com",
        prKey: "github.com/exampleorg/exampleapp#255",
        fetchedAt: expect.any(Number),
        pr: mergedPr,
      },
    ]);
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "pullRequest/status/updated",
        params: {
          prKey: "github.com/exampleorg/exampleapp#255",
          pr: mergedPr,
        },
      },
    });
    expect(writePrLookupCacheEntry).toHaveBeenCalledWith({
      lookupKey,
      provider: "github.com",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
      fetchedAt: expect.any(Number),
      prs: [],
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [mergedPr],
        },
      },
    });
  });

  it("refreshes retained detached PRs by URL when the current branch lookup is empty", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    });
    const detachedPr = githubPr({
      number: 255,
      org: "ExampleOrg",
      repo: "ExampleApp",
      title: "[codex] Fix upload button after reel switching",
      state: "passing",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
    });
    const mergedDetachedPr = githubPr({
      ...detachedPr,
      state: "passing",
      lifecycleState: "merged",
      commitShas: ["c".repeat(40)],
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      detachedPrKeys: ["github.com/exampleorg/exampleapp#255"],
      detachedPrs: [detachedPr],
      prs: [],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([]);
    fetchPullRequestByUrl.mockResolvedValueOnce(mergedDetachedPr);

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: [],
    });
    await vi.waitFor(() => {
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo",
          url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
        }),
      );
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [mergedDetachedPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
  });

  async function withRenamedRepositoryStore<T>(
    prefix: string,
    run: (fixture: {
      store: InstanceType<typeof import("../state/overlay-store-sqlite").SqliteOverlayStore>;
      db: import("../state/state-db").StateDb;
      refresh: (request: RefreshThreadPullRequestsRequest) => Promise<PrSummary[]>;
    }) => Promise<T>,
  ): Promise<T> {
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    const { appServerService } = await import("../shell/ipc/app-server");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const temp = createTempStateDb(prefix);
    const db = StateDb.open(temp.dbPath);
    const store = new SqliteOverlayStore(db);
    const service = appServerService as unknown as {
      getOverlayStore: () => typeof store;
    };
    const overlay = vi.spyOn(service, "getOverlayStore").mockReturnValue(store);
    // A user refresh answers from what is stored and runs the lookup in the
    // background. Wait for that lookup, so each call is one whole refresh.
    const refresh = async (request: RefreshThreadPullRequestsRequest) => {
      const response = await appServerService.refreshThreadPullRequests(request);
      await appServerService.threadPullRequestLookup.pendingRefresh(request);
      return response.prs;
    };
    try {
      return await run({ store, db, refresh });
    } finally {
      overlay.mockRestore();
      db.close();
      removeTempStateDbDir(temp.tempDir);
      vi.unstubAllEnvs();
    }
  }

  const PRE_RENAME_PR_URL = "https://github.com/pwrdrvr/PwrAgnt/pull/3179";
  const RENAMED_PR_URL = "https://github.com/pwrdrvr/PwrAgent/pull/3179";

  it("collapses a renamed repository's duplicate PR once the forge names it", async () => {
    // The agent attached #3179 by the repository's pre-rename URL while the
    // branch lookup had already stored it under the new name. GitHub answers
    // the old URL with the renamed PR; that answer must merge the two rows.
    const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    await withRenamedRepositoryStore("renamed-repo-prs-", async ({ store, refresh }) => {
      const request = {
        backend: "codex",
        threadId: "renamed-repo",
        branch: "fix/renamed-repo",
        directoryPaths: ["/repo/PwrAgent"],
        trigger: "user",
      } satisfies RefreshThreadPullRequestsRequest;
      const earlierPr = githubPr({
        number: 3171, org: "pwrdrvr", repo: "PwrAgent", state: "passing", lifecycleState: "merged",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/3171", linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const lookupPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headRefName: "fix/renamed-repo",
        url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const typedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "pending", url: PRE_RENAME_PR_URL,
      });
      const forgePr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "passing", headRefName: "fix/renamed-repo",
        url: RENAMED_PR_URL,
      });
      await store.setThreadPullRequests({
        backend: "codex", threadId: request.threadId, prs: [earlierPr, lookupPr],
        fetchedAt: Date.now() - 120_000, refreshKey: buildThreadPrRequestKey(request),
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
      expect((await store.getThreadOverlayState(request))?.prs?.map((pr) => pr.url)).toEqual([
        earlierPr.url, RENAMED_PR_URL, PRE_RENAME_PR_URL,
      ]);
      detectPullRequestsForThread.mockResolvedValue([forgePr]);
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? forgePr : undefined);
      const { writes } = await measureSqliteWrites(async () => {
        await refresh(request);
        await refresh(request);
      });
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: PRE_RENAME_PR_URL }));
      const stored = (await store.getThreadOverlayState(request))?.prs ?? [];
      expect(stored.map((pr) => pr.url)).toEqual([earlierPr.url, RENAMED_PR_URL]);
      expect(stored[1]).toMatchObject({
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: 3179,
        checkState: "passing",
        explicitlyAttached: true,
        linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      expect((await refresh(request)).map((pr) => pr.url)).toEqual([earlierPr.url, RENAMED_PR_URL]);
      expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({ notification: expect.objectContaining({
        method: "thread/pullRequests/updated",
        params: expect.objectContaining({ prs: [
          expect.objectContaining({ url: earlierPr.url }),
          expect.objectContaining({ url: RENAMED_PR_URL, explicitlyAttached: true }),
        ] }),
      }) }));
      expectSqliteWriteBudget({ scenario: "renamed-repository-pr-collapse", writes,
        note: "Two user refreshes of a thread holding one PR under its pre-rename and renamed URLs: the lookup's own pr_lookup_cache and pr_status_cache writes plus one threads commit that collapses the rows, once per affected thread. Aliases live in memory: 0 MB/day after the collapse.",
      });
    });
  });

  it("learns a transferred GitLab project from a status poll of its old path", async () => {
    // GitLab follows the old path's redirect, so the poll answers under the
    // current path. Without learning the rename, the thread that attached the
    // MR by its old path never matched the answer and its status froze.
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      prRepositoryAliases: { canonicalizeUrl: (url: string) => string; clear: () => void };
      primaryPrThreadsByKey: { has: (prKey: string) => boolean };
      getPrFetcher: () => unknown;
      setThreadPrAttachment: (
        key: string,
        attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] } | undefined,
      ) => void;
      fetchForgePullRequests: (refs: Array<Record<string, unknown>>) => Promise<PrSummary[]>;
      rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
      publishPullRequestStatusUpdates: (params: { backend: "codex"; prs: PrSummary[] }) => Promise<void>;
    };
    const oldUrl = "https://gitlab.com/team/legacy/tools/api/-/merge_requests/41";
    const newUrl = "https://gitlab.com/platform/api/-/merge_requests/41";
    const otherUrl = "https://gitlab.com/team/other/-/merge_requests/41";
    const gitlabMr = (org: string, repo: string, url: string): PrSummary => ({
      ...githubPr({ number: 41, org, repo, state: "passing", url }),
      provider: "gitlab.com",
    });
    service.setThreadPrAttachment("codex:transferred-poll", {
      backend: "codex",
      primaryRepoKey: "gitlab.com/team/legacy/tools/api",
      prs: [gitlabMr("team/legacy/tools", "api", oldUrl)],
    });
    const fetchPullRequests = vi.fn(async () => [
      gitlabMr("platform", "api", newUrl),
      // Another project's own !41 answers its own ref and is not a rename.
      gitlabMr("team", "other", otherUrl),
    ]);
    const fetcher = vi.spyOn(service, "getPrFetcher").mockReturnValue({ fetchPullRequests });
    try {
      expect(service.primaryPrThreadsByKey.has("gitlab.com/platform/api#41")).toBe(false);

      const prs = await service.fetchForgePullRequests([
        { kind: "gitlab", host: "gitlab.com", owner: "team/legacy/tools", repo: "api", number: 41 },
        { kind: "gitlab", host: "gitlab.com", owner: "team", repo: "other", number: 41 },
      ]);

      expect(service.prRepositoryAliases.canonicalizeUrl(oldUrl)).toBe(newUrl);
      expect(service.prRepositoryAliases.canonicalizeUrl(otherUrl)).toBe(otherUrl);
      expect(service.primaryPrThreadsByKey.has("gitlab.com/platform/api#41")).toBe(true);
      const { changed } = service.rememberPrStatuses(prs, Date.now(), "background-poll");
      await service.publishPullRequestStatusUpdates({ backend: "codex", prs: changed });
      expect(publishLocalEvent).toHaveBeenCalledWith({ backend: "codex",
        navigationPullRequestKeyAliases: ["gitlab.com/team/legacy/tools/api#41"],
        notification: { method: "pullRequest/status/updated", params: { prKey: "gitlab.com/platform/api#41", pr: expect.objectContaining({ url: newUrl }) } },
      });
      expect(publishLocalEvent).toHaveBeenCalledWith({ backend: "codex",
        notification: { method: "pullRequest/status/updated", params: { prKey: "gitlab.com/team/other#41", pr: expect.objectContaining({ url: otherUrl }) } },
      });
    } finally {
      fetcher.mockRestore();
      service.setThreadPrAttachment("codex:transferred-poll", undefined);
      service.prRepositoryAliases.clear();
    }
  });

  it("collapses a transferred GitLab project's duplicate MR once the forge names it", async () => {
    // GitLab redirects an old project path to the project's ID, so the
    // by-URL fetch answers under the current path, here a subgroup of
    // another depth.
    await withRenamedRepositoryStore("transferred-gitlab-mrs-", async ({ store, refresh }) => {
      const request = {
        backend: "codex",
        threadId: "transferred-gitlab",
        provider: "gitlab.com",
        branch: "fix/transferred-project",
        directoryPaths: ["/repo/api"],
        trigger: "user",
      } satisfies RefreshThreadPullRequestsRequest;
      const oldUrl = "https://gitlab.com/team/legacy/tools/api/-/merge_requests/41";
      const newUrl = "https://gitlab.com/platform/api/-/merge_requests/41";
      const gitlabMr = (pr: Parameters<typeof githubPr>[0]): PrSummary => ({ ...githubPr(pr), provider: "gitlab.com" });
      const lookupMr = gitlabMr({
        number: 41, org: "platform", repo: "api", state: "pending",
        headRefName: "fix/transferred-project", url: newUrl, linkedDirectoryPaths: ["/repo/api"],
      });
      const typedMr = gitlabMr({
        number: 41, org: "team/legacy/tools", repo: "api", state: "pending", url: oldUrl,
      });
      const forgeMr = gitlabMr({
        number: 41, org: "platform", repo: "api", state: "passing",
        headRefName: "fix/transferred-project", url: newUrl,
      });
      await store.setThreadPullRequests({
        backend: "codex", threadId: request.threadId, prs: [lookupMr],
        fetchedAt: Date.now() - 120_000, refreshKey: buildThreadPrRequestKey(request),
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedMr });
      expect((await store.getThreadOverlayState(request))?.prs?.map((pr) => pr.url)).toEqual([newUrl, oldUrl]);
      detectPullRequestsForThread.mockResolvedValue([forgeMr]);
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === oldUrl ? forgeMr : undefined);

      await refresh(request);

      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: oldUrl }));
      const stored = (await store.getThreadOverlayState(request))?.prs ?? [];
      expect(stored.map((pr) => pr.url)).toEqual([newUrl]);
      expect(stored[0]).toMatchObject({
        provider: "gitlab.com",
        org: "platform",
        repo: "api",
        number: 41,
        checkState: "passing",
        explicitlyAttached: true,
      });
      expect((await refresh(request)).map((pr) => pr.url)).toEqual([newUrl]);
    });
  });

  it("keeps a detached pre-rename PR detached after the forge renames it", async () => {
    await withRenamedRepositoryStore("renamed-repo-detached-", async ({ store, refresh }) => {
      const request = {
        backend: "codex",
        threadId: "renamed-repo-detached",
        branch: "fix/renamed-repo",
        directoryPaths: ["/repo/PwrAgent"],
        trigger: "user",
      } satisfies RefreshThreadPullRequestsRequest;
      const typedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "pending", url: PRE_RENAME_PR_URL,
      });
      const forgePr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "passing", url: RENAMED_PR_URL,
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
      await store.detachThreadPullRequest({ backend: "codex", threadId: request.threadId, pr: typedPr });
      // The branch lookup finds the PR again, under its new name.
      detectPullRequestsForThread.mockResolvedValue([forgePr]);
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? forgePr : undefined);
      expect(await refresh(request)).toEqual([]);
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: PRE_RENAME_PR_URL }));
      const stored = await store.getThreadOverlayState(request);
      expect(stored?.prs ?? []).toEqual([]);
      expect(stored?.detachedPrKeys).toEqual(["github.com/pwrdrvr/pwragent#3179"]);
      expect(await refresh(request)).toEqual([]);
      expect((await store.getThreadOverlayState(request))?.prs ?? []).toEqual([]);
    });
  });

  it("keeps the copy the operator kept after detaching a pre-rename duplicate", async () => {
    // Before the fix the thread showed #3179 twice, and the operator
    // detached one chip to clean up. Collapsing the rows must keep the other.
    for (const detached of ["pre-rename", "renamed"] as const) {
      await withRenamedRepositoryStore(`renamed-repo-kept-${detached}-`, async ({ store, refresh }) => {
        const request = {
          backend: "codex",
          threadId: `renamed-repo-kept-${detached}`,
          branch: "fix/renamed-repo",
          directoryPaths: ["/repo/PwrAgent"],
          trigger: "user",
        } satisfies RefreshThreadPullRequestsRequest;
        const lookupPr = githubPr({
          number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headRefName: "fix/renamed-repo",
          url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
        });
        const typedPr = githubPr({
          number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "pending", url: PRE_RENAME_PR_URL,
        });
        const forgePr = githubPr({
          number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "passing", headRefName: "fix/renamed-repo",
          url: RENAMED_PR_URL,
        });
        await store.setThreadPullRequests({
          backend: "codex", threadId: request.threadId, prs: [lookupPr],
          fetchedAt: Date.now() - 120_000, refreshKey: buildThreadPrRequestKey(request),
        });
        await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
        await store.detachThreadPullRequest({
          backend: "codex", threadId: request.threadId, pr: detached === "pre-rename" ? typedPr : lookupPr,
        });
        detectPullRequestsForThread.mockResolvedValue([forgePr]);
        fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? forgePr : undefined);

        await refresh(request);

        const stored = await store.getThreadOverlayState(request);
        expect(stored?.prs?.map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
        if (detached === "renamed") expect(stored?.prs?.[0]?.explicitlyAttached).toBe(true);
        expect(stored?.detachedPrKeys ?? []).toEqual([]);
        expect(stored?.detachedPrs ?? []).toEqual([]);
        expect((await refresh(request)).map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
      });
    }
  });

  it("shows a PR attached under its new name after its old name was detached", async () => {
    await withRenamedRepositoryStore("renamed-repo-reattached-", async ({ store, refresh }) => {
      const { appServerService } = await import("../shell/ipc/app-server");
      const request = {
        backend: "codex",
        threadId: "renamed-repo-reattached",
        branch: "fix/renamed-repo",
        directoryPaths: ["/repo/PwrAgent"],
        trigger: "user",
      } satisfies RefreshThreadPullRequestsRequest;
      const typedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "pending", url: PRE_RENAME_PR_URL,
      });
      const forgePr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "passing", url: RENAMED_PR_URL,
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
      await store.detachThreadPullRequest({ backend: "codex", threadId: request.threadId, pr: typedPr });
      // The attach tool resolved the URL with the forge and stored the new name.
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? forgePr : undefined);
      expect(await appServerService.resolvePullRequestReference({ url: PRE_RENAME_PR_URL }))
        .toMatchObject({ repo: "PwrAgent", number: 3179 });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: forgePr });
      detectPullRequestsForThread.mockResolvedValue([]);

      expect((await refresh(request)).map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
      const stored = await store.getThreadOverlayState(request);
      expect(stored?.prs?.map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
      expect(stored?.detachedPrKeys ?? []).toEqual([]);
      expect((await refresh(request)).map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
    });
  });

  it("detaches a renamed PR's row still stored under the old name", async () => {
    await withRenamedRepositoryStore("renamed-repo-detach-both-", async ({ store, refresh }) => {
      const { appServerService } = await import("../shell/ipc/app-server");
      const request = {
        backend: "codex",
        threadId: "renamed-repo-detach-both",
        branch: "fix/renamed-repo",
        directoryPaths: ["/repo/PwrAgent"],
        trigger: "user",
      } satisfies RefreshThreadPullRequestsRequest;
      const lookupPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headRefName: "fix/renamed-repo",
        url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const typedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "pending", url: PRE_RENAME_PR_URL,
      });
      await store.setThreadPullRequests({
        backend: "codex", threadId: request.threadId, prs: [lookupPr],
        fetchedAt: Date.now() - 120_000, refreshKey: buildThreadPrRequestKey(request),
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
      // The alias is known, but no lookup has written the collapse yet.
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? lookupPr : undefined);
      await appServerService.resolvePullRequestReference({ url: PRE_RENAME_PR_URL });

      const response = await appServerService.detachThreadPullRequest({
        backend: "codex", threadId: request.threadId, pr: lookupPr,
      });

      expect(response.prs).toEqual([]);
      const stored = await store.getThreadOverlayState(request);
      expect(stored?.prs ?? []).toEqual([]);
      expect(stored?.detachedPrKeys).toEqual([
        "github.com/pwrdrvr/pwragent#3179",
        "github.com/pwrdrvr/pwragnt#3179",
      ]);
      detectPullRequestsForThread.mockResolvedValue([lookupPr]);
      expect(await refresh(request)).toEqual([]);
      expect((await store.getThreadOverlayState(request))?.prs ?? []).toEqual([]);
    });
  });

  it("merges a finished thread's pre-rename duplicate on a scheduled refresh", async () => {
    // Every PR on the branch has merged, which normally skips the lookup.
    // A duplicate under a pre-rename name is fetched once to learn the name.
    await withRenamedRepositoryStore("renamed-repo-terminal-", async ({ store, refresh }) => {
      const request = {
        backend: "codex",
        threadId: "renamed-repo-terminal",
        branch: "fix/renamed-repo",
        directoryPaths: ["/repo/PwrAgent"],
        trigger: "scheduled",
      } satisfies RefreshThreadPullRequestsRequest;
      const mergedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "passing", lifecycleState: "merged",
        headRefName: "fix/renamed-repo", url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const typedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgnt", state: "passing", lifecycleState: "merged",
        url: PRE_RENAME_PR_URL,
      });
      const fetchedAt = Date.now() - 120_000;
      await store.writePrLookupCacheEntry({
        lookupKey: buildPrLookupKey(request),
        provider: "github.com",
        branch: request.branch,
        directoryPaths: request.directoryPaths,
        prs: [mergedPr],
        fetchedAt,
      });
      await store.setThreadPullRequests({
        backend: "codex", threadId: request.threadId, prs: [mergedPr],
        fetchedAt, refreshKey: buildThreadPrRequestKey(request),
      });
      await store.addThreadPullRequestReference({ backend: "codex", threadId: request.threadId, pr: typedPr });
      detectPullRequestsForThread.mockResolvedValue([mergedPr]);
      fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? mergedPr : undefined);

      await refresh(request);

      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: PRE_RENAME_PR_URL }));
      const stored = await store.getThreadOverlayState(request);
      expect(stored?.prs?.map((pr) => pr.url)).toEqual([RENAMED_PR_URL]);
      expect(stored?.prs?.[0]?.explicitlyAttached).toBe(true);

      // Collapsed, the finished thread short-circuits again.
      fetchPullRequestByUrl.mockClear();
      detectPullRequestsForThread.mockClear();
      const { appServerService } = await import("../shell/ipc/app-server");
      await expect(appServerService.refreshThreadPullRequests(request)).resolves.toMatchObject({
        prs: [expect.objectContaining({ url: RENAMED_PR_URL })],
        shortCircuited: true,
      });
      expect(detectPullRequestsForThread).not.toHaveBeenCalled();
      expect(fetchPullRequestByUrl).not.toHaveBeenCalled();
    });
  });

  /**
   * The service with its rename state reachable, background polling on, and
   * a registry that can start the wake turns watches and dependencies send.
   */
  async function renamedRepositoryService() {
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      backgroundPrPollingEnabled: boolean;
      ownerNavigationActive: boolean;
      threadDependencyCoordinator?: unknown;
      prStatusWatchCoordinator?: unknown;
      setThreadPrAttachment: (
        threadKey: string,
        attachment: { backend: AppServerBackendKind; primaryRepoKey?: string; workspace?: Pick<AppServerThreadSummary, "linkedDirectories" | "gitOriginUrl">; prs: PrSummary[] } | undefined,
      ) => void;
      resolveRenamedPrWatchRepositories: () => Promise<void>;
      syncPrStatusWatchKeys: () => Promise<void>;
      getPrStatusWatchCoordinator: () => {
        handleStatusSnapshot: (pr: PrSummary, observedAt: number) => Promise<number>;
      };
      getThreadDependencyCoordinator: () => {
        handlePrEvent: (urls?: string | readonly string[]) => Promise<void>;
      };
    };
    const registry = backendRegistryLifecycle.get() as Record<string, unknown>;
    const submitTurnIfIdle = vi.fn(async (): Promise<{ status: "started" | "busy"; turnId?: string }> => ({ status: "started", turnId: "wake" }));
    const canStartThreadTurnImmediately = vi.fn(() => true);
    registry.submitTurnIfIdle = submitTurnIfIdle;
    registry.canStartThreadTurnImmediately = canStartThreadTurnImmediately;
    registry.getActiveTurnForThread = () => undefined;
    // Dependency registration reads each thread's turns through the provider.
    const originalReadThread = readThread.getMockImplementation();
    readThread.mockImplementation((async () => ({
      replay: { entries: [], pagination: { hasPreviousPage: false } },
    })) as unknown as NonNullable<typeof originalReadThread>);
    const previous = {
      polling: service.backgroundPrPollingEnabled,
      navigation: service.ownerNavigationActive,
    };
    service.backgroundPrPollingEnabled = true;
    service.ownerNavigationActive = true;
    service.threadDependencyCoordinator = undefined;
    service.prStatusWatchCoordinator = undefined;
    const restore = () => {
      if (originalReadThread) readThread.mockImplementation(originalReadThread);
      delete registry.submitTurnIfIdle;
      delete registry.canStartThreadTurnImmediately;
      delete registry.getActiveTurnForThread;
      service.backgroundPrPollingEnabled = previous.polling;
      service.ownerNavigationActive = previous.navigation;
      service.threadDependencyCoordinator = undefined;
      service.prStatusWatchCoordinator = undefined;
    };
    return { appServerService, service, submitTurnIfIdle, canStartThreadTurnImmediately, restore };
  }

  it.each(["status-cache", "legacy-attachment"])("retires a locked terminal watch from %s and delivers its saved event on unlock without a forge read", async (source) => {
    await withRenamedRepositoryStore("terminal-watch-recovery-", async ({ store }) => {
      const { appServerService, service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const internal = service as unknown as {
        retryPendingPrTerminalWatches: () => Promise<void>;
        prStatusRegistryLoaded: boolean;
        prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
      };
      const identity = { backend: "codex" as const, threadId: "locked-terminal-fixture" };
      const terminal = githubPr({ org: "fixture", repo: "project", number: 17, state: "passing", lifecycleState: "merged",
        url: "https://github.com/fixture/project/pull/17" });
      const key = buildPullRequestStatusKey(terminal);
      const previous = { loaded: internal.prStatusRegistryLoaded, entry: internal.prStatusRegistry.get(key) };
      const appState = await import("../state/app-state");
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      let locked = true;
      submitTurnIfIdle.mockImplementation(async () => locked
        ? { status: "busy" as const }
        : { status: "started" as const, turnId: "wake" });
      try {
        await store.setThreadLock({ ...identity, lock: { source: "operator", lockedAt: 1, note: "Child owns checkout" } });
        await store.registerThreadPrStatusWatch({ now: 1, watch: {
          ...identity, watchId: "terminal-fixture", prKey: key, prUrl: terminal.url, prNumber: terminal.number,
          kind: "terminal", headSha: "", notifyOn: ["merged", "closed"], createdAt: 1, failureHandledByAutoFix: false,
        } });
        internal.prStatusRegistryLoaded = true;
        if (source === "status-cache") internal.prStatusRegistry.set(key, { pr: terminal, fetchedAt: 10 });
        else {
          internal.prStatusRegistry.delete(key);
          await store.setThreadPullRequests({ ...identity, prs: [terminal], fetchedAt: 10 });
        }
        await internal.retryPendingPrTerminalWatches();
        expect(await store.listAllActivePrStatusWatches()).toEqual([]);
        expect(await store.listPendingPrTerminalWatchObservations(identity)).toEqual([{ pr: terminal, observedAt: 10 }]);
        expect((await store.getThreadOverlayState(identity))?.lock?.note).toBe("Child owns checkout");
        expect(fetchPullRequestTerminalDetails).not.toHaveBeenCalled();
        // The saved event survives independently of the shared status cache.
        internal.prStatusRegistry.delete(key);
        locked = false;
        submitTurnIfIdle.mockClear();
        appServerService.handleAgentEventForPrWatches({ backend: "codex", notification: {
          method: "thread/lock/updated", params: { threadId: identity.threadId },
        } });
        await vi.waitFor(async () => expect(await store.listPendingPrTerminalWatchObservations(identity)).toEqual([]));
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
        expect(fetchPullRequestTerminalDetails).not.toHaveBeenCalled();
      } finally {
        mode.mockRestore();
        internal.prStatusRegistryLoaded = previous.loaded;
        if (previous.entry) internal.prStatusRegistry.set(key, previous.entry);
        else internal.prStatusRegistry.delete(key);
        restore();
      }
    });
  });

  it.each([1_000, 2_000, 50_000])("bounds terminal retry and selected history reads with %i unrelated ended watches", async (unrelated) => {
    await withRenamedRepositoryStore("terminal-watch-read-budget-", async ({ db, store }) => {
      const { appServerService, service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const internal = service as unknown as {
        retryPendingPrTerminalWatches: (thread?: { backend: "codex"; threadId: string }) => Promise<void>;
        prStatusRegistryLoaded: boolean;
        prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
      };
      const identity = { backend: "codex" as const, threadId: "selected" };
      const pending = githubPr({ org: "fixture", repo: "project", number: 1, state: "passing",
        lifecycleState: "closed", url: "https://github.com/fixture/project/pull/1" });
      const watching = { ...pending, number: 2, lifecycleState: "open" as const, url: "https://github.com/fixture/project/pull/2" };
      const ended = { ...pending, number: 3, url: "https://github.com/fixture/project/pull/3" };
      const pendingKey = buildPullRequestStatusKey(pending);
      const watchingKey = buildPullRequestStatusKey(watching);
      const previous = { loaded: internal.prStatusRegistryLoaded, pending: internal.prStatusRegistry.get(pendingKey),
        watching: internal.prStatusRegistry.get(watchingKey) };
      const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
      const appState = await import("../state/app-state");
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const prepare = db.raw.prepare.bind(db.raw);
      try {
        for (const [watchId, pr] of [["saved", pending], ["watching", watching], ["ended", ended]] as const) {
          await store.registerThreadPrStatusWatch({ now: 1, watch: {
            ...identity, watchId, prKey: buildPullRequestStatusKey(pr), prUrl: pr.url, prNumber: pr.number,
            kind: "terminal", headSha: "", notifyOn: ["closed"], createdAt: 1, failureHandledByAutoFix: false,
          } });
        }
        await store.observeThreadPrTerminalWatches({ pr: pending, observedAt: 2, outcome: "closed", now: 2 });
        await store.cancelThreadPrStatusWatch({ ...identity, watchId: "ended", now: 3 });
        db.raw.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
          INSERT INTO pr_status_watches (watch_id, backend, thread_id, pr_key, head_sha, notify_on_success,
            notify_on_failure, status, created_at, updated_at, payload)
          SELECT 'bulk-' || n, 'codex', 'unrelated-' || n, 'github/fixture/retained#' || n, '',
            0, 0, 'dispatched', 1, 4, '{}' FROM seq`).run(unrelated);
        // Check both planner modes against the same workload across the cases.
        if (unrelated === 2_000) db.raw.exec("ANALYZE");
        internal.prStatusRegistryLoaded = true;
        internal.prStatusRegistry.set(pendingKey, { pr: { ...pending, lifecycleState: "open" }, fetchedAt: 5 });
        internal.prStatusRegistry.set(watchingKey, { pr: watching, fetchedAt: 5 });

        const partialIndexes = new Set((db.raw.pragma("index_list(pr_status_watches)") as Array<{
          name: string; partial: number;
        }>).filter((index) => index.partial).map((index) => index.name));
        const reads: Array<{ phase: string; sql: string; plans: string[] }> = [];
        let phase = "startup";
        const trace = vi.spyOn(db.raw, "prepare").mockImplementation((sql) => {
          const statement = prepare(sql);
          if (!statement.reader || !/FROM pr_status_watches\b/.test(sql)) return statement;
          const wrap = <Result>(execute: (...args: unknown[]) => Result) => (...args: unknown[]): Result => {
            const result = execute(...args);
            const plans = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>)
              .map((row) => row.detail);
            reads.push({ phase, sql, plans });
            return result;
          };
          statement.all = wrap(statement.all.bind(statement));
          statement.get = wrap(statement.get.bind(statement));
          return statement;
        });
        try {
          submitTurnIfIdle.mockResolvedValueOnce({ status: "busy" });
          await internal.retryPendingPrTerminalWatches();
          expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
          phase = "indicators";
          expect((await store.listActiveThreadPrStatusWatches(identity)).map((watch) => watch.watchId)).toEqual(["watching"]);
          phase = "history";
          expect(await appServerService.manageThreadPrWatches({ ...identity, action: "history", limit: 1 })).toEqual({
            ok: true, history: [expect.objectContaining({ watchId: "ended", status: "cancelled", updatedAt: 3 })],
          });
          // The persisted event supplies the wake after both reopening and cache eviction.
          internal.prStatusRegistry.delete(pendingKey);
          submitTurnIfIdle.mockClear();
          phase = "unlock";
          const retry = vi.spyOn(internal, "retryPendingPrTerminalWatches");
          try {
            const { writes } = await measureSqliteWrites(async () => {
              appServerService.handleAgentEventForPrWatches({ backend: identity.backend,
                notification: { method: "thread/lock/updated", params: { threadId: identity.threadId } },
              });
              expect(retry).toHaveBeenCalledExactlyOnceWith(identity);
              await retry.mock.results[0]!.value;
            });
            expect({ commits: writes.commits, rowsChanged: writes.rowsChanged }).toEqual({ commits: 2, rowsChanged: 2 });
          } finally { retry.mockRestore(); }
          expect(submitTurnIfIdle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            ...identity, messageOrigin: expect.objectContaining({
              prAutomation: expect.objectContaining({ prKey: pendingKey, outcome: "closed" }),
            }),
          }));
          expect(fetchPullRequestTerminalDetails).not.toHaveBeenCalled();
        } finally { trace.mockRestore(); }
        expect(await store.listPendingPrTerminalWatchObservations(identity)).toEqual([]);
        expect(await store.listPendingPrTerminalWatchPrKeys(identity)).toEqual([watchingKey]);
        const idle = await measureSqliteWrites(() => internal.retryPendingPrTerminalWatches(identity));
        expect(idle.writes.commits).toBe(0);

        // Adding ended rows on other threads cannot turn retry into a scan of
        // either the table or a full secondary index, or add a history sort.
        for (const scope of ["startup", "unlock"]) {
          const candidates = reads.filter(({ phase, sql }) => phase === scope
            && /^(SELECT payload FROM|SELECT DISTINCT pr_key\s+FROM) pr_status_watches\b/.test(sql));
          expect(candidates).toHaveLength(2);
        }
        const selected = reads.filter(({ phase, sql }) => phase === "history" || phase === "indicators"
          || (phase === "unlock" && /^(SELECT payload FROM|SELECT DISTINCT pr_key\s+FROM) pr_status_watches\b/.test(sql)));
        expect(selected).toHaveLength(4);
        for (const { plans } of selected) {
          expect.soft(plans.some((plan) => /SEARCH pr_status_watches .*\bbackend=\? AND thread_id=\?/.test(plan)), plans.join("\n")).toBe(true);
        }
        const unbounded = reads.flatMap(({ phase, plans }) => plans
          .filter((plan) => {
            if (phase === "history" && plan.includes("TEMP B-TREE")) return true;
            const scan = /^SCAN pr_status_watches(?: USING (?:COVERING )?INDEX (\S+))?$/.exec(plan);
            return scan !== null && !partialIndexes.has(scan[1] ?? "");
          })
          .map((plan) => ({ phase, plan })));
        expect(unbounded).toEqual([]);
      } finally {
        mode.mockRestore();
        internal.prStatusRegistryLoaded = previous.loaded;
        for (const [key, entry] of [[pendingKey, previous.pending], [watchingKey, previous.watching]] as const) {
          if (entry) internal.prStatusRegistry.set(key, entry);
          else internal.prStatusRegistry.delete(key);
        }
        restore();
      }
    });
  });

  it("removes an archived thread from PR routing immediately and rejects late lookup results", async () => {
    const { appServerService, service, restore } = await renamedRepositoryService();
    const registry = backendRegistryLifecycle.get() as Record<string, unknown>;
    const previousInfo = registry.getThreadInfo;
    let archived = false;
    registry.getThreadInfo = () => ({ archived });
    service.ownerNavigationActive = false;
    const threadKey = "codex:archived-watcher";
    const attachment = { backend: "codex" as const, prs: [githubPr({
      org: "fixture", repo: "project", number: 70, state: "pending", url: "https://github.com/fixture/project/pull/70",
    })] };
    const attachments = (service as unknown as { attachedPrsByThreadKey: Map<string, unknown> }).attachedPrsByThreadKey;
    try {
      service.setThreadPrAttachment(threadKey, attachment);
      expect(attachments.has(threadKey)).toBe(true);
      archived = true;
      appServerService.handleAgentEventForPrAttachments({ backend: "codex",
        notification: { method: "thread/archived", params: { threadId: "archived-watcher" } },
      });
      expect(attachments.has(threadKey)).toBe(false);
      service.setThreadPrAttachment(threadKey, attachment);
      expect(attachments.has(threadKey)).toBe(false);
    } finally {
      registry.getThreadInfo = previousInfo;
      service.setThreadPrAttachment(threadKey, undefined);
      restore();
    }
  });

  it.each(["checks", "terminal"] as const)("retires an archived thread's %s watch without replaying it after restore", async (kind) => {
    await withRenamedRepositoryStore("archived-pr-watch-", async ({ store }) => {
      const { service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const registry = backendRegistryLifecycle.get() as Record<string, unknown>;
      const previousInfo = registry.getThreadInfo;
      let archived = true;
      registry.getThreadInfo = () => ({ archived });
      const threadId = "archived-watcher";
      const target = githubPr({
        number: 70, org: "pwrdrvr", repo: "fixture", url: "https://github.com/pwrdrvr/fixture/pull/70",
        headSha: "a".repeat(40), state: "passing", checkState: "passing",
        lifecycleState: kind === "terminal" ? "merged" : "open",
      });
      try {
        await store.registerThreadPrStatusWatch({
          watch: {
            watchId: "archived-watch", backend: "codex", threadId, kind,
            prKey: buildPullRequestStatusKey(target), prUrl: target.url, prNumber: target.number,
            headSha: kind === "terminal" ? "" : target.headSha!,
            notifyOn: kind === "terminal" ? ["merged"] : ["success"],
            createdAt: Date.now(), failureHandledByAutoFix: false,
          },
          now: Date.now(),
        });
        await store.observeArchivedThreads([{ backend: "codex", threadId }], Date.now());
        const coordinator = service.getPrStatusWatchCoordinator();
        await coordinator.handleStatusSnapshot(target, Date.now());
        expect(submitTurnIfIdle).not.toHaveBeenCalled();
        expect(fetchPullRequestTerminalDetails).not.toHaveBeenCalled();
        expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId }))
          .toEqual([]);

        archived = false;
        await store.setThreadArchiveTombstone({ backend: "codex", threadId, restoredAt: Date.now() });
        await coordinator.handleStatusSnapshot(target, Date.now());
        expect(submitTurnIfIdle).not.toHaveBeenCalled();
        expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId })).toEqual([]);
      } finally {
        registry.getThreadInfo = previousInfo;
        restore();
      }
    });
  });

  it("claims a watch saved under a renamed repository's old name after a restart", async () => {
    // The watch was registered before the duplicate rows collapsed. Status
    // snapshots now carry the new name, and the alias that joins the two
    // names was lost with the last launch.
    const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    await withRenamedRepositoryStore("renamed-repo-watch-", async ({ store }) => {
      const { service, submitTurnIfIdle, canStartThreadTurnImmediately, restore } = await renamedRepositoryService();
      const threadId = "renamed-repo-watch";
      const headSha = "a".repeat(40);
      const storedPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headSha,
        url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const passingPr = githubPr({ ...storedPr, state: "passing", checkState: "passing" });
      try {
        await store.setThreadPullRequests({
          backend: "codex", threadId, prs: [storedPr], fetchedAt: Date.now(), refreshKey: threadId,
        });
        const oldWatch = {
          backend: "codex" as const,
          threadId,
          prKey: "github.com/pwrdrvr/pwragnt#3179",
          prUrl: PRE_RENAME_PR_URL,
          prNumber: 3179,
          createdAt: Date.now() - 60_000,
          failureHandledByAutoFix: false,
        };
        await store.registerThreadPrStatusWatch({
          watch: { ...oldWatch, watchId: "ci", headSha, notifyOn: ["success", "failure"], kind: "checks" },
          now: Date.now(),
        });
        await store.registerThreadPrStatusWatch({
          watch: { ...oldWatch, watchId: "merge", headSha: "", notifyOn: ["merged"], kind: "terminal", createdAt: oldWatch.createdAt + 1 },
          now: Date.now(),
        });
        fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? passingPr : undefined);

        const { writes } = await measureSqliteWrites(async () => {
          await service.resolveRenamedPrWatchRepositories();
          await service.syncPrStatusWatchKeys();
          await service.syncPrStatusWatchKeys();
        });
        expect(fetchPullRequestByUrl).toHaveBeenCalledTimes(1);
        expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: PRE_RENAME_PR_URL }));
        expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId })).toEqual([
          expect.objectContaining({ watchId: "ci", prKey: "github.com/pwrdrvr/pwragent#3179", prUrl: RENAMED_PR_URL }),
          expect.objectContaining({ watchId: "merge", prKey: "github.com/pwrdrvr/pwragent#3179", prUrl: RENAMED_PR_URL }),
        ]);
        expectSqliteWriteBudget({ scenario: "renamed-repository-pr-watch-keys", writes,
          note: "Two undelivered watches saved under a renamed repository's old name move to the new name in one commit, once per learned rename; a second sync with no new rename reads only. 0 MB/day after the move.",
        });

        const coordinator = service.getPrStatusWatchCoordinator();
        canStartThreadTurnImmediately.mockReturnValueOnce(false);
        await expect(coordinator.handleStatusSnapshot(passingPr, Date.now())).resolves.toBe(0);
        expect(submitTurnIfIdle).not.toHaveBeenCalled();
        expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId })).toEqual([
          expect.objectContaining({ watchId: "ci", prKey: "github.com/pwrdrvr/pwragent#3179" }),
          expect.objectContaining({ watchId: "merge" }),
        ]);

        await expect(coordinator.handleStatusSnapshot(passingPr, Date.now())).resolves.toBe(1);
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
        expect(submitTurnIfIdle).toHaveBeenCalledWith(expect.objectContaining({
          threadId,
          messageOrigin: expect.objectContaining({
            prAutomation: expect.objectContaining({ prKey: "github.com/pwrdrvr/pwragent#3179", outcome: "success" }),
          }),
        }));
        expect(await store.listActiveThreadPrStatusWatches({ backend: "codex", threadId }))
          .toEqual([expect.objectContaining({ watchId: "merge" })]);
      } finally {
        restore();
      }
    });
  });

  it("satisfies a dependency saved under a renamed repository's old URL when the PR merges", async () => {
    const appState = await import("../state/app-state");
    const { buildThreadIdentityKey } = await import("@pwragent/shared/contracts/navigation");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    await withRenamedRepositoryStore("renamed-repo-dependency-", async ({ store, db }) => {
      const { service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const openPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", headRefName: "fix/renamed-repo",
        url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      const mergedPr = githubPr({ ...openPr, state: "passing", lifecycleState: "merged" });
      const setPrerequisitePrs = async (pr: PrSummary) => {
        await store.setThreadPullRequests({
          backend: "codex", threadId: "prerequisite", prs: [pr], fetchedAt: Date.now(), refreshKey: "prerequisite",
        });
        service.setThreadPrAttachment(buildThreadIdentityKey("codex", "prerequisite"), {
          backend: "codex", primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [pr],
          workspace: { gitOriginUrl: "https://github.com/pwrdrvr/PwrAgent.git", linkedDirectories: [] },
        });
      };
      try {
        await setPrerequisitePrs(openPr);
        // Saved before this change, with the URL the agent typed. A restart
        // has since forgotten the alias that would join the two names.
        const dependencies = new ThreadDependencyStore(db.raw);
        dependencies.register({
          id: "old-url", backend: "codex", threadId: "consumer",
          conditions: [{ backend: "codex", threadId: "prerequisite", when: "pr_merged", prUrl: PRE_RENAME_PR_URL }],
          mode: "all", onFailure: "notify", continuation: "Deploy the release.", deliver: "agent",
          status: "waiting", evidence: [], createdAt: Date.now(), updatedAt: Date.now(),
        });
        fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? openPr : undefined);

        await setPrerequisitePrs(mergedPr);
        await service.getThreadDependencyCoordinator().handlePrEvent(RENAMED_PR_URL);

        expect(fetchPullRequestByUrl).toHaveBeenCalledWith(expect.objectContaining({ url: PRE_RENAME_PR_URL }));
        const [dependency] = dependencies.list("codex", "consumer");
        expect(dependency).toMatchObject({
          status: "delivered",
          outcome: "success",
          conditions: [expect.objectContaining({ prUrl: RENAMED_PR_URL })],
          evidence: [expect.objectContaining({ state: "satisfied", reason: "PR merged", prUrl: RENAMED_PR_URL })],
        });
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);

        // A new dependency typed with the old URL is saved under the new name.
        const { appServerService } = await import("../shell/ipc/app-server");
        await appServerService.manageThreadDependencies({
          action: "create", backend: "codex", threadId: "second-consumer",
          conditions: [{ backend: "codex", threadId: "prerequisite", when: "pr_merged", prUrl: PRE_RENAME_PR_URL }],
          continuation: "Announce the release.",
        });
        expect(dependencies.list("codex", "second-consumer")[0]?.conditions)
          .toEqual([expect.objectContaining({ prUrl: RENAMED_PR_URL })]);
        expect(fetchPullRequestByUrl).toHaveBeenCalledTimes(1);
      } finally {
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it.each(["live failure", "recent failure", "rolling latest", "rolling explicit", "parent settled", "consumer archived"])(
    "uses the owner’s turn history and subscription lifecycle for %s", async (scenario) => {
    const appState = await import("../state/app-state");
    await withRenamedRepositoryStore("remote-turn-", async ({ db, store }) => {
      const { appServerService, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const target = { scope: "remote", instanceId: "worker" } as const;
      const parent = { backend: "codex", threadId: "supervisor" } as const;
      const child = { backend: "codex", threadId: "remote-turn-child-" + scenario } as const;
      const backend = federationMock.remoteBackend as unknown as { manageThreadDependencies?: unknown };
      const previous = backend.manageThreadDependencies;
      const runtime = federationMock.runtime;
      runtime.connectedOwnerGrants.mockReturnValue(["thread_dependencies_v1", "thread_dependency_turns_v1",
        "turn_control", "event_subscriptions", "thread_navigation"]);
      const read = vi.fn((request: unknown) => appServerService.manageThreadDependenciesForPeer(request, "viewer"));
      backend.manageThreadDependencies = read;
      const turn = { id: "peer-turn", status: "in_progress", rootTurnId: "private", startedAt: 1 };
      const ancestor = { backend: "codex", threadId: "tray" } as const;
      let newerPage = false;
      readThread.mockImplementation((async ({ before }: { before?: string }) => ({
        replay: newerPage && !before
          ? { entries: [{ turn: { ...turn, id: "new" } }], pagination: { hasPreviousPage: true, previousCursor: "older" } }
          : { entries: [{ turn }], pagination: { hasPreviousPage: false } },
      })) as unknown as NonNullable<ReturnType<typeof readThread.getMockImplementation>>);
      const register = (turnId?: string) => appServerService.manageThreadDependencies({
        ...parent, action: "create", conditions: [{ ...child, target, when: "turn_completed", ...(turnId ? { turnId } : {}) }],
        continuation: "Review the worker result.",
      });
      const list = () => appServerService.manageThreadDependencies({ ...parent, action: "list" });
      const fail = (turnId: string) => appServerService.handleAgentEventForDependencies({ backend: child.backend, notification: {
        method: "turn/failed", params: { threadId: child.threadId, turnId,
          turn: { id: turnId, status: "failed", error: { message: "Worker stopped" } } },
      } });
      try {
        if (scenario === "recent failure") {
          turn.status = "completed";
          fail("just-ended");
          expect((await register()).dependencies[0]).toMatchObject({
            conditions: [{ turnId: "just-ended" }], status: "delivered", outcome: "failure",
          });
          return;
        }
        if (scenario === "parent settled") await store.setThreadParent({ ...child, parentThreadId: ancestor.threadId, parentThreadBackend: ancestor.backend });
        const { dependencies: [wait] } = await register();
        expect(wait?.conditions[0]).toMatchObject({ target, turnId: turn.id });
        if (scenario.startsWith("rolling")) {
          newerPage = true;
          await register(scenario === "rolling explicit" ? "new" : undefined);
          const waits = (await list()).dependencies;
          expect(waits.find((entry) => entry.id === wait!.id)).toMatchObject({ status: "cancelled", supersededBy: expect.any(String) });
          expect(waits.filter((entry) => entry.status === "waiting")).toHaveLength(1);
          return;
        }
        if (scenario === "consumer archived") {
          const retired = await store.observeArchivedThreads([parent], Date.now());
          expect(retired[0]?.dependencies[0]?.id).toBe(wait!.id);
          appServerService.handleAgentEventForDependencies({ backend: parent.backend, notification: {
            method: "thread/dependencies/updated", params: { threadId: parent.threadId, dependencyId: wait!.id },
          } });
          await list();
          expect(runtime.setEventSubscriptions).toHaveBeenLastCalledWith("continue-after-turns", []);
          return;
        }
        if (scenario === "parent settled") {
          expect(runtime.setEventSubscriptions).toHaveBeenLastCalledWith("continue-after-turns", [{
            sourceInstanceId: "worker", eventClasses: ["navigation"], threadSelection: { kind: "threads", threads: [child, ancestor] },
          }]);
          store.setThreadsSettled({ threads: [ancestor, child], settled: true, at: 1 });
          await appServerService.handlePeerEventForDependencies({ backend: ancestor.backend, federationTarget: target,
            notification: { method: "navigation/invalidated", params: { threadId: ancestor.threadId, sourceMethod: "thread/settled/updated" } } });
          expect((await list()).dependencies[0]?.evidence[0]?.reason).toMatch(/settled/i);
          return;
        }
        expect(runtime.setEventSubscriptions).toHaveBeenCalledWith("continue-after-turns", [{
          sourceInstanceId: "worker", eventClasses: ["navigation"], threadSelection: { kind: "threads", threads: [child] },
        }]);
        expect(read).toHaveBeenLastCalledWith({ action: "read_turn", ...child, turnId: turn.id, brief: true });
        expect((await read.mock.results[0]!.value).turnSnapshot.turns).toEqual([{ id: turn.id, status: turn.status }]);
        fail(turn.id);
        expect((await list()).dependencies[0]?.status).toBe("waiting");
        const push = () => appServerService.handlePeerEventForDependencies({ backend: child.backend, federationTarget: target,
          notification: { method: "navigation/invalidated", params: { threadId: child.threadId, sourceMethod: "turn/failed" } } });
        readThread.mockClear();
        await Promise.all([push(), push()]);
        expect((await list()).dependencies[0]).toMatchObject({ status: "delivered", outcome: "failure" });
        expect(readThread).not.toHaveBeenCalled();
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
        expect(runtime.setEventSubscriptions).toHaveBeenLastCalledWith("continue-after-turns", []);
      } finally {
        backend.manageThreadDependencies = previous;
        runtime.connectedOwnerGrants.mockReset();
        runtime.setEventSubscriptions.mockReset();
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it("accepts Continue After's activity list and still refuses an unknown request field", async () => {
    const appState = await import("../state/app-state");
    await withRenamedRepositoryStore("continue-after-activity-", async ({ db }) => {
      const { appServerService, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const waiting = { backend: "codex", threadId: "supervisor" } as const;
      try {
        // The dialog's first list; a refusal left it without its add form.
        await expect(appServerService.manageThreadDependencies({ ...waiting, action: "list", includeActivity: true }))
          .resolves.toMatchObject({ dependencies: [] });
        await expect(appServerService.manageThreadDependencies({ ...waiting, action: "list", surprise: true } as never))
          .rejects.toThrow("Unknown dependency request field.");
      } finally {
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it.each(["github.com", "gitlab.com"] as const)("wakes the parent once on scheduled %s branch discovery", async (provider) => {
    const appState = await import("../state/app-state");
    const { buildThreadIdentityKey } = await import("@pwragent/shared/contracts/navigation");
    await withRenamedRepositoryStore("dependency-discovery-", async ({ db, refresh }) => {
      const { appServerService, service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const child = { backend: "codex", threadId: "branch-worker" } as const;
      const parent = { backend: "acp:antigravity", threadId: "supervisor" } as const;
      const branch = "feature/discovered";
      const repo = provider + "/fixture/project";
      const url = "https://" + repo + (provider === "github.com" ? "/pull/104" : "/-/merge_requests/104");
      const pr = { ...githubPr({ org: "fixture", repo: "project", number: 104, url, headRefName: branch, state: "pending" }), provider };
      service.setThreadPrAttachment(buildThreadIdentityKey(child.backend, child.threadId), {
        backend: child.backend, primaryRepoKey: repo, prs: [],
        workspace: { gitOriginUrl: "https://" + repo + ".git", linkedDirectories: [] },
      });
      // Route what discovery actually publishes, as the owner subscription does.
      const events: AgentEvent[] = [];
      publishLocalEvent.mockImplementation(async (value) => {
        const event = value as AgentEvent;
        if (event.notification.method !== "thread/pullRequests/updated") return;
        events.push(event);
        appServerService.handleAgentEventForDependencies(event);
      });
      try {
        const { dependencies: [wait] } = await appServerService.manageThreadDependencies({
          ...parent, action: "create", conditions: [{ ...child, when: "pr_attached" }], continuation: "Review the PR.",
        });
        expect(wait?.status).toBe("waiting");
        detectPullRequestsForThread.mockResolvedValueOnce([pr]);
        await refresh({ ...child, provider, branch, directoryPaths: ["/repo/project"], trigger: "scheduled" });
        expect(events).toHaveLength(1);
        appServerService.handleAgentEventForDependencies(events[0]!);
        const result = await appServerService.manageThreadDependencies({ ...parent, action: "list" });
        expect(result.dependencies[0]).toMatchObject({
          status: "delivered", outcome: "success", evidence: [{ prUrl: url, state: "satisfied" }],
        });
        expect(submitTurnIfIdle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(parent));
      } finally {
        publishLocalEvent.mockImplementation(async () => undefined);
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it("reassesses a child investigation once from its local PR status stream", async () => {
    const appState = await import("../state/app-state");
    const { buildThreadIdentityKey } = await import("@pwragent/shared/contracts/navigation");
    await withRenamedRepositoryStore("supervise-child-pr-", async ({ store, db }) => {
      const { appServerService, service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const automation = vi.spyOn(appServerService as unknown as { handlePrAutoDispatchSnapshots(): Promise<void> },
        "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
      const child = { backend: "codex", threadId: "investigation" } as const;
      const parent = { backend: "codex", threadId: "supervisor" } as const;
      const url = "https://github.com/pwrdrvr/PwrAgent/pull/4913";
      const open = githubPr({ org: "pwrdrvr", repo: "PwrAgent", number: 4913, url, state: "pending" });
      const publishAttachment = async (pr: PrSummary) => {
        await store.setThreadPullRequests({ ...child, prs: [pr], fetchedAt: Date.now() });
        service.setThreadPrAttachment(buildThreadIdentityKey(child.backend, child.threadId), {
          backend: child.backend, primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [pr],
          workspace: { gitOriginUrl: "https://github.com/pwrdrvr/PwrAgent.git", linkedDirectories: [] },
        });
      };
      try {
        const { dependencies: [wait] } = await appServerService.manageThreadDependencies({
          ...parent, action: "create", mode: "any",
          conditions: [{ ...child, when: "marked_done" }, { ...child, when: "pr_terminal" }],
          continuation: "Check the outstanding native measurements.",
        });
        expect(wait?.status).toBe("waiting");
        await publishAttachment(open);
        appServerService.handleAgentEventForDependencies({ backend: child.backend,
          notification: { method: "thread/pullRequests/updated", params: { threadId: child.threadId, prs: [open] } } });
        const list = () => appServerService.manageThreadDependencies({ ...parent, action: "list" });
        expect((await list()).dependencies[0]?.evidence[1]?.prUrl).toBe(url);
        const closed = { ...open, state: "closed", lifecycleState: "closed" } as const;
        fetchPullRequestByUrl.mockClear();
        readThread.mockClear();
        // The poll accepts the close, then a reopen before queued evaluation.
        // The durable attachment supplies membership and stays open throughout.
        const poll = (pr: PrSummary) => appServerService["applyPolledPrStatuses"]([pr], appServerService["nextPrObservationTimestamp"]());
        const initial = appServerService["nextPrObservationTimestamp"]();
        await appServerService["applyPolledPrStatuses"]([open], initial);
        await appServerService["applyPolledPrStatuses"]([closed], initial - 1);
        expect((await list()).dependencies[0]?.status).toBe("waiting");
        const closing = poll(closed);
        const reopening = poll(open);
        await Promise.all([closing, reopening]);
        expect((await store.getThreadOverlayState(child))?.prs?.[0]?.state).toBe(open.state);
        const delivered = (await list()).dependencies[0];
        expect(delivered?.status).toBe("delivered");
        expect(delivered?.evidence).toMatchObject([
          expect.objectContaining({ state: "waiting" }),
          expect.objectContaining({ state: "satisfied", reason: "PR closed without merging", prUrl: url }),
        ]);
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
        expect(fetchPullRequestByUrl).not.toHaveBeenCalled();
        expect(readThread).not.toHaveBeenCalled();
      } finally {
        automation.mockRestore();
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  async function checkOutstandingPrStatus(input: {
    laterObservation: "in-app-merge" | "identical-poll";
    headCheck: "pending" | "failing";
  }) {
    const { appServerService } = await import("../shell/ipc/app-server");
    await withRenamedRepositoryStore("outstanding-pr-status-", async ({ store }) => {
      const service = appServerService as unknown as {
        rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
        applyPolledPrStatuses: (prs: PrSummary[], fetchedAt: number) => Promise<string[]>;
        nextPrObservationTimestamp: () => number;
        handlePrAutoDispatchSnapshots: () => Promise<void>;
        prStatusRegistry: Map<string, unknown>;
      };
      const open = githubPr({ org: "fixture", repo: "overlapping-polls", number: 1, state: "passing",
        url: "https://github.com/fixture/overlapping-polls/pull/1" });
      const key = buildPullRequestStatusKey(open);
      const changed = { ...open, state: input.headCheck, checkState: input.headCheck };
      const observed = input.laterObservation === "identical-poll" ? {
        ...changed, lifecycleState: "merged" as const, mergedAt: Date.now(),
      } : changed;
      const suspended = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const automation = vi.spyOn(service, "handlePrAutoDispatchSnapshots")
        .mockImplementationOnce(async () => { suspended.resolve(); await resume.promise; })
        .mockResolvedValue(undefined);
      publishLocalEvent.mockClear();
      const initial = service.nextPrObservationTimestamp();
      await store.writePrStatusCacheEntries([{ provider: open.provider, prKey: key, pr: open, fetchedAt: initial }]);
      service.rememberPrStatuses([open], initial, "seed");
      const first = service.applyPolledPrStatuses([observed], service.nextPrObservationTimestamp());
      try {
        await suspended.promise;
        if (input.laterObservation === "identical-poll") {
          await expect(service.applyPolledPrStatuses([{ ...observed }], service.nextPrObservationTimestamp())).resolves.toEqual([]);
        } else {
          await appServerService.runObservedThreadPullRequestMerge({ backend: "codex", threadId: "merger" }, open.url,
            async () => ({ summary: "Merged", mergedUrl: open.url }));
        }
        resume.resolve();
        await first;
        // Once merged, both clients and a restart must see the terminal lifecycle.
        const lifecycles = publishLocalEvent.mock.calls.flatMap(([event]) => {
          const notification = (event as AgentEvent).notification;
          return notification.method === "pullRequest/status/updated" && notification.params.prKey === key
            ? [(notification.params.pr as PrSummary).lifecycleState]
            : [];
        });
        expect(lifecycles).toEqual(["merged"]);
        expect((await store.readPrStatusCache())[key]?.pr.lifecycleState).toBe("merged");
      } finally {
        resume.resolve();
        await first;
        service.prStatusRegistry.delete(key);
        automation.mockRestore();
      }
    });
  }

  it("does not publish a suspended open poll after an in-app merge", async () => {
    await checkOutstandingPrStatus({ laterObservation: "in-app-merge", headCheck: "pending" });
  });

  it("persists a suspended merge observation when the next poll agrees", async () => {
    await checkOutstandingPrStatus({ laterObservation: "identical-poll", headCheck: "pending" });
  });

  it("checks stack holds only for the PRs covered by the review, even with a held child attached", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      prStackHold: (pr: PrSummary) => Promise<string | undefined>;
    };
    const thread = { backend: "codex" as const, threadId: "stacked-review-target" };
    const pr = (number: number, headRefName: string, baseRefName: string) => githubPr({
      org: "fixture", repo: "stack-review", number, state: "passing", headRefName, baseRefName,
      url: `https://github.com/fixture/stack-review/pull/${number}`,
    });
    const parent = pr(1, "parent", "main");
    const child = pr(2, "child", "parent");
    const block = "Held by #1: repair in progress";
    const gate = vi.spyOn(service, "prStackHold").mockImplementation(async ({ number }) => number === 2 ? block : undefined);
    onTestFinished(() => gate.mockRestore());

    await fc.assert(fc.asyncProperty(fc.boolean(), fc.constantFrom("parent", "child", "both", "no-pr", "legacy", "unknown"), async (reverse, target) => {
      service.setThreadPrAttachment(`codex:${thread.threadId}`, {
        backend: thread.backend, primaryRepoKey: "github.com/fixture/stack-review",
        prs: reverse ? [child, parent] : [parent, child],
      });
      if (target === "legacy" || target === "unknown") {
        getCachedThreadSummary.mockReturnValueOnce(target === "legacy" ? { observedGitBranch: "parent" } as never : undefined);
      }
      const context: AppServerReviewContext | undefined = target === "legacy" || target === "unknown" ? undefined : {
        workspacePath: "/repo", pullRequest: target === "no-pr" ? null : target === "child" ? child : parent,
        ...(target === "both" ? { pullRequests: [parent, child] } : {}),
      };
      gate.mockClear();
      const review = { ...thread, context };
      const result = await appServerService.automationStackHold(review);
      // A repair of the parent can run immediately. A repair that includes
      // the child must wait for the unsettled parent. A review without
      // captured provenance can use the last observed checkout branch.
      expect(result).toBe(target === "child" || target === "both" ? block : undefined);
      expect(gate.mock.calls.map(([checked]) => checked.number)).toEqual(
        target === "parent" || target === "legacy" ? [1]
          : target === "child" ? [2] : target === "both" ? reverse ? [2] : [1, 2] : [],
      );
    }));
  });

  it("projects one checkout stack per review admission and rechecks it on the next admission", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { getDesktopStackReader } = await import("../stacks/stack-reader");
    const cwd = await mkdtemp(path.join(os.tmpdir(), "pwragent-review-stack-read-"));
    const restoreGit = isolateProcessGitEnvironment(cwd);
    onTestFinished(async () => {
      restoreGit();
      await rm(cwd, { recursive: true, force: true });
    });
    await runGitCommand(cwd, ["init", "-b", "main"]);
    await runGitCommand(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"]);
    const head = (await runGitCommand(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    await runGitCommand(cwd, ["branch", "lower"]);
    await runGitCommand(cwd, ["branch", "upper"]);
    const pr = (number: number, headRefName: string, baseRefName: string) => githubPr({
      org: "fixture", repo: "review-stack-read", number, state: "passing", mergeState: "mergeable",
      headRefName, baseRefName, headSha: head, baseSha: head, linkedDirectoryPaths: [cwd],
      url: `https://github.com/fixture/review-stack-read/pull/${number}`,
    });
    const prs = [pr(1, "lower", "main"), pr(2, "upper", "lower")];
    await writeFile(path.join(cwd, ".git", "gh-stack"), JSON.stringify({
      schemaVersion: 1, repository: "github.com:fixture/review-stack-read",
      stacks: [{ trunk: { branch: "main", head }, branches: prs.map(({ headRefName, number }) => ({
        branch: headRefName, head, base: head, pullRequest: { number },
      })) }],
    }));
    const thread = { backend: "codex" as const, threadId: "review-stack-read" };
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: AppServerBackendKind; primaryRepoKey: string; prs: PrSummary[] }) => void;
    };
    const stored = new Map<string, PrSummary[]>();
    readNavigationPullRequests.mockImplementation(refs => refs.map(({ threadId }) => stored.get(threadId) ?? []));
    const attach = (rows: PrSummary[], owner: { backend: AppServerBackendKind; threadId: string } = thread) => {
      stored.set(owner.threadId, rows);
      service.setThreadPrAttachment(buildThreadIdentityKey(owner.backend, owner.threadId), {
        backend: owner.backend, primaryRepoKey: "github.com/fixture/review-stack-read", prs: rows,
      });
    };
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const listing = vi.spyOn(getDesktopBackendRegistry(), "listThreads").mockResolvedValue([{
      id: thread.threadId, source: thread.backend, title: "Stacked review", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, path: cwd, kind: "local", label: "Review stack" }],
    }]);
    const project = vi.spyOn(getDesktopStackReader(), "read");
    onTestFinished(() => { listing.mockRestore(); project.mockRestore(); });
    const review = { ...thread, context: { workspacePath: cwd, pullRequest: prs[0], pullRequests: prs } };
    readNavigationPullRequests.mockClear();
    attach(prs);
    await expect(appServerService.automationStackHold(review)).resolves.toBeUndefined();
    expect(listing).toHaveBeenCalledTimes(1);
    expect(readNavigationPullRequests).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(1);

    attach([{ ...prs[0]!, state: "failing", checkState: "failing" }, prs[1]!]);
    await expect(appServerService.automationStackHold(review)).resolves.toBe("Held by #1: CI failing");
    expect(listing).toHaveBeenCalledTimes(2);
    expect(readNavigationPullRequests).toHaveBeenCalledTimes(2);
    expect(project).toHaveBeenCalledTimes(2);

    const linked = path.join(cwd, "linked");
    await runGitCommand(cwd, ["worktree", "add", linked, "upper"]);
    attach([prs[0]!, { ...prs[1]!, linkedDirectoryPaths: [linked] }]);
    listing.mockClear();
    readNavigationPullRequests.mockClear();
    project.mockClear();
    await expect(appServerService.automationStackHold(review)).resolves.toBeUndefined();
    expect(listing).toHaveBeenCalledTimes(1);
    expect(readNavigationPullRequests).toHaveBeenCalledTimes(1);
    expect(project.mock.calls.map(([, , directories]) => directories)).toEqual([[cwd], [linked]]);

    // A real projection binds the lower repair to its own thread. When its
    // activity clears, the same PRs and Git refs allow the upper review.
    await runGitCommand(cwd, ["switch", "lower"]);
    const lowerKey = buildThreadIdentityKey("claude", "review-stack-lower");
    attach([prs[0]!], { backend: "claude", threadId: "review-stack-lower" });
    attach([{ ...prs[1]!, linkedDirectoryPaths: [linked] }]);
    listing.mockResolvedValue([{
      id: thread.threadId, source: thread.backend, title: "Upper review", titleSource: "explicit",
      linkedDirectories: [{ id: linked, path: linked, kind: "local", label: "Upper" }],
    }, {
      id: "review-stack-lower", source: "claude", title: "Lower repair", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, path: cwd, kind: "local", label: "Lower" }],
    }]);
    const observation = { readActivity: vi.fn(), heldBy: vi.fn(), observeOperation: vi.fn(), unavailable: vi.fn() };
    let repairing = true;
    const activity = vi.spyOn(appServerService, "stackThreadActivity").mockImplementation(async (key) => {
      expect(observation.readActivity).toHaveBeenCalledWith(key);
      return { repair: key === lowerKey && repairing };
    });
    onTestFinished(() => activity.mockRestore());
    await expect(appServerService.automationStackHold(review, observation)).resolves.toBe("Held by #1: repair in progress");
    expect(observation.heldBy).toHaveBeenCalledExactlyOnceWith(lowerKey);
    expect(observation.observeOperation).toHaveBeenCalledWith(expect.arrayContaining([lowerKey]), false);
    repairing = false;
    observation.heldBy.mockClear();
    await expect(appServerService.automationStackHold(review, observation)).resolves.toBeUndefined();
    expect(observation.heldBy).not.toHaveBeenCalled();
    const preflight = vi.spyOn(getDesktopStackReader(), "preflightCatalogs").mockResolvedValueOnce([{ status: "unavailable" }]);
    onTestFinished(() => preflight.mockRestore());
    await expect(appServerService.automationStackHold(review, observation))
      .resolves.toBe("Held while stack settlement is unavailable");
    expect(observation.unavailable).toHaveBeenCalledOnce();
  });

  it("rechecks late PR attachments for the workspace and branch captured by the review", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const service = appServerService as unknown as {
      setThreadPrAttachment: (key: string, attachment: { backend: "codex"; primaryRepoKey: string; prs: PrSummary[] }) => void;
      prStackHold: (pr: PrSummary) => Promise<string | undefined>;
    };
    const thread = { backend: "codex" as const, threadId: "review-late-pr" };
    const review = { ...thread, context: { workspacePath: "/review/checkout", gitBranch: "upper", pullRequest: null } };
    const pr = (number: number, headRefName: string, linkedDirectory: string) => githubPr({
      org: "fixture", repo: "review-late-pr", number, state: "passing", headRefName, baseRefName: "lower",
      linkedDirectoryPaths: [linkedDirectory], url: `https://github.com/fixture/review-late-pr/pull/${number}`,
    });
    const otherCheckout = pr(1, "upper", "/other/checkout");
    const otherBranch = pr(2, "other", "/review/checkout");
    const upper = pr(3, "upper", "/review/checkout");
    const attach = (prs: PrSummary[]) => service.setThreadPrAttachment(`codex:${thread.threadId}`, {
      backend: thread.backend, primaryRepoKey: "github.com/fixture/review-late-pr", prs,
    });
    const gate = vi.spyOn(service, "prStackHold").mockResolvedValue("Held by #4: CI failing");
    onTestFinished(() => gate.mockRestore());
    attach([otherCheckout, otherBranch]);
    await expect(appServerService.automationStackHold(review)).resolves.toBeUndefined();
    expect(gate).not.toHaveBeenCalled();

    attach([otherCheckout, otherBranch, upper]);
    await expect(appServerService.automationStackHold(review)).resolves.toBe("Held by #4: CI failing");
    expect(gate.mock.calls.map(([pr]) => pr.number)).toEqual([upper.number]);
  });

  it("uses the owner's canonical pending repair key in the navigation stack projection", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const { loadLocalNavigationQueryIndex } = await import("../app-server/navigation-query-source");
    const { getDesktopStackReader } = await import("../stacks/stack-reader");
    registerAppServerIpcHandlers();
    const thread = { backend: "codex" as const, threadId: "stack-rename" };
    const threadKey = `codex:${thread.threadId}`;
    const pr = githubPr({
      org: "fixture", repo: "stack-renamed", number: 17, state: "passing", headRefName: "topic", baseRefName: "main",
      url: "https://github.com/fixture/stack-renamed/pull/17",
    });
    const oldUrl = "https://github.com/fixture/stack-old/pull/17";
    fetchPullRequestByUrl.mockResolvedValueOnce(pr);
    await appServerService.resolvePullRequestReference({ url: oldUrl });
    getThreadPrAutoDispatchPending.mockResolvedValue({ pending: { prKey: "github.com/fixture/stack-old#17" } } as never);
    const registry = {
      ...getDesktopBackendRegistry(),
      listThreads: async () => [{
        id: thread.threadId, title: "Stack with a pending repair", titleSource: "explicit", source: thread.backend, gitBranch: "topic",
        linkedDirectories: [{ id: "rename", label: "Rename", kind: "local", path: "/repo/stack-rename" }],
      }],
    } as unknown as ReturnType<typeof getDesktopBackendRegistry>;
    const activities: unknown[] = [];
    const reader = vi.spyOn(getDesktopStackReader(), "read").mockImplementation(async (_rows, _prs, _scope, activity) => {
      activities.push(await activity?.(threadKey));
      return { stacks: [], catalogs: [] };
    });
    onTestFinished(() => { reader.mockRestore(); getThreadPrAutoDispatchPending.mockResolvedValue(undefined); });
    readNavigationPullRequests.mockImplementation((refs) => refs.map(() => [pr]));
    const expected = await appServerService.stackThreadActivity(threadKey);
    expect(expected.pendingRepairPrKey).toBe(buildPullRequestStatusKey(pr));
    await loadLocalNavigationQueryIndex({ registry, callerReason: "stack-rename", includeStacks: true });
    expect(activities).toEqual([expected]);
  });

  it("reuses the stacked index across pending GitHub mergeability reads and refreshes it for real status changes", async () => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const { loadLocalNavigationQueryIndex } = await import("../app-server/navigation-query-source");
    const { StackReader } = await import("../stacks/stack-reader");
    const { getDesktopBackendRegistry } = await import("../app-server/backend-registry");
    const { getDesktopOverlayStore } = await import("../storage/desktop-overlay-store");
    const service = appServerService as unknown as {
      rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
      applyPolledPrStatuses: (prs: PrSummary[], fetchedAt: number) => Promise<string[]>;
      nextPrObservationTimestamp: () => number;
      handlePrAutoDispatchSnapshots: () => Promise<void>;
      prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
    };
    await withRenamedRepositoryStore("transient-mergeability-", async ({ store }) => {
      const pr = githubPr({
        org: "fixture", repo: "stack-mergeability", number: 1, state: "passing", mergeState: "mergeable",
        url: "https://github.com/fixture/stack-mergeability/pull/1",
        headRefName: "topic", baseRefName: "main", headSha: "a".repeat(40), baseSha: "b".repeat(40),
      });
      const key = buildPullRequestStatusKey(pr);
      const unknown = { ...pr, mergeState: "unknown" as const };
      const thread: NavigationThreadSummary = {
        id: "stack-mergeability", source: "codex", title: "Stacked", titleSource: "explicit", gitBranch: "topic",
        linkedDirectories: [{ id: "/repo/stack", path: "/repo/stack", kind: "local", label: "Stack" }],
        inbox: { inInbox: false },
      };
      const registry = {
        ...getDesktopBackendRegistry(), listThreads: async () => [thread],
      } as unknown as ReturnType<typeof getDesktopBackendRegistry>;
      const read = () => loadLocalNavigationQueryIndex({ registry, callerReason: "stack-mergeability", includeStacks: true });
      const stackReads = vi.spyOn(StackReader.prototype, "read").mockResolvedValue({ stacks: [], catalogs: [] });
      const automation = vi.spyOn(service, "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      overlayStoreFixture.stable = getDesktopOverlayStore();
      readNavigationPullRequests.mockImplementation((refs) => refs.map(() => [pr]));
      publishLocalEvent.mockImplementation(async (event) => {
        emitRegistryEvent(event);
        return undefined;
      });
      const poll = (observed: PrSummary) => service.applyPolledPrStatuses([observed], service.nextPrObservationTimestamp());
      const statuses = () => publishLocalEvent.mock.calls.flatMap(([event]) => {
        const notification = (event as AgentEvent).notification;
        return notification.method === "pullRequest/status/updated" && notification.params.prKey === key
          ? [notification.params.pr as PrSummary] : [];
      });
      try {
        const initial = service.nextPrObservationTimestamp();
        await store.writePrStatusCacheEntries([{ provider: pr.provider, prKey: key, pr, fetchedAt: initial }]);
        service.rememberPrStatuses([pr], initial, "seed");
        await read();
        expect(stackReads).toHaveBeenCalledTimes(1);

        // Pending computations between the same tips must leave the last result
        // and the existing stack projection intact, even after GitHub settles again.
        const changedKeys: string[] = [];
        for (const observation of [unknown, pr, unknown, pr]) {
          changedKeys.push(...await poll(observation));
          await read();
        }
        expect({ statuses: statuses().map((status) => status.mergeState), stackReads: stackReads.mock.calls.length })
          .toEqual({ statuses: [], stackReads: 1 });
        expect(changedKeys).toEqual([]);
        expect(service.prStatusRegistry.get(key)?.fetchedAt).toBeGreaterThan(initial);
        expect((await store.readPrStatusCache())[key]?.fetchedAt).toBe(initial);

        const conflict = { ...pr, mergeState: "conflicting" as const };
        await expect(poll(conflict)).resolves.toEqual([key]);
        await read();
        await expect(poll(unknown)).resolves.toEqual([]);
        await read();
        await expect(poll(pr)).resolves.toEqual([key]);
        await read();
        // Independent readiness changes still reach stack readers while GitHub computes.
        await expect(poll({ ...unknown, state: "failing", checkState: "failing" })).resolves.toEqual([key]);
        await read();
        expect(statuses().map(({ mergeState, checkState }) => [mergeState, checkState])).toEqual([
          ["conflicting", "passing"], ["mergeable", "passing"], ["mergeable", "failing"],
        ]);
        expect(stackReads).toHaveBeenCalledTimes(4);

        // The new head has no CI result yet. Its unknown check state is
        // valid evidence for this head and is published with the same PR key.
        const newHead: PrSummary = { ...unknown, headSha: "c".repeat(40), state: "unknown", checkState: "unknown" };
        const headObservedAt = service.nextPrObservationTimestamp();
        await expect(service.applyPolledPrStatuses([newHead], headObservedAt)).resolves.toEqual([key]);
        expect(statuses().at(-1)).toMatchObject({ url: pr.url, number: pr.number,
          headSha: newHead.headSha, lifecycleState: "open", checkState: "unknown", mergeState: "unknown" });
        // A slower response for the old head cannot restore its passing dot.
        await expect(service.applyPolledPrStatuses([pr], headObservedAt - 1)).resolves.toEqual([]);
        expect(service.prStatusRegistry.get(key)?.pr).toMatchObject({ headSha: newHead.headSha, checkState: "unknown" });
        await expect(poll({ ...newHead, state: "pending", checkState: "pending" })).resolves.toEqual([key]);
        expect(statuses().slice(-2).map((status) => [buildPullRequestStatusKey(status), status.checkState]))
          .toEqual([[key, "unknown"], [key, "pending"]]);
      } finally {
        emitRegistryEvent({ notification: { method: "thread/name/updated" } });
        readNavigationPullRequests.mockImplementation((refs) => refs.map(() => []));
        publishLocalEvent.mockImplementation(async () => undefined);
        overlayStoreFixture.stable = undefined;
        service.prStatusRegistry.delete(key);
        clock.mockRestore();
        automation.mockRestore();
        stackReads.mockRestore();
      }
    });
  });

  it("keeps same-tip mergeability across scheduled discovery and by-number polls", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    await withRenamedRepositoryStore("mergeability-scheduled-discovery-", async ({ store, refresh }) => {
      const request = {
        backend: "codex", threadId: "mergeability-discovery", branch: "topic",
        directoryPaths: ["/repo/mergeability-discovery"], trigger: "scheduled",
      } satisfies RefreshThreadPullRequestsRequest;
      const pr = githubPr({
        org: "fixture", repo: "mergeability-discovery", number: 1, state: "passing", mergeState: "mergeable",
        url: "https://github.com/fixture/mergeability-discovery/pull/1",
        headRefName: "topic", baseRefName: "main", headSha: "a".repeat(40), baseSha: "b".repeat(40),
        linkedDirectoryPaths: request.directoryPaths,
      });
      const key = buildPullRequestStatusKey(pr);
      const initial = service["nextPrObservationTimestamp"]();
      await store.setThreadPullRequests({
        ...request, prs: [pr], fetchedAt: Date.now() - 120_000, refreshKey: buildThreadPrRequestKey(request),
      });
      await store.writePrStatusCacheEntries([{ provider: pr.provider, prKey: key, fetchedAt: initial, pr }]);
      service["rememberPrStatuses"]([pr], initial, "seed");
      const automation = vi.spyOn(service as unknown as { handlePrAutoDispatchSnapshots: () => Promise<void> },
        "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
      try {
        detectPullRequestsForThread.mockResolvedValueOnce([{ ...pr, mergeState: "unknown" }]);
        await refresh(request);
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);
        await expect(service["applyPolledPrStatuses"]([pr], service["nextPrObservationTimestamp"]())).resolves.toEqual([]);
        // A scheduled lookup and the following definitive poll must preserve
        // the published projection and the attachment row for identical tips.
        expect(publishLocalEvent.mock.calls.map(([event]) => (event as AgentEvent).notification.method))
          .not.toContain("pullRequest/status/updated");
        expect(publishLocalEvent.mock.calls.map(([event]) => (event as AgentEvent).notification.method))
          .not.toContain("thread/pullRequests/updated");
        expect((await store.readPrStatusCache())[key]?.pr.mergeState).toBe("mergeable");
        expect((await store.getThreadOverlayState(request))?.prs?.[0]?.mergeState).toBe("mergeable");
      } finally {
        service["prStatusRegistry"].delete(key);
        automation.mockRestore();
      }
    });
  });

  it.each([true, false])("waits for forge discovery across repeated requests to start PR polling (initially enabled: %s)", async (initiallyEnabled) => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { getForgeHostRegistry } = await import("../pr-status/forge-host-registry");
    const forge = getForgeHostRegistry();
    const discovery = Promise.withResolvers<Awaited<ReturnType<typeof forge.discoverAll>>>();
    const unavailable: Awaited<ReturnType<typeof forge.discoverAll>> = {
      github: { state: "unavailable", hosts: [] }, gitlab: { state: "unavailable", hosts: [] },
    };
    const hosts = vi.spyOn(forge, "discoverAll").mockReturnValue(discovery.promise);
    try {
      await Promise.all([service["loadPrStatusRegistry"](), service.threadPullRequestLookup.loadPrLookupRegistry()]);
      service["backgroundPrPollingEnabled"] = initiallyEnabled;
      service["ensurePrPollingSchedulerStarted"]();
      const start = vi.spyOn(service["prPollingScheduler"]!, "start");
      service["ensurePrPollingSchedulerStarted"]();
      expect(start).not.toHaveBeenCalled();
      discovery.resolve(unavailable);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(start).toHaveBeenCalledTimes(initiallyEnabled ? 1 : 0);
      service["backgroundPrPollingEnabled"] = true;
      service["ensurePrPollingSchedulerStarted"]();
      service["ensurePrPollingSchedulerStarted"]();
      expect(start).toHaveBeenCalledOnce();
      expect(hosts).toHaveBeenCalledOnce();
    } finally {
      discovery.resolve(unavailable);
      await service.close();
      hosts.mockRestore();
    }
  });

  it("does not start PR polling or retry watch work when forge discovery settles after shutdown begins", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { getForgeHostRegistry } = await import("../pr-status/forge-host-registry");
    const forge = getForgeHostRegistry();
    const discovery = Promise.withResolvers<Awaited<ReturnType<typeof forge.discoverAll>>>();
    const unavailable: Awaited<ReturnType<typeof forge.discoverAll>> = {
      github: { state: "unavailable", hosts: [] }, gitlab: { state: "unavailable", hosts: [] },
    };
    const tasks = service as unknown as {
      retryPendingPrTerminalWatches(): Promise<void>;
      retryPendingSandboxCleanups(): Promise<void>;
    };
    const hosts = vi.spyOn(forge, "discoverAll").mockReturnValue(discovery.promise);
    const watches = vi.spyOn(tasks, "retryPendingPrTerminalWatches").mockResolvedValue(undefined);
    const cleanups = vi.spyOn(tasks, "retryPendingSandboxCleanups").mockResolvedValue(undefined);
    try {
      await Promise.all([service["loadPrStatusRegistry"](), service.threadPullRequestLookup.loadPrLookupRegistry()]);
      service["backgroundPrPollingEnabled"] = true;
      service["ensurePrPollingSchedulerStarted"]();
      const scheduler = service["prPollingScheduler"]!;
      const start = vi.spyOn(scheduler, "start");
      service.preparePrPollingShutdown();
      discovery.resolve(unavailable);
      await new Promise<void>(resolve => setImmediate(resolve));
      service["ensurePrPollingSchedulerStarted"]();
      expect({ starts: start.mock.calls.length, watches: watches.mock.calls.length, cleanups: cleanups.mock.calls.length, discovery: hosts.mock.calls.length })
        .toEqual({ starts: 0, watches: 0, cleanups: 0, discovery: 1 });
    } finally {
      discovery.resolve(unavailable);
      await service.close();
      hosts.mockRestore();
      watches.mockRestore();
      cleanups.mockRestore();
    }
  });

  it("publishes one transcript batch per window for attached and mentioned PRs in a poll", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const batch = [1, 2, 3].map((number) => githubPr({
      org: "fixture", repo: "mergeability-transcript", number, state: "passing", mergeState: "mergeable",
      url: `https://github.com/fixture/mergeability-transcript/pull/${number}`,
      headSha: "a".repeat(40), baseSha: "b".repeat(40),
    }));
    const attached = batch.slice(0, 2);
    const threadKey = "codex:mergeability-transcript";
    const sender = 42;
    const publish = vi.fn();
    const previous = { scheduler: service["prPollingScheduler"], polling: service["backgroundPrPollingEnabled"] };
    const automation = vi.spyOn(service as unknown as { handlePrAutoDispatchSnapshots: () => Promise<void> },
      "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
    const subscriptions = service["transcriptPrSubscriptions"];
    try {
      service["backgroundPrPollingEnabled"] = false;
      service["prPollingScheduler"] = undefined;
      await service["loadPrStatusRegistry"]();
      await service.threadPullRequestLookup.loadPrLookupRegistry();
      service["ensurePrPollingSchedulerStarted"]();
      service["setThreadPrAttachment"](threadKey, { backend: "codex", primaryRepoKey: "github.com/fixture/mergeability-transcript", prs: attached });
      service["rememberPrStatuses"](attached, service["nextPrObservationTimestamp"](), "seed");
      subscriptions.set(sender, { updates: batch.map(({ url }) => ({ url, visible: true })), removedUrls: [] }, publish);
      const byKey = new Map(batch.map((pr) => [buildPullRequestStatusKey(pr), service["nextPrObservationTimestamp"]()]));
      const pending = batch.map((pr) => ({ ...pr, mergeState: "unknown" as const }));
      await service["prPollingScheduler"]!["deps"].applyResults(pending, service["nextPrObservationTimestamp"](), byKey);
      expect(publish).toHaveBeenCalledTimes(1);
      // Each PR retains its acquisition time. Mention-only results never enter the registry.
      expect(publish.mock.calls[0]?.[0].statuses).toEqual(batch.map((pr) => ({
        pr: expect.objectContaining({ url: pr.url, mergeState: pr.number === 3 ? "unknown" : "mergeable" }),
        fetchedAt: byKey.get(buildPullRequestStatusKey(pr)),
      })));
      expect(service["prStatusRegistry"].has(buildPullRequestStatusKey(batch[2]!))).toBe(false);
    } finally {
      subscriptions.clearSender(sender);
      service["setThreadPrAttachment"](threadKey, undefined);
      for (const pr of batch) service["prStatusRegistry"].delete(buildPullRequestStatusKey(pr));
      service["prPollingScheduler"] = previous.scheduler;
      service["backgroundPrPollingEnabled"] = previous.polling;
      automation.mockRestore();
    }
  });

  it("delivers base-only advances exactly once to opted-in listeners without ordinary PR churn", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const ordinary = vi.fn();
    const revisions = vi.fn();
    const unsubscribe = service.onPrStatusTransition(ordinary);
    const unsubscribeRevisions = service.onPrStatusTransition(revisions, { includeBaseOnly: true });
    const pr = githubPr({
      org: "fixture", repo: "base-observer", number: 101, state: "passing", mergeState: "mergeable",
      url: "https://github.com/fixture/base-observer/pull/101", headSha: "a".repeat(40), baseRefName: "main",
    });
    const initial = service["nextPrObservationTimestamp"]();
    const b = "b".repeat(40);
    const c = "c".repeat(40);
    try {
      // The oracle counts accepted known-to-known changes, excluding hydration, repeats and stale polls.
      for (const [time, baseSha] of [[0, undefined], [1, b], [2, c], [3, c], [1, b]] as const) {
        service["rememberPrStatuses"]([{ ...pr, baseSha }], initial + time, "background-poll");
      }
      expect(ordinary).not.toHaveBeenCalled();
      expect(revisions.mock.calls.map(([event]) => event.changed)).toEqual([{ baseSha: { from: b, to: c } }]);
      unsubscribeRevisions();
      service["rememberPrStatuses"]([{ ...pr, baseSha: b }], initial + 4, "background-poll");
      expect(revisions).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      unsubscribeRevisions();
      service["prStatusRegistry"].delete(buildPullRequestStatusKey(pr));
    }
  });

  it("reloads confirmed base-only mergeability from one SQLite commit without status churn", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    await withRenamedRepositoryStore("mergeability-base-tip-", async ({ store }) => {
      const prs = [1, 2].map((number) => githubPr({
        org: "fixture", repo: "mergeability-base-tip", number, state: "passing", mergeState: "mergeable",
        url: `https://github.com/fixture/mergeability-base-tip/pull/${number}`,
        headRefName: `topic-${number}`, headSha: String(number).repeat(40), baseRefName: "main", baseSha: "b".repeat(40),
      }));
      const keys = prs.map(buildPullRequestStatusKey);
      const initial = service["nextPrObservationTimestamp"]();
      const wasLoaded = service["prStatusRegistryLoaded"];
      const automation = vi.spyOn(service as unknown as { handlePrAutoDispatchSnapshots: () => Promise<void> },
        "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
      const poll = (observed: PrSummary[]) => service["applyPolledPrStatuses"](observed, service["nextPrObservationTimestamp"]());
      try {
        await store.writePrStatusCacheEntries(prs.map((pr) => ({
          provider: pr.provider, prKey: buildPullRequestStatusKey(pr), fetchedAt: initial, pr,
        })));
        service["rememberPrStatuses"](prs, initial, "seed");
        const advanced = prs.map((pr) => ({ ...pr, baseSha: "c".repeat(40) }));
        const navigationVersion = store.readNavigationSourceVersion();
        const { writes } = await measureSqliteWrites(() => expect(poll(advanced)).resolves.toEqual([]));
        expect(store.readNavigationSourceVersion()).toBe(navigationVersion);
        for (const key of keys) service["prStatusRegistry"].delete(key);
        service["prStatusRegistryLoaded"] = false;
        await service["loadPrStatusRegistry"]();
        expect(keys.map((key) => service["prStatusRegistry"].get(key)?.pr.baseSha)).toEqual(advanced.map((pr) => pr.baseSha));
        const repeated = await measureSqliteWrites(async () => {
          await expect(poll(advanced.map((pr) => ({ ...pr, mergeState: "unknown" })))).resolves.toEqual([]);
          await expect(poll(advanced)).resolves.toEqual([]);
        });
        expect(repeated.writes.commits).toBe(0);
        expect(publishLocalEvent.mock.calls.map(([event]) => (event as AgentEvent).notification.method))
          .not.toContain("pullRequest/status/updated");
        expectSqliteWriteBudget({
          scenario: "github-pr-mergeability-base-tip-poll", writes,
          note: "One commit for two confirmed base-tip advances in a poll (~4 MB WAL/day at one advancing batch/minute over eight hours). Repeated observations of the same tips make zero writes.",
        });
      } finally {
        for (const key of keys) service["prStatusRegistry"].delete(key);
        service["prStatusRegistryLoaded"] = wasLoaded;
        automation.mockRestore();
      }
    });
  });

  it.each(["secondary", "settled"])("invalidates stack display without publishing a %s PR over peer status", async (kind) => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { forgetGithubForgeStacks, recordGithubForgeStack } = await import("../stacks/github-forge-stacks");
    const pr = githubPr({ org: "fixture", repo: "peer-only", number: 17, state: "pending",
      url: "https://github.com/fixture/peer-only/pull/17", explicitlyAttached: true });
    const key = "codex:peer-only";
    const prKey = buildPullRequestStatusKey(pr);
    try {
      if (kind === "settled") service["settledNavigationThreadKeys"].add(key);
      service["setThreadPrAttachment"](key, {
        backend: "codex", primaryRepoKey: kind === "settled" ? "github.com/fixture/peer-only" : "github.com/fixture/other", prs: [pr],
      });
      service["rememberPrStatuses"]([pr], 1, "seed");
      expect(service.isPullRequestLocallyMonitored(prKey)).toBe(false);
      publishLocalEvent.mockClear();
      recordGithubForgeStack({ repository: "github.com:fixture/peer-only", number: 20, trunk: "main",
        layers: [17, 18].map((number) => ({ number, branch: String(number), open: true, merged: false })) });
      expect(service.getCachedPrStatus(prKey)?.pr.githubStack?.position).toBe(1);
      expect(publishLocalEvent.mock.calls.map(([event]) => (event as AgentEvent).notification.method))
        .toEqual(["navigation/invalidated"]);
    } finally {
      service["settledNavigationThreadKeys"].delete(key);
      service["setThreadPrAttachment"](key, undefined);
      service["prStatusRegistry"].delete(prKey);
      forgetGithubForgeStacks();
    }
  });

  it("updates an old-name attachment when the canonical repository reports its stack", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { forgetGithubForgeStacks, recordGithubForgeStack } = await import("../stacks/github-forge-stacks");
    const old = githubPr({ org: "fixture", repo: "old-stack", number: 17, state: "pending",
      url: "https://github.com/fixture/old-stack/pull/17", explicitlyAttached: true, linkedDirectoryPaths: ["/repo"] });
    const current = githubPr({ org: "fixture", repo: "new-stack", number: 17, state: "passing",
      url: "https://github.com/fixture/new-stack/pull/17" });
    const key = "codex:old-stack";
    try {
      service["setThreadPrAttachment"](key, { backend: "codex", primaryRepoKey: "github.com/fixture/old-stack", prs: [old] });
      service["learnPullRequestRepository"](old.url, current);
      service["rememberPrStatuses"]([current], 1, "poll");
      publishLocalEvent.mockClear();
      recordGithubForgeStack({ repository: "github.com:fixture/new-stack", number: 20, trunk: "main",
        layers: [17, 18].map((number) => ({ number, branch: String(number), open: true, merged: false })) });
      expect(service["attachedPrsByThreadKey"].get(key)?.prs).toMatchObject([{
        url: current.url, state: "passing", githubStack: { position: 1 }, explicitlyAttached: true, linkedDirectoryPaths: ["/repo"],
      }]);
      expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
        navigationPullRequestKeyAliases: [buildPullRequestStatusKey(old)],
        notification: expect.objectContaining({ method: "pullRequest/status/updated" }),
      }));
    } finally {
      service["setThreadPrAttachment"](key, undefined);
      service["prStatusRegistry"].delete(buildPullRequestStatusKey(current));
      forgetGithubForgeStacks();
    }
  });

  it("one stack read updates all registered members and survives late and missing PR fields", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { forgetGithubForgeStacks, parseGithubForgeStack, recordGithubForgeStack } = await import("../stacks/github-forge-stacks");
    const repo = "stack-observation";
    const prs = [253, 254, 256, 257, 258].map((number) => githubPr({
      org: "fixture", repo, number, state: "passing", url: `https://github.com/fixture/${repo}/pull/${number}`,
    }));
    const places = prs.map((_, index) => ({ number: 255, position: index + 1, size: prs.length }));
    const observe = (rows: PrSummary[], timestamp: number) => service["rememberPrStatuses"](rows, timestamp, "poll");
    const positions = () => service["canonicalizePrs"](prs).map((pr) => pr.githubStack);
    const discovery = vi.spyOn(service["githubForgeStackDiscovery"], "observe").mockReturnValue(undefined);
    const record = (members: PrSummary[]) => recordGithubForgeStack(parseGithubForgeStack(
      { host: "github.com", owner: "fixture", repo }, 255, {
        base: { ref: "main" }, pull_requests: members.map(({ number }) => ({ number, state: "open", head: { ref: String(number) } })),
      })!);
    try {
      for (const pr of prs) {
        service["setThreadPrAttachment"](`codex:${pr.number}`, { backend: "codex", primaryRepoKey: `github.com/fixture/${repo}`, prs: [pr] });
      }
      observe(prs.slice(0, 4), 10);
      publishLocalEvent.mockClear();
      record(prs);
      expect(positions()).toEqual(places);
      expect(service["prStatusRegistry"].get(buildPullRequestStatusKey(prs[1]!))?.fetchedAt).toBe(10);
      expect(publishLocalEvent.mock.calls.flatMap(([event]) => {
        const notification = (event as AgentEvent).notification;
        return notification.method === "pullRequest/status/updated" ? [(notification.params.pr as PrSummary).githubStack] : [];
      })).toEqual(places.slice(0, 4));
      observe(prs, 20);
      expect(positions()).toEqual(places);
      record(prs.slice(1));
      expect(positions()).toEqual([undefined, ...places.slice(1).map((place, index) => ({ ...place, size: 4, position: index + 1 }))]);
    } finally {
      for (const pr of prs) {
        service["setThreadPrAttachment"](`codex:${pr.number}`, undefined);
        service["prStatusRegistry"].delete(buildPullRequestStatusKey(pr));
      }
      discovery.mockRestore();
      forgetGithubForgeStacks();
    }
  });

  it("publishes a base-only update for an open native stack PR once", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
    await withRenamedRepositoryStore("native-stack-base-tip-", async ({ store }) => {
      const pr = githubPr({
        org: "fixture", repo: "native-stack-base-tip", number: 1, state: "passing", mergeState: "mergeable",
        url: "https://github.com/fixture/native-stack-base-tip/pull/1",
        headRefName: "topic", headSha: "a".repeat(40), baseRefName: "main", baseSha: "b".repeat(40),
        githubStack: { number: 1, position: 1, size: 2 },
      });
      const key = buildPullRequestStatusKey(pr);
      const initial = service["nextPrObservationTimestamp"]();
      const automation = vi.spyOn(service as unknown as { handlePrAutoDispatchSnapshots: () => Promise<void> },
        "handlePrAutoDispatchSnapshots").mockResolvedValue(undefined);
      const discovery = vi.spyOn(service["githubForgeStackDiscovery"], "observe").mockReturnValue(undefined);
      const poll = (observed: PrSummary) => service["applyPolledPrStatuses"]([observed], service["nextPrObservationTimestamp"]());
      try {
        await store.writePrStatusCacheEntries([{ provider: pr.provider, prKey: key, fetchedAt: initial, pr }]);
        service["rememberPrStatuses"]([pr], initial, "seed");
        publishLocalEvent.mockClear();
        const advanced = { ...pr, baseSha: "c".repeat(40) };
        const first = await measureSqliteWrites(() => poll(advanced));
        const duplicate = await measureSqliteWrites(() => poll(advanced));
        expect(first.writes.commits).toBe(1);
        expect(duplicate.writes.commits).toBe(0);
        const published = publishLocalEvent.mock.calls.flatMap(([event]) => {
          const notification = (event as AgentEvent).notification;
          return notification.method === "pullRequest/status/updated" && notification.params.prKey === key
            ? [(notification.params.pr as PrSummary).baseSha] : [];
        });
        expect(published).toEqual([advanced.baseSha]);
      } finally {
        service["prStatusRegistry"].delete(key);
        automation.mockRestore();
        discovery.mockRestore();
      }
    });
  });

  it.each((["in-app-merge", "identical-poll"] as const).flatMap(laterObservation =>
    (["pending", "failing"] as const).map(headCheck => ({ laterObservation, headCheck }))))(
    "preserves terminal PR status across $laterObservation with a $headCheck check",
    checkOutstandingPrStatus,
  );

  async function checkSharedPrMerge(input: {
    count: number;
    mergerIndex: number;
    source: "poll" | "button" | "racing_poll";
    lockedPrefix?: number;
    mergerRestriction?: "lock" | "archive" | "secondary" | "capacity";
    measureWrites?: boolean;
  }) {
    const appState = await import("../state/app-state");
    const { GithubPrFetcher } = await import("../pr-status/github-pr-fetcher");
    const { MERGE_BUILD_WAITING_REASON } = await import("../app-server/thread-dependency-merge-builds");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { measureSqliteWrites } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    const { registerThreadPullRequestMergeIpcHandlers } = await import("../shell/ipc/thread-pull-request-merge-ipc");
    const { THREAD_PULL_REQUEST_MERGE_CHANNEL } = await import("../../shared/ipc");
    await withRenamedRepositoryStore("shared-pr-merge-", async ({ store, db }) => {
      const { appServerService, service, restore } = await renamedRepositoryService();
      const internal = service as unknown as {
        rememberPrStatuses: (prs: PrSummary[], fetchedAt: number, source: string) => PrStatusObservations;
        applyPolledPrStatuses: (prs: PrSummary[], fetchedAt: number) => Promise<string[]>;
        writePrStatusesToCache: (prs: PrSummary[], fetchedAt: number) => Promise<void>;
        nextPrObservationTimestamp: () => number;
        electMergeBuildWatch: (...args: unknown[]) => Promise<void>;
        prStatusRegistry: Map<string, unknown>;
      };
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const refresh = vi.spyOn(appServerService, "refreshOwnedThreadPullRequests").mockRejectedValue(new Error("No forge read"));
      const registry = backendRegistryLifecycle.get() as Record<string, unknown>;
      registry.resolveThreadWorkspaceCwd = async () => "/fixture/project";
      overlayStoreFixture.stable = store;
      watchMergeBuilds.enabled = true;
      const pr = githubPr({ org: "fixture", repo: "shared-merge", number: 41, state: "passing",
        explicitlyAttached: true, title: "Change build output", url: "https://github.com/fixture/shared-merge/pull/41" });
      const key = buildPullRequestStatusKey(pr);
      const merged = { ...pr, lifecycleState: "merged" as const, mergedAt: Date.now() };
      const threads = Array.from({ length: input.count }, (_, index) => ({
        backend: index === 0 ? "acp:antigravity" as const : "codex" as const,
        threadId: `shared-${index}`,
      }));
      const merger = threads[input.mergerIndex % threads.length]!;
      const locked = threads.slice(0, input.lockedPrefix ?? 0);
      const eligible = threads.filter((thread) => !locked.includes(thread) && (!input.mergerRestriction || thread !== merger));
      const winner = input.source !== "poll" && eligible.includes(merger) ? merger : eligible[0];
      const transitions = vi.fn();
      const unsubscribe = appServerService.onPrStatusTransition(transitions);
      const ghPort = GithubPrFetcher.prototype as unknown as {
        resolveGhCommand: () => Promise<string>;
        mergeIdentifiedPullRequest: () => Promise<import("../pr-status/thread-pull-request-merge").ThreadPullRequestMergeResult>;
      };
      const command = vi.spyOn(ghPort, "resolveGhCommand").mockResolvedValue("/fixture/gh");
      const gh = vi.spyOn(ghPort, "mergeIdentifiedPullRequest").mockImplementation(async () => {
        if (input.source === "racing_poll") {
          await internal.applyPolledPrStatuses([merged], internal.nextPrObservationTimestamp());
        }
        return { summary: "Squash-merged", mergedUrl: pr.url };
      });
      const election = vi.spyOn(internal, "electMergeBuildWatch");
      const readPort = internal as unknown as {
        readDependencyThread: (condition: { threadId: string }, mode?: "recover" | "verified") => Promise<unknown>;
      };
      const readSnapshot = readPort.readDependencyThread.bind(readPort);
      const read = vi.spyOn(readPort, "readDependencyThread");
      let changedWhileReading = false;
      read.mockImplementation(async (...args) => {
        const snapshot = await readSnapshot(...args);
        if (!changedWhileReading && args[0].threadId === merger.threadId) {
          changedWhileReading = true;
          if (input.mergerRestriction === "lock") {
            await store.setThreadLock({ ...merger, lock: { source: "operator", lockedAt: Date.now() } });
          } else if (input.mergerRestriction === "archive") {
            await store.observeArchivedThreads([merger], Date.now());
          }
        }
        return snapshot;
      });
      const dependencies = new ThreadDependencyStore(db.raw);
      try {
        for (const thread of threads) {
          await store.setThreadPullRequests({ ...thread, prs: [pr], fetchedAt: 1, refreshKey: thread.threadId });
          if (locked.includes(thread)) await store.setThreadLock({
            ...thread, lock: { source: "operator", lockedAt: Date.now() },
          });
          service.setThreadPrAttachment(`${thread.backend}:${thread.threadId}`, {
            backend: thread.backend, primaryRepoKey: "github.com/fixture/shared-merge", prs: [pr],
          });
        }
        getCachedThreadSummary.mockImplementation(({ threadId }) => ({
          id: threadId, source: threads.find((thread) => thread.threadId === threadId)?.backend ?? "codex",
          title: "Fixture thread", titleSource: "explicit",
          gitOriginUrl: input.mergerRestriction === "secondary" && threadId === merger.threadId
            ? "https://github.com/fixture/different-primary.git" : "https://github.com/fixture/shared-merge.git",
          linkedDirectories: [],
        }));
        if (input.mergerRestriction === "capacity") {
          for (let index = 0; index < 32; index++) dependencies.register({
            ...merger, id: `occupied-${index}`, conditions: [{ ...merger, when: "marked_done", subject: `Prerequisite ${index}` }],
            mode: "all", onFailure: "notify", status: "waiting", evidence: [], createdAt: 1, updatedAt: 1,
          });
        }
        internal.rememberPrStatuses([pr], internal.nextPrObservationTimestamp(), "seed");
        const { writes } = await measureSqliteWrites(async () => {
          if (input.source === "poll") {
            internal.rememberPrStatuses([merged], internal.nextPrObservationTimestamp(), "background-poll");
          } else {
            wireAppServerOwnerServices();
            registerThreadPullRequestMergeIpcHandlers();
            await expect(handlers.get(THREAD_PULL_REQUEST_MERGE_CHANNEL)!({ sender: { id: 1 } }, {
              ...merger, url: pr.url, method: "squash",
            })).resolves.toEqual({ summary: "Squash-merged #41" });
            expect(transitions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
              prKey: key, changed: expect.objectContaining({ lifecycleState: { from: "open", to: "merged" } }),
            }));
            expect(publishLocalEvent).toHaveBeenCalledWith(expect.objectContaining({
              notification: { method: "pullRequest/status/updated", params: { prKey: key,
                pr: expect.objectContaining({ lifecycleState: "merged" }) } },
            }));
            expect(refresh).not.toHaveBeenCalled();
            // A provider read that started after the mutation can still see
            // old data. Neither the live registry nor its cache may reopen it.
            const late = internal.nextPrObservationTimestamp();
            expect(internal.rememberPrStatuses([pr], late, "thread-lookup:user").changed).toEqual([]);
            await internal.writePrStatusesToCache([pr], late);
            expect((await store.readPrStatusCache())[key]?.pr.lifecycleState).toBe("merged");
          }
          expect(election).toHaveBeenCalledTimes(1);
          await Promise.all(election.mock.results.map(({ value }) => value));
        });
        if (input.measureWrites) expectSqliteWriteBudget({
          scenario: "in-app-merge-build-election", writes,
          note: "One confirmed merge shared by two threads persists one PR status and registers and evaluates one merge-build watch. At twenty merges per day, about 0.74 MB/day.",
        });
        const watched = dependencies.active().filter((item) => item.automatic && item.conditions[0]?.prUrl === pr.url);
        // One automatic wake per PR. A direct merge from an unlocked thread
        // owns it even when a poll saw the merge first. Locked threads are ineligible.
        expect(watched.map((item) => item.threadId)).toEqual(winner ? [winner.threadId] : []);
        if (winner) expect(watched[0]?.evidence[0]?.reason).toBe(MERGE_BUILD_WAITING_REASON);
      } finally {
        await Promise.allSettled(election.mock.results.map(({ value }) => value));
        for (const thread of threads) service.setThreadPrAttachment(`${thread.backend}:${thread.threadId}`, undefined);
        internal.prStatusRegistry.delete(key);
        unsubscribe();
        election.mockRestore();
        read.mockRestore();
        command.mockRestore();
        gh.mockRestore();
        refresh.mockRestore();
        getCachedThreadSummary.mockReset();
        delete registry.resolveThreadWorkspaceCwd;
        overlayStoreFixture.stable = undefined;
        watchMergeBuilds.enabled = false;
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  }

  it("arms one automatic merge build watcher for a PR shared by two polling threads", async () => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "poll" });
  });

  it("publishes a PR card merge immediately and watches from the thread that merged it", async () => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "button", measureWrites: true });
  });

  it("skips a locked parent when the poll observes a shared PR merge before the child gets its merge response", async () => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "racing_poll", lockedPrefix: 1 });
  });

  it("passes over a locked merge-build candidate when the poll is the only merge observation", async () => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "poll", lockedPrefix: 1 });
  });

  it("passes over a preferred thread that locks during attachment verification", async () => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "button", mergerRestriction: "lock" });
  });

  it.each(["archive", "secondary", "capacity"] as const)("tries the next eligible thread when the preferred thread has restriction %s", async (mergerRestriction) => {
    await checkSharedPrMerge({ count: 2, mergerIndex: 1, source: "button", mergerRestriction });
  });

  it("elects one automatic merge build owner across shared attachments and merge observation orders", async () => {
    await fc.assert(fc.asyncProperty(fc.record({
      count: fc.integer({ min: 2, max: 6 }),
      mergerIndex: fc.integer({ min: 0, max: 5 }),
      source: fc.constantFrom("poll" as const, "button" as const, "racing_poll" as const),
      lockedPrefix: fc.integer({ min: 0, max: 6 }),
      mergerRestriction: fc.option(fc.constantFrom("lock" as const, "archive" as const, "secondary" as const, "capacity" as const), { nil: undefined }),
    }), checkSharedPrMerge), { numRuns: 5, examples: [
      [{ count: 6, mergerIndex: 5, source: "racing_poll", lockedPrefix: 6, mergerRestriction: undefined }],
      [{ count: 6, mergerIndex: 5, source: "button", lockedPrefix: 1, mergerRestriction: "secondary" }],
    ] });
  });

  it("collects secondary merge waits in linear work as attachments change", async () => {
    const { appServerService, service, restore } = await renamedRepositoryService();
    const thread = { backend: "codex" as const, threadId: "poll-secondary" };
    const key = "codex:poll-secondary";
    const prs = Array.from({ length: 32 }, (_, i) => githubPr({
      org: "fixture", repo: "secondary", number: i + 1, state: "pending", explicitlyAttached: true,
      url: `https://github.com/fixture/secondary/pull/${i + 1}`,
    }));
    let visits = 0;
    const poll = async (attached: PrSummary[], wanted: PrSummary[]) => {
      service.threadDependencyCoordinator = { active: () => wanted.map((pr) => ({
        ...thread, status: "waiting", evidence: [{
          condition: { ...thread, when: "merge_build", prUrl: pr.url }, state: "waiting", prUrl: pr.url,
        }],
      })) };
      service.setThreadPrAttachment(key, {
        backend: thread.backend, primaryRepoKey: "github.com/fixture/primary",
        prs: new Proxy(attached, {
          get(rows, prop, receiver) {
            if (typeof prop === "string" && /^\d+$/.test(prop)) visits++;
            return Reflect.get(rows, prop, receiver);
          },
        }),
      });
      visits = 0;
      const targets = await appServerService["collectPrPollTargetsWithWatches"]();
      const actual = targets.filter((target) => target.threadKeys.includes(key)).map((target) => target.pr.url);
      const wantedUrls = new Set(wanted.map((pr) => pr.url));
      const expected = attached.filter((pr) => pr.explicitlyAttached && wantedUrls.has(pr.url)).map((pr) => pr.url);
      expect(actual.sort()).toEqual(expected.sort());
      const owned = prs.filter((pr) => appServerService.isPullRequestLocallyMonitored(buildPullRequestStatusKey(pr)));
      expect(owned.map((pr) => pr.url).sort()).toEqual(expected);
      expect(visits).toBeLessThanOrEqual(3 * attached.length);
    };
    try {
      await poll(prs, prs);
      await poll(prs.slice(1), prs);
      await poll([{ ...prs[0]!, explicitlyAttached: undefined }], prs);
      await poll(prs, [prs[0]!, prs[0]!]);
      await poll(prs, []);
    } finally {
      service.setThreadPrAttachment(key, undefined);
      restore();
    }
  });

  async function checkMergeBuildWatch(input: {
    explicit?: boolean;
    workspace: "missing" | "moved";
    conclusion: "success" | "failure";
    otherPrFirst: boolean;
    restoreWait: boolean;
  }) {
    const appState = await import("../state/app-state");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { MERGE_BUILD_WAITING_REASON } = await import("../app-server/thread-dependency-merge-builds");
    await withRenamedRepositoryStore("automatic-merge-build-watch-", async ({ store, db }) => {
      const { appServerService, service, submitTurnIfIdle, restore } = await renamedRepositoryService();
      const internal = service as unknown as {
        getThreadDependencyCoordinator: () => import("../app-server/thread-dependency-coordinator").ThreadDependencyCoordinator;
        prStatusRegistryLoaded: boolean;
        prStatusRegistry: Map<string, { pr: PrSummary; fetchedAt: number }>;
      };
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const thread = { backend: "codex" as const, threadId: "automatic-merge-build" };
      const merged = githubPr({ org: "fixture", repo: "project", number: 41, state: "passing", lifecycleState: "merged",
        explicitlyAttached: true, headSha: "a".repeat(40), url: "https://github.com/fixture/project/pull/41" });
      const other = githubPr({ org: "fixture", repo: "other", number: 41, state: "pending",
        url: "https://github.com/fixture/other/pull/41" });
      const key = buildPullRequestStatusKey(merged);
      const previous = { loaded: internal.prStatusRegistryLoaded, entry: internal.prStatusRegistry.get(key) };
      const now = Date.now();
      const condition = { ...thread, when: "merge_build" as const, prUrl: merged.url };
      const dependencies = new ThreadDependencyStore(db.raw);
      const latest = () => dependencies.list(thread.backend, thread.threadId)[0];
      const open = { ...merged, lifecycleState: "open" as const };
      try {
        const prs = input.otherPrFirst ? [other, open] : [open, other];
        await store.setThreadPullRequests({ ...thread, prs, fetchedAt: now - 60_000, refreshKey: thread.threadId });
        internal.prStatusRegistryLoaded = true;
        internal.prStatusRegistry.set(key, { pr: merged, fetchedAt: now });
        const summary: AppServerThreadSummary = { id: thread.threadId, source: thread.backend,
          title: "Fixture thread", titleSource: "explicit", gitOriginUrl: "https://github.com/fixture/project.git", linkedDirectories: [] };
        const coordinator = internal.getThreadDependencyCoordinator();
        if (input.explicit) {
          getCachedThreadSummary.mockReturnValue({ ...summary, gitOriginUrl: "https://github.com/fixture/other.git" });
          internal.prStatusRegistry.set(key, { pr: open, fetchedAt: now });
          const create = (prUrl: string) => appServerService.manageThreadDependencies({
            ...thread, action: "create", conditions: [{ ...condition, prUrl }], deliver: "agent",
            continuation: "Report the secondary build result.", coalesceWindowMs: 0,
          });
          expect(await coordinator.armMergeBuild(thread, open)).toBe("ineligible");
          // Navigation still has the primary PR from before the explicit attach.
          service.setThreadPrAttachment(`codex:${thread.threadId}`, {
            backend: thread.backend, primaryRepoKey: "github.com/fixture/other", prs: [other],
          });
          await create(merged.url);
          expect(latest()?.evidence[0]).toMatchObject({ prUrl: merged.url, reason: "Waiting for PR merge" });
          expect(await appServerService["collectPrPollTargetsWithWatches"]()).toContainEqual(expect.objectContaining({ prKey: key }));
          await expect(create("https://github.com/fixture/missing/pull/42")).rejects.toThrow(/attach_thread_pull_request/);
          expect(dependencies.list(thread.backend, thread.threadId)).toHaveLength(1);
          internal.prStatusRegistry.set(key, { pr: merged, fetchedAt: now });
          await coordinator.handlePrEvent(merged.url);
          expect(appServerService.isPullRequestLocallyMonitored(key)).toBe(true);
          expect(appServerService["primaryPrThreadsByKey"].has(key)).toBe(false);
        } else if (input.restoreWait) {
          dependencies.register({
            ...thread, id: "stuck-merge-build", conditions: [condition], mode: "all", onFailure: "notify",
            deliver: "agent", wakeOn: "failure", automatic: true, status: "waiting",
            evidence: [{ condition, state: "waiting", reason: "Waiting for a primary-workspace PR", observedAt: now }],
            createdAt: now, updatedAt: now,
          });
        } else {
          getCachedThreadSummary.mockReturnValue(summary);
          service.setThreadPrAttachment(`codex:${thread.threadId}`, {
            backend: thread.backend, primaryRepoKey: "github.com/fixture/project", prs,
          });
          expect(appServerService.isPullRequestLocallyMonitored(key)).toBe(true);
          expect(await coordinator.armMergeBuild(thread, merged)).toBe("armed");
        }
        if (input.workspace === "missing") {
          getCachedThreadSummary.mockReturnValue(undefined);
          await store.addLinkedDirectory({ ...thread, directory: {
            id: "/fixture/project-worktree", kind: "worktree", label: "Project",
            path: "/fixture/project", worktreePath: "/fixture/project-worktree",
          } });
        } else {
          getCachedThreadSummary.mockReturnValue({ ...summary, gitOriginUrl: "https://github.com/fixture/other.git" });
        }
        await coordinator.reconcile();
        expect(latest()).toMatchObject({ status: "waiting", evidence: [{ reason: MERGE_BUILD_WAITING_REASON, prUrl: merged.url }] });
        expect(coordinator.mergeBuildUrls()).toEqual([merged.url]);
        expect(coordinator.mergeBuildPullRequest(merged.url)).toMatchObject({ url: merged.url, lifecycleState: "merged" });

        const failed = input.conclusion === "failure";
        const observation = {
          status: "completed" as const, conclusion: input.conclusion, mergeCommitSha: "b".repeat(40),
          mergedAt: now - 120_000, checkedAt: now,
          checks: { total: 1, passed: failed ? 0 : 1, failed: failed ? 1 : 0, cancelled: 0, running: 0, queued: 0, skipped: 0 },
        };
        if (input.explicit) {
          const terminal = vi.spyOn(appServerService["getPrStatusWatchCoordinator"](), "resolveTerminalDetails")
            .mockResolvedValue({
              outcome: "merged", prKey: key, prUrl: merged.url, prNumber: merged.number,
              baseBranch: "main", mergeMethod: "squash", mergeCommitSha: observation.mergeCommitSha,
              mergedAt: new Date(observation.mergedAt).toISOString(),
            });
          const github = vi.spyOn(appServerService["getForgeCiClient"](), "requestGithub")
            .mockImplementation(async (_, { path }) => path.includes("check-runs")
              ? { check_runs: [{ id: 1, name: "main", status: "completed", conclusion: "success" }] }
              : { statuses: [] });
          try {
            const build = await appServerService["readDependencyMergeBuild"](merged.url);
            expect(terminal).toHaveBeenCalledWith(expect.objectContaining({ url: merged.url }));
            expect(github.mock.calls.map(([, { path }]) => path)).toEqual([
              `repos/fixture/project/commits/${observation.mergeCommitSha}/check-runs?filter=latest&per_page=100&page=1`,
              `repos/fixture/project/commits/${observation.mergeCommitSha}/status?per_page=100`,
            ]);
            expect(build).toMatchObject({ mergeCommitSha: observation.mergeCommitSha, conclusion: "success" });
            await coordinator.handleMergeBuildObservation(merged.url, build);
          } finally {
            terminal.mockRestore();
            github.mockRestore();
          }
        } else {
          await coordinator.handleMergeBuildObservation(merged.url, observation);
        }
        await coordinator.handleMergeBuildObservation(merged.url, observation);
        expect(latest()).toMatchObject({ status: "delivered", outcome: input.conclusion });
        expect(coordinator.mergeBuildUrls()).toEqual([]);
        expect(submitTurnIfIdle).toHaveBeenCalledTimes(failed || input.explicit ? 1 : 0);
        if (input.explicit) expect(appServerService.isPullRequestLocallyMonitored(key)).toBe(false);
      } finally {
        service.setThreadPrAttachment(`codex:${thread.threadId}`, undefined);
        getCachedThreadSummary.mockReset();
        internal.prStatusRegistryLoaded = previous.loaded;
        if (previous.entry) internal.prStatusRegistry.set(key, previous.entry);
        else internal.prStatusRegistry.delete(key);
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  }

  it("wakes once for an explicit secondary merge build despite a same-number primary PR", async () => {
    await checkMergeBuildWatch({ explicit: true, workspace: "moved", conclusion: "success", otherPrFirst: true, restoreWait: false });
  });

  it("clears a stranded automatic merge build watch when its merge build passed", async () => {
    await checkMergeBuildWatch({ workspace: "missing", conclusion: "success", otherPrFirst: false, restoreWait: true });
  });

  it.each((["missing", "moved"] as const).flatMap(workspace => (["success", "failure"] as const).flatMap(conclusion =>
    [false, true].flatMap(otherPrFirst => [false, true].map(restoreWait => ({ workspace, conclusion, otherPrFirst, restoreWait }))))))(
    "settles a $conclusion build for the named PR ($workspace checkout, other PR first=$otherPrFirst, restored=$restoreWait)",
    checkMergeBuildWatch,
  );

  it("validates the Git default branch before arming or recovering an unverified automatic merge build watch", async () => {
    const appState = await import("../state/app-state");
    const { runGitCommand } = await import("../app-server/git-executable");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { resolveGitHubRepoForDirectory: readOrigin, clearGitHubRemoteCache } =
      await vi.importActual<typeof import("../pr-status/git-remote")>("../pr-status/git-remote");
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-merge-build-attachment-oracle-"));
    const restoreGit = isolateProcessGitEnvironment(root);
    onTestFinished(async () => {
      clearGitHubRemoteCache();
      restoreGit();
      await rm(root, { recursive: true, force: true });
    });
    await withRenamedRepositoryStore("merge-build-attachment-oracle-", async ({ store, db }) => {
      const { appServerService, service, restore } = await renamedRepositoryService();
      const internal = service as unknown as {
        getThreadDependencyCoordinator: () => import("../app-server/thread-dependency-coordinator").ThreadDependencyCoordinator;
      };
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const origin = "https://github.com/fixture/merge-build-validation.git";
      const dependencies = new ThreadDependencyStore(db.raw);
      const coordinator = internal.getThreadDependencyCoordinator();
      resolveGitHubRepoForDirectory.mockImplementation((cwd, options) => readOrigin(cwd!, options));
      try {
        for (const [index, headBranch] of ["main", "topic"].entries()) {
          const cwd = path.join(root, headBranch);
          await mkdir(cwd);
          await runGitCommand(cwd, ["init", "-b", "main"]);
          await runGitCommand(cwd, ["remote", "add", "origin", origin]);
          await runGitCommand(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
          const { stdout } = await runGitCommand(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
          const belongsToCheckout = stdout.trim() !== `refs/remotes/origin/${headBranch}`;
          const thread = { backend: "codex" as const, threadId: `merge-build-attachment-${headBranch}` };
          const pr = githubPr({ org: "fixture", repo: "merge-build-validation", number: index + 1,
            state: "passing", lifecycleState: "merged", headRefName: headBranch, linkedDirectoryPaths: [cwd],
            url: `https://github.com/fixture/merge-build-validation/pull/${index + 1}` });
          const now = Date.now();
          getCachedThreadSummary.mockReturnValue({ id: thread.threadId, source: thread.backend,
            title: "Fixture thread", titleSource: "explicit", gitOriginUrl: origin,
            linkedDirectories: [{ id: cwd, kind: "local", label: headBranch, path: cwd }] });
          await store.setThreadPullRequests({ ...thread, prs: [pr], fetchedAt: now, refreshKey: thread.threadId });
          service.setThreadPrAttachment(`codex:${thread.threadId}`, {
            backend: thread.backend, primaryRepoKey: "github.com/fixture/merge-build-validation", prs: [pr],
          });
          try {
            // Inventory marks both PRs as candidates. Only Git can validate ownership.
            expect(appServerService.isPullRequestLocallyMonitored(buildPullRequestStatusKey(pr))).toBe(true);
            expect(await coordinator.armMergeBuild(thread, pr)).toBe(belongsToCheckout ? "armed" : "ineligible");
            if (!belongsToCheckout) {
              expect(dependencies.list(thread.backend, thread.threadId)).toEqual([]);
              // A secondary attachment arrives after inventory. Refreshing it must not
              // restore the stored default-branch discovery rejected by the Git oracle.
              const secondary = githubPr({ org: "fixture", repo: "secondary", number: 9, explicitlyAttached: true,
                state: "pending", url: "https://github.com/fixture/secondary/pull/9" });
              await store.setThreadPullRequests({ ...thread, prs: [pr, secondary], fetchedAt: now, refreshKey: "secondary" });
              service.setThreadPrAttachment(`codex:${thread.threadId}`, {
                backend: thread.backend, primaryRepoKey: "github.com/fixture/merge-build-validation", prs: [],
              });
              const snapshot = await appServerService["readDependencyThread"]({
                ...thread, when: "merge_build", prUrl: secondary.url,
              }, "explicit");
              expect(snapshot.prs.map((entry) => entry.pr.url)).toEqual([secondary.url]);
              expect(appServerService.isPullRequestLocallyMonitored(buildPullRequestStatusKey(pr))).toBe(false);
              dependencies.register({ ...thread, id: "legacy-watch", conditions: [{ ...thread, when: "merge_build", prUrl: pr.url }],
                mode: "all", onFailure: "notify", deliver: "agent", wakeOn: "failure", automatic: true,
                status: "waiting", evidence: [], createdAt: now, updatedAt: now });
              await coordinator.reconcile();
            }
            expect(coordinator.mergeBuildUrls().includes(pr.url)).toBe(belongsToCheckout);
          } finally {
            service.setThreadPrAttachment(`codex:${thread.threadId}`, undefined);
          }
        }
      } finally {
        getCachedThreadSummary.mockReset();
        resolveGitHubRepoForDirectory.mockReset();
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it("saves a new dependency's PR URL under the repository's current name", async () => {
    const appState = await import("../state/app-state");
    const { buildThreadIdentityKey } = await import("@pwragent/shared/contracts/navigation");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    await withRenamedRepositoryStore("renamed-repo-dependency-create-", async ({ store, db }) => {
      const { appServerService, service, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const openPr = githubPr({
        number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending",
        url: RENAMED_PR_URL, linkedDirectoryPaths: ["/repo/PwrAgent"],
      });
      try {
        await store.setThreadPullRequests({
          backend: "codex", threadId: "prerequisite", prs: [openPr], fetchedAt: Date.now(), refreshKey: "prerequisite",
        });
        service.setThreadPrAttachment(buildThreadIdentityKey("codex", "prerequisite"), {
          backend: "codex", primaryRepoKey: "github.com/pwrdrvr/pwragent", prs: [openPr],
          workspace: { gitOriginUrl: "https://github.com/pwrdrvr/PwrAgent.git", linkedDirectories: [] },
        });
        fetchPullRequestByUrl.mockImplementation(async ({ url }) => url === PRE_RENAME_PR_URL ? openPr : undefined);

        await appServerService.manageThreadDependencies({
          action: "create", backend: "codex", threadId: "consumer",
          conditions: [{ backend: "codex", threadId: "prerequisite", when: "ci_passed", prUrl: PRE_RENAME_PR_URL }],
          continuation: "Deploy the release.",
        });

        expect(fetchPullRequestByUrl).toHaveBeenCalledTimes(1);
        const [dependency] = new ThreadDependencyStore(db.raw).list("codex", "consumer");
        expect(dependency?.conditions).toEqual([expect.objectContaining({ prUrl: RENAMED_PR_URL })]);
        expect(dependency?.evidence[0]).toMatchObject({ prUrl: RENAMED_PR_URL });
        expect(dependency?.evidence[0]?.reason).not.toBe("Waiting for a primary-workspace PR");
      } finally {
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it("lists the merge holds main enforces for a PR, including another thread's", async () => {
    // Oracle: a merge card's list answers exactly what assertMergeNotHeld
    // would refuse the merge for, so a hold on any thread with the PR
    // attached shows on the card instead of failing the click.
    const appState = await import("../state/app-state");
    const { ThreadDependencyStore } = await import("../state/thread-dependency-store");
    const { blockingMergeDependencies } = await import("../app-server/thread-dependency-merge-hold");
    await withRenamedRepositoryStore("merge-card-shared-pr-hold-", async ({ store, db }) => {
      const { appServerService, restore } = await renamedRepositoryService();
      const stateDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
      const mode = vi.spyOn(appState, "getAppStateMode").mockReturnValue("active-profile");
      const pr = githubPr({ number: 3179, org: "pwrdrvr", repo: "PwrAgent", state: "pending", url: RENAMED_PR_URL });
      try {
        await store.setThreadPullRequests({
          backend: "codex", threadId: "holder", prs: [pr], fetchedAt: Date.now(), refreshKey: "holder",
        });
        const dependencies = new ThreadDependencyStore(db.raw);
        dependencies.register({
          id: "hold-17", backend: "codex", threadId: "holder", holdMerge: true,
          conditions: [{ backend: "codex", threadId: "", when: "marked_done", subject: "Validation" }],
          mode: "all", onFailure: "notify", deliver: "operator",
          status: "waiting", evidence: [], createdAt: Date.now(), updatedAt: Date.now(),
        });

        const response = await appServerService.manageThreadDependencies({
          action: "list", backend: "codex", threadId: "merger", pullRequest: RENAMED_PR_URL,
        });

        expect(response.dependencies).toEqual([]);
        expect(response.mergeHolds?.map((item) => item.id)).toEqual(["hold-17"]);
        const enforced = blockingMergeDependencies(dependencies.active(), {
          backend: "codex", threadId: "merger", pullRequest: RENAMED_PR_URL,
        }, (thread) => store.readThreadPullRequestUrls(thread as { backend: "codex"; threadId: string }));
        expect(response.mergeHolds).toEqual(enforced);
        // A card that names the PR by number, as gh accepts it, sees the
        // same hold once the merging thread has the PR attached.
        await store.setThreadPullRequests({
          backend: "codex", threadId: "merger", prs: [pr], fetchedAt: Date.now(), refreshKey: "merger",
        });
        expect((await appServerService.manageThreadDependencies({
          action: "list", backend: "codex", threadId: "merger", pullRequest: "3179",
        })).mergeHolds?.map((item) => item.id)).toEqual(["hold-17"]);
        // A plain list asks no merge question.
        expect((await appServerService.manageThreadDependencies({
          action: "list", backend: "codex", threadId: "merger",
        })).mergeHolds).toBeUndefined();
        await expect(appServerService.manageThreadDependencies({
          action: "cancel", backend: "codex", threadId: "merger", dependencyId: "x", pullRequest: RENAMED_PR_URL,
        })).rejects.toThrow("only list takes it");
      } finally {
        stateDb.mockRestore();
        mode.mockRestore();
        restore();
      }
    });
  });

  it("does not publish PR update events when retained PR status is unchanged", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "codex/fix-reel-upload-button-swift",
      directoryPaths: ["/repo"],
    });
    const unchangedPr = githubPr({
      number: 255,
      org: "ExampleOrg",
      repo: "ExampleApp",
      title: "[codex] Fix upload button after reel switching",
      state: "passing",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
    });
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [unchangedPr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    detectPullRequestsForThread.mockResolvedValueOnce([]);
    fetchPullRequestByUrl.mockResolvedValueOnce(unchangedPr);

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);

    await vi.waitFor(() => {
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo",
          url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
        }),
      );
    });
    expect(writePrStatusCacheEntries).toHaveBeenCalledWith([
      {
        provider: "github.com",
        prKey: "github.com/exampleorg/exampleapp#255",
        fetchedAt: expect.any(Number),
        pr: unchangedPr,
      },
    ]);
    expect(publishLocalEvent).not.toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "pullRequest/status/updated",
        params: {
          prKey: "github.com/exampleorg/exampleapp#255",
          pr: unchangedPr,
        },
      },
    });
    expect(publishLocalEvent).not.toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "thread/pullRequests/updated",
        params: {
          threadId: "thread-1",
          prs: [unchangedPr],
        },
      },
    });
  });

  it("short-circuits PR refresh when all cached PRs are terminal for the same lookup", async () => {
    const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex",
      threadId: "thread-1",
      branch: "fix/done",
      directoryPaths: ["/repo"],
    } satisfies RefreshThreadPullRequestsRequest;
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "fix/done",
      directoryPaths: ["/repo"],
    });
    const terminalPrs: PrSummary[] = [
      githubPr({
        number: 433,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "merged",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/433",
      }),
      githubPr({
        number: 430,
        org: "pwrdrvr",
        repo: "PwrAgent",
        state: "closed",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/430",
      }),
    ];
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: terminalPrs,
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
      {},
      request,
    );

    expect(detectPullRequestsForThread).not.toHaveBeenCalled();
    expect(setThreadPullRequests).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "codex",
      threadId: "thread-1",
      provider: "github.com",
      ghAvailable: true,
      prs: terminalPrs,
      shortCircuited: true,
    });
  });

  it("rate-limits user-triggered terminal PR lookups to once per minute", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
      const request = {
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "fix/done",
        directoryPaths: ["/repo"],
      } satisfies RefreshThreadPullRequestsRequest;
      const requestKey = buildThreadPrRequestKey({
        backend: "codex",
        threadId: "thread-1",
        branch: "fix/done",
        directoryPaths: ["/repo"],
      });
      const terminalPrs: PrSummary[] = [
        githubPr({
          number: 433,
          org: "pwrdrvr",
          repo: "PwrAgent",
          state: "merged",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/433",
        }),
      ];

      getThreadOverlayState.mockResolvedValue({
        backend: "codex",
        threadId: "thread-1",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: terminalPrs,
        prsFetchedAt: 1_000_000 - 120_000,
        prsRefreshKey: requestKey,
      });
      detectPullRequestsForThread.mockResolvedValue(terminalPrs);

      registerAppServerIpcHandlers();

      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);
      });

      vi.setSystemTime(1_000_000 + 30_000);
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await Promise.resolve();
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_000_000 + 60_000);
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the shorter user cooldown for non-terminal PR lookups", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL } = await import("../../shared/ipc");
      const request = {
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
        branch: "fix/open",
        directoryPaths: ["/repo"],
        includeStatusFreshness: true,
      } satisfies RefreshThreadPullRequestsRequest;
      const requestKey = buildThreadPrRequestKey({
        backend: "codex",
        threadId: "thread-1",
        branch: "fix/open",
        directoryPaths: ["/repo"],
      });
      const pendingPrs: PrSummary[] = [
        githubPr({
          number: 434,
          org: "pwrdrvr",
          repo: "PwrAgent",
          state: "pending",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/434",
        }),
      ];

      getThreadOverlayState.mockResolvedValue({
        backend: "codex",
        threadId: "thread-1",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: pendingPrs,
        prsFetchedAt: 2_000_000 - 120_000,
        prsRefreshKey: requestKey,
      });
      detectPullRequestsForThread.mockResolvedValue(pendingPrs);

      registerAppServerIpcHandlers();

      const firstResponse = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
        {},
        request,
      );
      expect(firstResponse).toMatchObject({
        backend: "codex",
        threadId: "thread-1",
        refreshStarted: true,
        lastStatusCheckAt: 2_000_000 - 120_000,
        lastStatusCheckAgeMs: 120_000,
      });
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => {
        expect(mockAppServerLog.debug).toHaveBeenCalledWith(
          "threadPullRequestsRefresh:background-complete",
          expect.objectContaining({
            fetchedPrIds: ["github.com/pwrdrvr/pwragent#434"],
            threadId: "thread-1",
            trigger: "user",
          }),
        );
      });
      mockAppServerLog.debug.mockClear();

      vi.setSystemTime(2_000_000 + 9_000);
      const cooldownResponse = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.(
        {},
        request,
      );
      expect(cooldownResponse).toMatchObject({
        backend: "codex",
        threadId: "thread-1",
        refreshStarted: false,
        lastStatusCheckAt: 2_000_000,
        lastStatusCheckAgeMs: 9_000,
      });
      await Promise.resolve();
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);
      expect(mockAppServerLog.debug).toHaveBeenCalledWith(
        "threadPullRequestsRefresh:skipped",
        expect.objectContaining({
          minIntervalMs: 10_000,
          nextAllowedInMs: 1_000,
          previousPrIds: ["github.com/pwrdrvr/pwragent#434"],
          reason: "cooldown",
          threadId: "thread-1",
          trigger: "user",
        }),
      );

      vi.setSystemTime(2_000_000 + 10_000);
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the renderer's 60s selected-thread tick through despite timer jitter", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000_000);
      const { NAVIGATION_REFRESH_THREAD_PRS_CHANNEL, APP_SERVER_GET_PR_ACTIVITY_CHANNEL } = await import("../../shared/ipc");
      const request = {
        backend: "codex",
        threadId: "thread-1",
        trigger: "scheduled",
        includeStatusFreshness: true,
        branch: "fix/open",
        directoryPaths: ["/repo"],
      } satisfies RefreshThreadPullRequestsRequest;
      const requestKey = buildThreadPrRequestKey({
        backend: "codex",
        threadId: "thread-1",
        branch: "fix/open",
        directoryPaths: ["/repo"],
      });
      const prs: PrSummary[] = [
        githubPr({
          number: 434,
          org: "pwrdrvr",
          repo: "PwrAgent",
          state: "passing",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/434",
        }),
      ];
      getThreadOverlayState.mockResolvedValue({
        backend: "codex",
        threadId: "thread-1",
        executionMode: "default",
        extraLinkedDirectories: [],
        prs,
        prsFetchedAt: 2_000_000 - 120_000,
        prsRefreshKey: requestKey,
      });
      detectPullRequestsForThread.mockResolvedValue(prs);
      registerAppServerIpcHandlers();

      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      // Scheduled lookups intentionally do not emit the user-only debug log.
      // Wait for the completed check observation before advancing the clock.
      await vi.waitFor(async () => {
        const activity = await handlers.get(APP_SERVER_GET_PR_ACTIVITY_CHANNEL)?.({}) as PrActivitySnapshot;
        expect(activity.events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            category: "check",
            source: "thread lookup (scheduled)",
            threadKeys: ["codex:thread-1"],
          }),
        ]));
        // A result can be recorded before the in-flight lookup is released.
        // At this same clock time, false proves the request reached cooldown
        // rather than coalescing with the still-pending first lookup.
        expect(await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request))
          .toMatchObject({ refreshStarted: false });
      });
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);

      // Well inside the 60s cooldown: still a flood, still refused.
      vi.setSystemTime(2_000_000 + 54_000);
      const cooldownResponse = await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      expect(cooldownResponse).toMatchObject({ refreshStarted: false });
      await Promise.resolve();
      expect(detectPullRequestsForThread).toHaveBeenCalledTimes(1);
      // The refusal is a dedupe, not activity worth a row.
      const activity = await handlers.get(APP_SERVER_GET_PR_ACTIVITY_CHANNEL)?.({}) as PrActivitySnapshot;
      expect(activity.events.some((event) => event.message.startsWith("Check postponed"))).toBe(false);

      // The next tick landing a few seconds short of 60s is the same tick.
      vi.setSystemTime(2_000_000 + 56_000);
      await handlers.get(NAVIGATION_REFRESH_THREAD_PRS_CHANNEL)?.({}, request);
      await vi.waitFor(() => {
        expect(detectPullRequestsForThread).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves unchanged snapshots when directory statuses are unchanged", async () => {

    reconcileNavigationSnapshot
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 1234,
        unchanged: false,
        threads: [
          {
            id: "thread-1",
            title: "Thread one",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            updatedAt: 2000,
          },
        ],
        inboxThreadKeys: ["codex:thread-1"],
        directories: [
          {
            key: "directory:/repo/app",
            kind: "directory" as const,
            label: "app",
            path: "/repo/app",
            threadKeys: ["codex:thread-1"],
            needsAttentionCount: 1,
            latestUpdatedAt: 2000,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 5678,
        unchanged: true,
        threads: [
          {
            id: "thread-1",
            title: "Thread one",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            updatedAt: 2000,
          },
        ],
        inboxThreadKeys: ["codex:thread-1"],
        directories: [
          {
            key: "directory:/repo/app",
            kind: "directory" as const,
            label: "app",
            path: "/repo/app",
            threadKeys: ["codex:thread-1"],
            needsAttentionCount: 1,
            latestUpdatedAt: 2000,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 9012,
        unchanged: true,
        threads: [
          {
            id: "thread-1",
            title: "Thread one",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            updatedAt: 2000,
          },
        ],
        inboxThreadKeys: ["codex:thread-1"],
        directories: [
          {
            key: "directory:/repo/app",
            kind: "directory" as const,
            label: "app",
            path: "/repo/app",
            threadKeys: ["codex:thread-1"],
            needsAttentionCount: 1,
            latestUpdatedAt: 2000,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      });

    registerAppServerIpcHandlers();

    await readLegacyOwnerMaterialization({}, {});
    await vi.waitFor(() => {
      expect(publishLocalEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          notification: expect.objectContaining({
            method: "navigation/directoryGitStatus/updated",
          }),
        }),
      );
    });
    await readLegacyOwnerMaterialization({}, {});
    const response = await readLegacyOwnerMaterialization?.({}, {});

    expect(readDirectoryStatuses).not.toHaveBeenCalled();
    expect(response).toEqual({
      backend: "all",
      fetchedAt: 9012,
      unchanged: true,
      threads: [
        expect.objectContaining({ source: "codex", id: "thread-1" }),
      ],
      inboxThreadKeys: ["codex:thread-1"],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory",
          label: "app",
          path: "/repo/app",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 1,
          latestUpdatedAt: 2000,
          gitStatus: directoryGitStatus,
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
  });

  it("marks snapshots changed when canonical PR statuses update thread PRs", async () => {
    const stalePr = githubPr({
      number: 727,
      org: "OpenAI",
      repo: "codex",
      state: "pending",
      url: "https://github.com/OpenAI/codex/pull/727",
    });
    const cachedPr = githubPr({
      number: stalePr.number,
      org: stalePr.org,
      repo: stalePr.repo,
      state: "passing",
      url: stalePr.url,
    });
    readPrStatusCache.mockResolvedValueOnce({
      "github.com/openai/codex#727": {
        provider: "github.com",
        prKey: "github.com/openai/codex#727",
        fetchedAt: Date.now(),
        pr: cachedPr,
      },
    });
    reconcileNavigationSnapshot
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 1234,
        unchanged: false,
        threads: [
          {
            id: "thread-1",
            title: "Thread one",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            updatedAt: 2000,
            prs: [stalePr],
          },
        ],
        inboxThreadKeys: ["codex:thread-1"],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 5678,
        unchanged: true,
        threads: [
          {
            id: "thread-1",
            title: "Thread one",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            updatedAt: 2000,
            prs: [stalePr],
          },
        ],
        inboxThreadKeys: ["codex:thread-1"],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      });

    registerAppServerIpcHandlers();

    await readLegacyOwnerMaterialization({}, {});
    const response = await readLegacyOwnerMaterialization?.({}, {});

    expect(response).toMatchObject({
      unchanged: false,
      threads: [
        {
          id: "thread-1",
          prs: [cachedPr],
        },
      ],
    });
  });

  it("marks snapshots changed when hydrated launchpad environment options change", async () => {

    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-nav-env-"));
    const environmentsDir = path.join(root, ".codex", "environments");
    await mkdir(environmentsDir, { recursive: true });
    await writeFile(
      path.join(environmentsDir, "environment.toml"),
      'name = "Existing environment"\n',
      "utf8",
    );

    const launchpad = {
      directoryKey: "directory:/repo/app",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: root,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      workMode: "local" as const,
      createdAt: 1000,
      updatedAt: 1000,
    };

    reconcileNavigationSnapshot
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 1234,
        unchanged: false,
        threads: [],
        inboxThreadKeys: [],
        directories: [
          {
            key: "directory:/repo/app",
            kind: "directory" as const,
            label: "app",
            path: "/repo/app",
            threadKeys: [],
            needsAttentionCount: 0,
            latestUpdatedAt: 2000,
            launchpad,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      } as unknown as Awaited<ReturnType<typeof reconcileNavigationSnapshot>>)
      .mockResolvedValueOnce({
        backend: "all",
        fetchedAt: 5678,
        unchanged: true,
        threads: [],
        inboxThreadKeys: [],
        directories: [
          {
            key: "directory:/repo/app",
            kind: "directory" as const,
            label: "app",
            path: "/repo/app",
            threadKeys: [],
            needsAttentionCount: 0,
            latestUpdatedAt: 2000,
            launchpad,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      } as unknown as Awaited<ReturnType<typeof reconcileNavigationSnapshot>>);

    try {
      registerAppServerIpcHandlers();

      await readLegacyOwnerMaterialization({}, {});
      await writeFile(
        path.join(environmentsDir, "new-environment.toml"),
        'name = "New environment"\n',
        "utf8",
      );
      const response = await readLegacyOwnerMaterialization?.({}, {});

      expect(response).toMatchObject({
        unchanged: false,
        directories: [
          {
            launchpad: {
              codexEnvironmentOptions: [
                { id: "environment" },
                { id: "new-environment" },
              ],
            },
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses cached directory git status without refreshing unchanged directories", async () => {

    readDirectoryGitStatusCache.mockResolvedValueOnce({
      "directory:/repo/app": {
        directoryKey: "directory:/repo/app",
        directoryPath: "/repo/app",
        directoryUpdatedAt: 2000,
        fetchedAt: Date.now(),
        gitStatus: directoryGitStatus,
      },
    });

    registerAppServerIpcHandlers();

    const response = await readLegacyOwnerMaterialization?.({}, {});

    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();
    expect(response).toEqual(
      expect.objectContaining({
        directories: [
          expect.objectContaining({
            key: "directory:/repo/app",
            gitStatus: directoryGitStatus,
          }),
        ],
      }),
    );
  });

  it("refreshes stale cached directory git status in the background", async () => {

    readDirectoryGitStatusCache.mockResolvedValueOnce({
      "directory:/repo/app": {
        directoryKey: "directory:/repo/app",
        directoryPath: "/repo/app",
        directoryUpdatedAt: 2000,
        fetchedAt: Date.now() - 60 * 60 * 1000,
        gitStatus: directoryGitStatus,
      },
    });

    registerAppServerIpcHandlers();

    await refreshOwnerMetadata();

    await vi.waitFor(() => {
      expect(readDirectoryStatusEntries).toHaveBeenCalled();
    });
    expect(readDirectoryStatusEntries.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ key: "directory:/repo/app" }),
    ]);
  });

  it("refreshes exact directory git status without warming the legacy snapshot", async () => {
    const {
      NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
    } = await import("../../shared/ipc");

    readDirectoryGitStatusCache.mockResolvedValueOnce({
      "directory:/repo/app": {
        directoryKey: "directory:/repo/app",
        directoryPath: "/repo/app",
        directoryUpdatedAt: 2000,
        // Fresh for the 5-minute automatic-refresh window, but older than
        // the short force-coalesce window so the explicit refresh below
        // still overrides freshness and schedules a probe.
        fetchedAt: Date.now() - 10_000,
        gitStatus: directoryGitStatus,
      },
    });

    registerAppServerIpcHandlers();

    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();

    await expect(
      handlers.get(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL)?.(
        {},
        {
          directoryKeys: ["directory:/repo/app"],
        },
      ),
    ).resolves.toEqual({ scheduledCount: 1 });

    await vi.waitFor(() => {
      expect(readDirectoryStatusEntries).toHaveBeenCalled();
    });
    expect(invalidateDirectoryStatus).not.toHaveBeenCalled();
    expect(readDirectoryStatusEntries).toHaveBeenCalledWith(
      expect.any(Array), { userAction: true, caller: "directory-status-ipc" },
    );
    expect(readDirectoryStatusEntries.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ key: "directory:/repo/app" }),
    ]);
  });

  it.each(["checking", "degraded"])(
    "refreshes a registered threadless directory while provider discovery is %s",
    async (state) => {
      const { NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL } = await import("../../shared/ipc");
      registerAppServerIpcHandlers();
      getStartupProviderRefreshStatus.mockReturnValueOnce({ state, failedProviders: state === "degraded" ? 1 : 0 });
      readNavigationQueryIndex.mockReturnValueOnce({
        threads: [],
        directories: [{ key: "directory:/repo/new", kind: "directory", label: "new", path: "/repo/new",
          threadKeys: [], needsAttentionCount: 0 }],
      });

      await expect(handlers.get(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL)!({}, {
        directoryKeys: ["directory:/repo/new", "directory:/missing"], force: true,
      })).resolves.toEqual({ scheduledCount: 1 });

      await vi.waitFor(() => expect(readDirectoryStatusEntries).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ key: "directory:/repo/new", path: "/repo/new" }),
      ], { userAction: true, caller: "directory-status-ipc" }));
      expect(listThreads).not.toHaveBeenCalledWith(expect.objectContaining({ forceRefresh: true }));
    },
  );

  it.each(["checking", "degraded"])("does not invent a path for a missing directory while discovery is %s", async (state) => {
    const { NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state });
    await expect(handlers.get(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL)!({}, {
      directoryKeys: ["directory:/missing"], force: true,
    })).resolves.toEqual({ scheduledCount: 0 });
    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();
  });

  it("does not probe removed directories and bounds explicit directory refresh admission", async () => {
    const { NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const refresh = handlers.get(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL)!;
    await expect(refresh({}, { directoryKeys: ["directory:/removed"] })).resolves.toEqual({ scheduledCount: 0 });
    await expect(refresh({}, { directoryKeys: Array.from({ length: 101 }, (_, index) => `directory:/repo-${index}`) }))
      .rejects.toThrow("Refresh at most 100 directories");
    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();
  });

  it("routes remote directory git status refreshes to the owning federation peer", async () => {
    const { NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };

    registerAppServerIpcHandlers();

    await expect(
      handlers.get(NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL)?.(
        {},
        {
          directoryKeys: ["directory:/remote/repo"],
          federationTarget,
          force: true,
        },
      ),
    ).resolves.toEqual({ scheduledCount: 1 });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(
      federationMock.remoteBackend.refreshDirectoryGitStatuses,
    ).toHaveBeenCalledExactlyOnceWith({
      directoryKeys: ["directory:/remote/repo"],
      force: true,
    });
    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();
    expect(invalidateDirectoryStatus).not.toHaveBeenCalled();
  });

  it("routes remote unpublished commit reads to the owning federation peer", async () => {
    const {
      NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL,
      NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL,
    } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const baseRequest = {
      backend: "codex" as const,
      threadId: "thread-1",
      worktreePath: "/remote/repo",
      federationTarget,
    };

    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_LIST_WORKTREE_UNPUBLISHED_COMMITS_CHANNEL)?.(
      {},
      { ...baseRequest, maxCommits: 20, maxFilesPerCommit: 50 },
    );
    await handlers.get(NAVIGATION_GET_WORKTREE_UNPUBLISHED_COMMIT_DIFF_CHANNEL)?.(
      {},
      {
        ...baseRequest,
        commitSha: "a".repeat(40),
        path: "/remote/repo/file.ts",
        maxBytes: 200_000,
      },
    );

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(
      federationMock.remoteBackend.listWorktreeUnpublishedCommits,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      worktreePath: "/remote/repo",
      maxCommits: 20,
      maxFilesPerCommit: 50,
    });
    expect(
      federationMock.remoteBackend.getWorktreeUnpublishedCommitDiff,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      worktreePath: "/remote/repo",
      commitSha: "a".repeat(40),
      path: "/remote/repo/file.ts",
      maxBytes: 200_000,
    });
  });

  it("coalesces rapid forced directory git status re-enqueues for the same key", async () => {
    const {
      NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
    } = await import("../../shared/ipc");

    // Stale seed so the snapshot's automatic refresh probes once and writes a
    // now-fresh cache entry (populates `lastDirectoriesByKey` too).
    readDirectoryGitStatusCache.mockResolvedValueOnce({
      "directory:/repo/app": {
        directoryKey: "directory:/repo/app",
        directoryPath: "/repo/app",
        directoryUpdatedAt: 2000,
        fetchedAt: Date.now() - 60 * 60 * 1000,
        gitStatus: directoryGitStatus,
      },
    });

    registerAppServerIpcHandlers();

    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(readDirectoryStatusEntries).toHaveBeenCalled();
    });
    const callsAfterSnapshot = readDirectoryStatusEntries.mock.calls.length;

    // The probe just completed, so back-to-back forced re-enqueues land
    // inside the coalesce window and are skipped — the "747, 747, 747"
    // tail collapses to nothing.
    const first = await handlers.get(
      NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
    )?.({}, { directoryKeys: ["directory:/repo/app"] });
    const second = await handlers.get(
      NAVIGATION_REFRESH_DIRECTORY_GIT_STATUSES_CHANNEL,
    )?.({}, { directoryKeys: ["directory:/repo/app"] });

    expect(first).toEqual({ scheduledCount: 0 });
    expect(second).toEqual({ scheduledCount: 0 });
    // No probe beyond the snapshot's ran.
    expect(readDirectoryStatusEntries.mock.calls.length).toBe(callsAfterSnapshot);
  });

  it("publishes a working-state chip update when a snapshot probe lands", async () => {

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
      },
    ] as never);
    const gitWorkingState = {
      dirtyFiles: 3,
      dirtyAdditions: 10,
      dirtyDeletions: 2,
      untrackedFiles: 1,
      unpushedCommits: 4,
    };
    readWorktreeWorkingStateEntries.mockImplementationOnce(() =>
      (async function* () {
        yield { worktreePath: "/repo/wt", gitWorkingState };
      })(),
    );

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();

    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledWith(
        expect.objectContaining({ worktreePath: "/repo/wt", gitWorkingState }),
      );
    });
    expect(publishLocalEvent).toHaveBeenCalledWith({
      backend: "codex",
      notification: {
        method: "navigation/threadGitWorkingState/updated",
        params: expect.objectContaining({
          worktreePath: "/repo/wt",
          gitWorkingState,
        }),
      },
    });
  });

  it("reprobes stale working state after the automatic startup batch", async () => {
    const now = 10_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const threads = Array.from({ length: 8 }, (_, index) => ({
      id: `thread-${index}`,
      title: `Thread ${index}`,
      titleSource: "explicit" as const,
      source: "codex" as const,
      projectKey: `/repo/wt-${index}`,
      linkedDirectories: [],
      updatedAt: 2_000 - index,
    }));
    listThreads.mockResolvedValue(threads as never);

    try {
      registerAppServerIpcHandlers();
      await refreshOwnerMetadata();
      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(1);
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(8);
      });

      nowSpy.mockReturnValue(now + 31_000);
      await refreshOwnerMetadata();

      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(2);
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(16);
      });
      expect(readWorktreeWorkingStateEntries.mock.calls[1]?.[0]).toEqual(
        threads.map((thread) => thread.projectKey),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rotates bounded automatic working-state refreshes past the first batch", async () => {
    const now = 20_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    const threads = Array.from({ length: 9 }, (_, index) => ({
      id: `thread-${index}`,
      title: `Thread ${index}`,
      titleSource: "explicit" as const,
      source: "codex" as const,
      projectKey: `/repo/wt-${index}`,
      linkedDirectories: [],
      updatedAt: 2_000 - index,
    }));
    listThreads.mockResolvedValue(threads as never);

    try {
      registerAppServerIpcHandlers();
      await refreshOwnerMetadata();

      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(1);
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(8);
      });
      const firstBatch = readWorktreeWorkingStateEntries.mock.calls[0]?.[0];
      expect(firstBatch).toEqual(
        threads.slice(0, 8).map((thread) => thread.projectKey),
      );

      nowSpy.mockReturnValue(now + 31_000);
      await refreshOwnerMetadata();

      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(2);
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(16);
      });
      const secondBatch = readWorktreeWorkingStateEntries.mock.calls[1]?.[0];
      expect(secondBatch).toHaveLength(8);
      expect(secondBatch).toContain(threads[8]!.projectKey);
      expect(new Set([...firstBatch!, ...secondBatch!])).toEqual(
        new Set(threads.map((thread) => thread.projectKey)),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("coalesces navigation while a registry fleet batch is still in flight", async () => {
    const threads = Array.from({ length: 9 }, (_unused, index) => ({
      id: `thread-${index}`,
      title: `Thread ${index}`,
      titleSource: "explicit" as const,
      source: "codex" as const,
      projectKey: `/repo/wt-${index}`,
      linkedDirectories: [],
      updatedAt: 2_000 - index,
    }));
    listThreads.mockResolvedValue(threads as never);
    let releaseFirstProbe: (() => void) | undefined;
    const firstProbeGate = new Promise<void>((resolve) => {
      releaseFirstProbe = resolve;
    });
    readWorktreeWorkingStateEntries.mockImplementationOnce(
      (worktreePaths: string[]) =>
        (async function* () {
          await firstProbeGate;
          for (const worktreePath of worktreePaths) {
            yield { worktreePath } satisfies WorkingStateEntry;
          }
        })(),
    );

    try {
      registerAppServerIpcHandlers();
      await refreshOwnerMetadata();
      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(1);
      });
      expect(readWorktreeWorkingStateEntries.mock.calls[0]?.[0]).toEqual(
        threads.slice(0, 8).map((thread) => thread.projectKey),
      );

      // Nothing has been written yet, but serving-path frequency must not
      // rotate into another fleet batch while the global round is active.
      await refreshOwnerMetadata();
      expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(1);

      releaseFirstProbe?.();
      await vi.waitFor(() => {
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(8);
      });

      // A later snapshot starts the next bounded batch, so the tail still
      // converges without overlapping automatic rounds.
      await refreshOwnerMetadata();
      await vi.waitFor(() => {
        expect(readWorktreeWorkingStateEntries).toHaveBeenCalledTimes(2);
        expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(9);
      });
      expect(readWorktreeWorkingStateEntries.mock.calls[1]?.[0]).toEqual([
        threads[8]!.projectKey,
      ]);
    } finally {
      releaseFirstProbe?.();
    }
  });

  it("lets a user-triggered working-state refresh bypass fresh cache", async () => {
    const {
      NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL,
    } = await import("../../shared/ipc");
    const worktreePath = "/repo/wt";
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseBranch: "main",
    };
    const cachedFetchedAt = Date.now();
    listThreads.mockResolvedValue([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: worktreePath,
        linkedDirectories: [],
        updatedAt: 2_000,
      },
    ] as never);
    readThreadGitWorkingStateCache.mockResolvedValueOnce({
      [worktreePath]: {
        worktreePath,
        fetchedAt: cachedFetchedAt,
        gitWorkingState,
      },
    });

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    expect(readWorktreeWorkingStateEntries).not.toHaveBeenCalled();

    await expect(
      handlers.get(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL)?.(
        {},
        { backend: "codex", threadId: "thread-1", trigger: "scheduled" },
      ),
    ).resolves.toEqual({ scheduled: false });
    expect(invalidateWorktreeWorkingState).not.toHaveBeenCalled();

    readWorktreeWorkingStateEntries.mockImplementationOnce((worktreePaths) =>
      (async function* () {
        for (const path of worktreePaths) {
          yield { worktreePath: path, gitWorkingState };
        }
      })(),
    );
    publishLocalEvent.mockClear();
    await expect(
      handlers.get(NAVIGATION_REFRESH_THREAD_GIT_WORKING_STATE_CHANNEL)?.(
        {},
        { backend: "codex", threadId: "thread-1", trigger: "user" },
      ),
    ).resolves.toEqual({ scheduled: true });
    expect(invalidateWorktreeWorkingState).not.toHaveBeenCalled();
    expect(scheduleWorktreeGitWorkingStateRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath, userAction: true }),
    );
    await vi.waitFor(() => {
      expect(readWorktreeWorkingStateEntries).toHaveBeenCalledWith(
        [worktreePath],
        expect.any(Object),
      );
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledWith(
        expect.objectContaining({ worktreePath }),
      );
      expect(publishLocalEvent).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "navigation/threadGitWorkingState/updated",
          params: expect.objectContaining({
            worktreePath,
            gitWorkingState,
            fetchedAt: expect.any(Number),
          }),
        },
      });
    });
    const refreshedCacheEntry = writeThreadGitWorkingStateCacheEntry.mock.calls
      .at(-1)?.[0];
    expect(refreshedCacheEntry?.fetchedAt).toBeGreaterThan(cachedFetchedAt);
  });

  it("hydrates working state from linked worktrees when the thread has no project key", async () => {

    const worktreePath =
      "/Users/example/.codex/profiles/sample/worktrees/tree-alpha/catalog-service";
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseBranch: "develop",
    };
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [
          {
            id: worktreePath,
            label: "catalog-service",
            path: "/Users/example/Projects/catalog-service",
            worktreePath,
            kind: "worktree",
          },
        ],
        updatedAt: 2000,
      },
    ] as never);
    readThreadGitWorkingStateCache.mockResolvedValueOnce({
      [worktreePath]: {
        worktreePath,
        fetchedAt: 1000,
        gitWorkingState,
      },
    });

    registerAppServerIpcHandlers();
    const snapshot = await readLegacyOwnerMaterialization?.({}, {});

    expect(snapshot).toMatchObject({
      threads: [
        expect.objectContaining({
          id: "thread-1",
          gitWorkingState,
          gitWorkingStateFetchedAt: 1000,
        }),
      ],
    });
    await vi.waitFor(() => {
      expect(readWorktreeWorkingStateEntries).toHaveBeenCalledWith(
        [worktreePath],
        expect.any(Object),
      );
    });
  });

  it("serves a working-state value the registry lane wrote after startup", async () => {
    // Both lanes read one cache. This window used to keep a second copy,
    // loaded once at startup and never re-read, and its stale pre-stamp then
    // satisfied the registry's own `if (thread.gitWorkingState)` short-circuit
    // — so a registry-lane probe's result was discarded here until the next
    // cold start.
    const worktreePath = "/repo/wt";
    const gitWorkingState = {
      dirtyFiles: 2,
      dirtyAdditions: 7,
      dirtyDeletions: 1,
      untrackedFiles: 0,
      unpushedCommits: 3,
      baseBranch: "main",
    };
    listThreads.mockResolvedValue([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: worktreePath,
        linkedDirectories: [],
        updatedAt: 2_000,
      },
    ] as never);

    registerAppServerIpcHandlers();
    await readLegacyOwnerMaterialization({}, {});
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalledTimes(1);
    });

    // The registry's background convergence lane lands its own probe.
    await rememberThreadGitWorkingStateCacheEntry({
      fetchedAt: Date.now(),
      gitWorkingState,
      worktreePath,
    });

    const snapshot = await readLegacyOwnerMaterialization?.({}, {});
    expect(snapshot).toMatchObject({
      threads: [expect.objectContaining({ gitWorkingState, id: "thread-1" })],
    });
  });

  it.each(["open", "closed", "merged"] as const)("passes published %s PR heads into working-state probes", async (lifecycleState) => {
    const { appServerService } = await import("../shell/ipc/app-server");
    const mergedPrSha = "a".repeat(40);

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
        prs: [
          githubPr({
            number: 806,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "PR canonical info store",
            state: "passing",
            lifecycleState,
            url: "https://github.com/pwrdrvr/PwrAgent/pull/806",
            headSha: mergedPrSha,
          }),
        ],
      },
    ] as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    scheduleWorktreeGitWorkingStateRefresh.mockClear();
    await appServerService.refreshThreadGitWorkingState({
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
    });
    expect(scheduleWorktreeGitWorkingStateRefresh).toHaveBeenCalledWith({
      worktreePath: "/repo/wt",
      userAction: true,
      acceptedPushedCommitShas: [mergedPrSha],
    });
  });

  it("passes detached merged PR commit SHAs into working-state probes", async () => {
    const { startAppServerOwnerNavigation } = await import("../shell/ipc/app-server");
    const mergedPrSha = "b".repeat(40);
    const detachedPr = githubPr({
      number: 807,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Detached merged PR",
      state: "passing",
      lifecycleState: "merged",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/807",
      commitShas: [mergedPrSha],
    });

    readDetachedThreadPullRequests.mockReturnValue({ "thread-1": [detachedPr] });
    getThreadOverlayStates.mockResolvedValue({ "thread-1": { detachedPrs: [detachedPr] } });
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
        prs: [],
      },
    ] as never);

    registerAppServerIpcHandlers();
    getStartupProviderRefreshStatus.mockReturnValueOnce({ state: "ready" });
    await startAppServerOwnerNavigation();

    await vi.waitFor(() => {
      expect(readWorktreeWorkingStateEntries).toHaveBeenCalledWith(
        ["/repo/wt"],
        {
          acceptedPushedCommitShasByWorktreePath: {
            "/repo/wt": [mergedPrSha],
          },
        },
      );
    });
  });

  it("keeps detached PRs out of openPrBaseHints after attached PR alias deduplication and clears hints on dispose", async () => {
    const {
      getDesktopAppServerService,
      resetAppServerServiceForTests,
    } = await import("../app-server/desktop-app-server-service");
    const service = getDesktopAppServerService();
    const attachedHeadSha = "c".repeat(40);
    const detachedHeadSha = "d".repeat(40);
    const oldAliasPr = githubPr({
      number: 144,
      org: "tobi",
      repo: "old-disktree",
      state: "passing",
      lifecycleState: "open",
      headRefName: "ci/memory-budget-gate",
      baseRefName: "main",
      headSha: attachedHeadSha,
      url: "https://github.com/tobi/old-disktree/pull/144",
    });
    const newAliasPr = githubPr({
      number: 144,
      org: "tobi",
      repo: "disktree",
      state: "passing",
      lifecycleState: "open",
      headRefName: "ci/memory-budget-gate",
      baseRefName: "main",
      headSha: attachedHeadSha,
      url: "https://github.com/tobi/disktree/pull/144",
    });
    const detachedOpenPr = githubPr({
      number: 200,
      org: "pwrdrvr",
      repo: "PwrDisk",
      state: "passing",
      lifecycleState: "open",
      headRefName: "ci/memory-budget-gate",
      baseRefName: "main",
      headSha: detachedHeadSha,
      url: "https://github.com/pwrdrvr/PwrDisk/pull/200",
    });

    const internal = service as unknown as {
      rememberPublishedPrCommitShasForThread: (params: {
        backend: "codex";
        threadId: string;
        worktreePath: string;
        prs: PrSummary[];
        detachedPrs: PrSummary[];
      }) => string | undefined;
      prRepositoryAliases: { learn: (requestedUrl: string | undefined, returned: Pick<PrSummary, "url"> | undefined) => boolean };
      getWorktreePrHints: (worktreePath: string) => {
        acceptedPushedCommitShas: string[];
        openPrBaseHints: Array<{ headRefName: string; baseRefName: string; headSha?: string; repositoryKey: string }>;
      };
    };

    try {
      // Before alias is learned, both attached entries are distinct keys (length 2).
      internal.rememberPublishedPrCommitShasForThread({
        backend: "codex",
        threadId: "thread-alias",
        worktreePath: "/repo/wt",
        prs: [oldAliasPr, newAliasPr],
        detachedPrs: [detachedOpenPr],
      });
      // Learning the repo rename collapses the two attached entries into one.
      // Re-canonicalizing must not slice into trailing detachedOpenPr.
      internal.prRepositoryAliases.learn(oldAliasPr.url, newAliasPr);

      const hints = internal.getWorktreePrHints("/repo/wt");
      expect(hints.acceptedPushedCommitShas.sort()).toEqual([attachedHeadSha, detachedHeadSha]);
      expect(hints.openPrBaseHints).toEqual([{
        headRefName: "ci/memory-budget-gate",
        baseRefName: "main",
        headSha: attachedHeadSha,
        repositoryKey: "github.com/tobi/disktree",
      }]);

      await service.close();
      expect(internal.getWorktreePrHints("/repo/wt")).toEqual({
        acceptedPushedCommitShas: [],
        openPrBaseHints: [],
      });
    } finally {
      resetAppServerServiceForTests();
    }
  });

  it("registers forge tools that act only in the calling thread's repositories", async () => {
    listThreads.mockResolvedValue([{ id: "thread-1", source: "codex", title: "Fixture", linkedDirectories: [], updatedAt: 2000 }] as never);
    getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId: "thread-1", executionMode: "default", prs: [] });
    registerAppServerIpcHandlers();
    expect(setForgeToolPolicyResolver).toHaveBeenCalledWith(expect.any(Function));
    expect(setForgeToolRuleWriter).toHaveBeenCalledWith(expect.any(Function));
    expect(setForgeProjectLabelResolver).toHaveBeenCalledWith(expect.any(Function));
    const github = setForgePrToolHandler.mock.calls.at(-1)?.[0];
    expect(github).toBeTypeOf("function");
    await expect(github("get_issue", { number: 1 }, { backend: "codex", threadId: "thread-1", transport: "mcp" }))
      .rejects.toMatchObject({ code: "not_found" });
    await expect(github("get_issue", { number: 1 }, { backend: "codex", threadId: "missing-thread", transport: "mcp" }))
      .rejects.toMatchObject({ code: "thread_not_found" });
    const preflight = setForgePrToolHandler.mock.calls.at(-1)?.[1];
    await expect(preflight("create_issue", {}, { backend: "codex", threadId: "thread-1", transport: "mcp" }))
      .rejects.toMatchObject({ code: "not_found" });
  });

  it("reads checks for one commit without enumerating other threads' PRs", async () => {
    const { appServerService: service } = await import("../shell/ipc/app-server");
    const headSha = "c".repeat(40);
    const pr = githubPr({ number: 944, org: "pwrdrvr", repo: "PwrAgent", headSha, state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/944" });
    listThreads.mockResolvedValue([{ id: "thread-1", source: "codex", title: "Fixture", linkedDirectories: [], updatedAt: 2000 }] as never);
    getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId: "thread-1", executionMode: "default", prs: [pr] });
    registerAppServerIpcHandlers();
    const local = setForgeReadHandlers.mock.calls.at(-1)?.[0];
    const context = { backend: "codex", threadId: "thread-1", transport: "mcp" };
    const cached = service["prStatusRegistryLoaded"];
    const scan = vi.spyOn(service["prStatusRegistry"], "values");
    const ci = vi.spyOn(service.getForgeCiClient(), "execute").mockResolvedValue({ headSha, checks: [] });
    try {
      readPrStatusCache.mockClear();
      for (const loaded of [false, true]) {
        service["prStatusRegistryLoaded"] = loaded;
        expect(await local("get_commit_checks", { headSha }, context)).toMatchObject({ headSha, checks: [] });
      }
      expect(ci).toHaveBeenCalledTimes(2);
      expect([readPrStatusCache.mock.calls.length, scan.mock.calls.length]).toEqual([0, 0]);
      // A cache lookup still reports status from the canonical registry.
      service["prStatusRegistryLoaded"] = false;
      await local("get_forge_status", {}, context);
      expect(readPrStatusCache).toHaveBeenCalledOnce();
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      service["prStatusRegistryLoaded"] = cached;
      scan.mockRestore();
      ci.mockRestore();
    }
  });

  it("forge tool cache reads and explicit refresh never publish transitions, attach PRs or write status", async () => {
    const cachedPr = githubPr({ number: 944, org: "pwrdrvr", repo: "PwrAgent", state: "failing", url: "https://github.com/pwrdrvr/PwrAgent/pull/944" });
    const fetchedAt = Date.now() - 90_000;
    listThreads.mockResolvedValue([{ id: "thread-1", source: "codex", title: "Fixture", linkedDirectories: [], updatedAt: 2000 }] as never);
    getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId: "thread-1", executionMode: "default", prs: [cachedPr], prsFetchedAt: fetchedAt });
    registerAppServerIpcHandlers();
    const local = setForgeReadHandlers.mock.calls.at(-1)?.[0];
    expect(local).toBeTypeOf("function");
    const context = { backend: "codex", threadId: "thread-1", transport: "mcp" };
    publishLocalEvent.mockClear();
    fetchPullRequestByUrl.mockClear();
    writePrStatusCacheEntries.mockClear();
    const cached = await local("get_forge_status", {}, context);
    expect(cached).toMatchObject({ source: "cache", observations: [{ pr: cachedPr, fetchedAt, freshness: "stale" }], prAutomation: { autoFixActive: false } });
    expect(fetchPullRequestByUrl).not.toHaveBeenCalled();
    expect(writePrStatusCacheEntries).not.toHaveBeenCalled();
    expect(publishLocalEvent).not.toHaveBeenCalled();
    fetchPullRequestByUrl.mockResolvedValueOnce({ ...cachedPr, state: "passing" });
    const live = await local("get_forge_status", { refresh: true, url: cachedPr.url }, context);
    expect(live).toMatchObject({ source: "provider", observations: [{ pr: { state: "passing" }, freshness: "recent" }] });
    expect(fetchPullRequestByUrl).toHaveBeenCalledOnce();
    expect(writePrStatusCacheEntries).not.toHaveBeenCalled();
    expect(publishLocalEvent).not.toHaveBeenCalled();
    // The status registry remains scheduler-owned even after an explicit read.
    expect(await local("get_forge_status", {}, context)).toMatchObject({ source: "cache", observations: [{ pr: { state: "failing" } }] });
  });

  it("never pairs a live forge observation with a merge verdict for the cached head", async () => {
    const { getDesktopAppServerService } = await import("../app-server/desktop-app-server-service");
    const { PrReviewOfferCoordinator } = await import("../pr-status/pr-review-offer-coordinator");
    const thread = { backend: "codex" as const, threadId: "thread-1" };
    const cached = githubPr({ number: 944, org: "example", repo: "project", state: "passing",
      url: "https://github.com/example/project/pull/944", headSha: "a".repeat(40) });
    const live = { ...cached, headSha: "b".repeat(40) };
    const key = buildPullRequestStatusKey(cached);
    listThreads.mockResolvedValue([{ id: thread.threadId, source: thread.backend, title: "Fixture", linkedDirectories: [], updatedAt: 2000 }] as never);
    getThreadOverlayState.mockResolvedValue({ ...thread, executionMode: "default", prs: [cached] });
    registerAppServerIpcHandlers();
    const service = getDesktopAppServerService();
    const original = service["prReviewOfferCoordinator"];
    const coordinator = new PrReviewOfferCoordinator({
      getPr: () => cached,
      ownerThread: async () => thread,
      threadPrKeys: () => [key],
      directories: () => [],
      identity: {
        gitProcessCount: 0, readReviewedBranchHead: vi.fn(), changeIdentity: vi.fn(), resolveTargetTip: vi.fn(),
      },
      recordFixedThrough: vi.fn(),
      cards: { findByDependency: vi.fn(), findOpenByKey: vi.fn(), reconcileOffer: vi.fn() },
      listReviews: () => [{ ...thread, id: "review", sourceKey: "managed-review:1", title: "Code review",
        status: "handled", createdAt: 1, updatedAt: 1, items: [],
        context: { workspacePath: "/fixture", headCommit: cached.headSha, pullRequest: cached } }],
    });
    const owner = vi.spyOn(service as unknown as { prReviewOfferOwner: () => Promise<typeof thread> }, "prReviewOfferOwner");
    const refresh = vi.spyOn(service, "refreshThreadPullRequests");
    try {
      service["prReviewOfferCoordinator"] = coordinator;
      service["prStatusRegistry"].set(key, { pr: cached, fetchedAt: 1 });
      service["setThreadPrAttachment"](buildThreadIdentityKey(thread.backend, thread.threadId), {
        backend: thread.backend, prs: [cached], primaryRepoKey: "github.com/example/project",
      });
      owner.mockResolvedValue(thread);
      const local = setForgeReadHandlers.mock.calls.at(-1)?.[0];
      const context = { ...thread, transport: "mcp" };
      const ready = { reviewReadiness: [{ readiness: "ready_to_merge", headSha: cached.headSha, reviewId: "review" }] };
      expect(await service.getThreadPullRequestAutomationStatus(thread)).toMatchObject(ready);
      expect(await local("get_forge_status", {}, context)).toMatchObject({ prAutomation: ready });
      fetchPullRequestByUrl.mockResolvedValueOnce(live);
      const refreshed = await local("get_forge_status", { refresh: true, url: live.url }, context);
      const changed = { reviewReadiness: [{ readiness: "status_changed", headSha: live.headSha, reviewed: false }] };
      expect(refreshed).toMatchObject({ observations: [{ pr: live }], prAutomation: changed });
      refresh.mockResolvedValueOnce({ ...thread, provider: "github.com", ghAvailable: true, prs: [live] });
      expect(await service.checkThreadPullRequestStatusForTool(thread)).toMatchObject({
        data: { pullRequestStatus: { prs: [live], prAutomation: changed } },
      });
      expect(await service.getThreadPullRequestAutomationStatus(thread)).toMatchObject(ready);
    } finally {
      refresh.mockRestore();
      owner.mockRestore();
      service["prReviewOfferCoordinator"] = original;
      service["setThreadPrAttachment"](buildThreadIdentityKey(thread.backend, thread.threadId), undefined);
      service["prStatusRegistry"].delete(key);
    }
  });

  it.each([false, true])("forge branch refresh preserves whether GitHub answered (%s)", async (answered) => {
    const { ForgePrFetcher } = await vi.importActual<typeof import("../pr-status/forge-pr-fetcher")>("../pr-status/forge-pr-fetcher");
    const { appServerService } = await import("../shell/ipc/app-server");
    const repos = [{ host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" }];
    const fetchPullRequestsForBranches = vi.fn(async () => new Map<string, PrSummary[]>(
      answered ? [["pwrdrvr/pwragent#topic", []]] : [],
    ));
    const fetcher = new ForgePrFetcher({
      isProviderEnabled: (provider) => provider === "github",
      probeGhAvailable: async () => true,
      resolveGitHubRepos: async () => repos,
      graphqlClient: { fetchPullRequests: async () => [], fetchPullRequestsForBranches },
    });
    const service = appServerService as unknown as { getPrFetcher: () => InstanceType<typeof ForgePrFetcher> };
    const provider = vi.spyOn(service, "getPrFetcher").mockReturnValue(fetcher);
    try {
      resolveGitHubReposForDirectory.mockResolvedValue(repos);
      listThreads.mockResolvedValue([{
        id: "thread-1", source: "codex", title: "Fixture", gitBranch: "topic", updatedAt: 2000,
        linkedDirectories: [{ id: "/repo", kind: "directory", label: "repo", path: "/repo" }],
      }] as never);
      getThreadOverlayState.mockResolvedValue({ backend: "codex", threadId: "thread-1", executionMode: "default", prs: [] });
      registerAppServerIpcHandlers();
      const local = setForgeReadHandlers.mock.calls.at(-1)?.[0];
      publishLocalEvent.mockClear();
      writePrStatusCacheEntries.mockClear();
      const result = local("get_forge_status", { refresh: true, branch: "topic" }, { backend: "codex", threadId: "thread-1", transport: "mcp" });
      if (answered) {
        await expect(result).resolves.toMatchObject({ source: "provider", observations: [], error: { code: "no_matching_pull_requests" } });
      } else {
        await expect(result).rejects.toMatchObject({ code: "provider_error" });
      }
      expect(fetchPullRequestsForBranches).toHaveBeenCalledOnce();
      expect(writePrStatusCacheEntries).not.toHaveBeenCalled();
      expect(publishLocalEvent).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
    }
  });

  it("registers a user-invoked PR status tool handler with freshness metadata", async () => {
    const fetchedAt = Date.now() - 45_000;
    const cachedPr = githubPr({
      number: 944,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Cached PR",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/944",
    });

    listThreads.mockResolvedValue([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        gitBranch: "feat/status-tool",
        linkedDirectories: [
          {
            id: "directory:/repo",
            kind: "worktree",
            label: "Repo",
            path: "/repo",
            worktreePath: "/repo/wt",
          },
        ],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [cachedPr],
      prsFetchedAt: fetchedAt,
    });

    registerAppServerIpcHandlers();
    const handler = setThreadPullRequestStatusToolHandler.mock.calls.at(-1)?.[0];
    expect(handler).toBeTypeOf("function");

    const response = await handler?.({
      backend: "codex",
      threadId: "thread-1",
    });

    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestStatus: {
          backend: "codex",
          threadId: "thread-1",
          provider: "github.com",
          prs: [cachedPr],
          ghAvailable: true,
          refreshStarted: true,
          lastStatusCheckAt: fetchedAt,
          branch: "feat/status-tool",
          directoryPaths: ["/repo/wt"],
          prAutomation: {
            backgroundPollingEnabled: false,
            autoFixAllowed: false,
            autoFixEnabled: false,
            autoFixActive: false,
          },
        },
      },
    });
    if (response?.ok && "pullRequestStatus" in response.data) {
      expect(response.data.pullRequestStatus.lastStatusCheckAgeMs).toBeGreaterThanOrEqual(
        45_000,
      );
      expect(response.data.pullRequestStatus.requestedAt).toBeGreaterThanOrEqual(
        fetchedAt,
      );
    }
  });

  it("includes overlay attached directories in PR status tool default paths", async () => {
    const cachedPr = githubPr({
      number: 945,
      org: "pwrdrvr",
      repo: "agent-kit",
      title: "Attached repo PR",
      state: "passing",
      url: "https://github.com/pwrdrvr/agent-kit/pull/945",
    });

    listThreads.mockResolvedValue([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        gitBranch: "feat/status-tool",
        linkedDirectories: [],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [
        {
          id: "directory:/repo/agent-kit",
          kind: "worktree",
          label: "agent-kit",
          path: "/repo/agent-kit",
          worktreePath: "/repo/agent-kit-wt",
        },
      ],
      prs: [cachedPr],
      prsFetchedAt: Date.now() - 45_000,
    });

    registerAppServerIpcHandlers();
    const handler = setThreadPullRequestStatusToolHandler.mock.calls.at(-1)?.[0];
    expect(handler).toBeTypeOf("function");

    const response = await handler?.({
      backend: "codex",
      threadId: "thread-1",
    });

    expect(response).toMatchObject({
      ok: true,
      data: {
        pullRequestStatus: {
          backend: "codex",
          threadId: "thread-1",
          prs: [cachedPr],
          branch: "feat/status-tool",
          directoryPaths: ["/repo/agent-kit-wt"],
        },
      },
    });
  });

  it("refreshes a thread's working state after the agent finishes a turn", async () => {

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
      },
    ] as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    const callsAfterSnapshot = readWorktreeWorkingStateEntries.mock.calls.length;

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });

    expect(invalidateWorktreeWorkingState).toHaveBeenCalledWith("/repo/wt");
    await vi.waitFor(() => {
      expect(readWorktreeWorkingStateEntries.mock.calls.length).toBe(
        callsAfterSnapshot + 1,
      );
    });
    expect(readWorktreeWorkingStateEntries.mock.calls.at(-1)?.[0]).toEqual([
      "/repo/wt",
    ]);
    expect(scheduleWorktreeGitWorkingStateRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: "/repo/wt" }),
    );
    expect(scheduleWorktreeGitWorkingStateRefresh.mock.calls.at(-1)![0]).not.toHaveProperty("userAction", true);
  });

  it("resolves the new Claude thread's primary repository on demand before it attaches a PR", async () => {
    const newThread: AppServerThreadSummary = {
      id: "claude-new",
      title: "Handed-off fix",
      titleSource: "explicit",
      source: "claude",
      gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
      linkedDirectories: [{
        id: "/repo/PwrAgent",
        kind: "local",
        label: "PwrAgent",
        path: "/repo/PwrAgent",
      }],
      updatedAt: 2000,
    };
    listThreads.mockResolvedValueOnce([] as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    const { appServerService } = await import("../shell/ipc/app-server");
    expect(appServerService.readPrimaryGitRepository("claude", "claude-new")).toBeUndefined();

    listThreads.mockResolvedValue([newThread] as never);
    getCachedThreadSummary.mockReturnValue(newThread as never);
    resolveGitHubRepoForDirectory.mockResolvedValue({ host: "github.com", owner: "fixture", repo: "new-origin" });
    try {
      emitRegistryEvent({
        backend: "claude",
        notification: { method: "thread/started", params: { threadId: "claude-new" } },
      });

      // Let the event's refresh finish before later tests count reads.
      await refreshOwnerMetadata();
      expect(resolveGitHubRepoForDirectory).not.toHaveBeenCalled();
      await expect(appServerService.resolvePrimaryGitRepository("claude", "claude-new"))
        .resolves.toBe("github.com/fixture/new-origin");
      expect(resolveGitHubRepoForDirectory.mock.calls.map(([cwd]) => cwd)).toEqual(["/repo/PwrAgent"]);
    } finally {
      listThreads.mockReset();
    }
  });

  it("refreshes a thread's working state after its expected branch changes", async () => {

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
      },
    ] as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    const callsAfterSnapshot = readWorktreeWorkingStateEntries.mock.calls.length;

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "thread/branch/updated",
        params: {
          threadId: "thread-1",
          branch: "fix/new-branch",
        },
      },
    });

    expect(invalidateWorktreeWorkingState).toHaveBeenCalledWith("/repo/wt");
    await vi.waitFor(() => {
      expect(readWorktreeWorkingStateEntries.mock.calls.length).toBe(
        callsAfterSnapshot + 1,
      );
    });
    expect(readWorktreeWorkingStateEntries.mock.calls.at(-1)?.[0]).toEqual([
      "/repo/wt",
    ]);
  });

  it("refreshes pull requests for the rendered branch when a turn completes", async () => {
    const discoveredPr = githubPr({
      number: 813,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Count merged PR commits as pushed",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/813",
    });

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [
          {
            id: "directory:/repo/app",
            label: "app",
            path: "/repo/app",
            kind: "worktree",
            worktreePath: "/repo/wt",
          },
        ],
        gitBranch: "fix/merged-pr-commits-pushed",
        observedGitBranch: "fix/merged-pr-commits-pushed",
        updatedAt: 2000,
      },
    ] as never);
    detectPullRequestsForThread.mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    detectPullRequestsForThread.mockClear();

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/merged-pr-commits-pushed",
        directoryPaths: ["/repo/wt"],
        allowPrimedBranchLookup: false,
      });
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [discoveredPr],
        fetchedAt: expect.any(Number),
        refreshKey: buildThreadPrRequestKey({
          backend: "codex",
          threadId: "thread-1",
          branch: "fix/merged-pr-commits-pushed",
          directoryPaths: ["/repo/wt"],
        }),
      });
    });
  });

  it.each(["codex", "claude", "acp:gemini", "acp:grok", "acp:kimi", "acp:qwen", "acp:registry-fixture"] as const)("refreshes post-turn pull requests for an adopted branch instead of stale snapshot context (%s)", async (backend) => {
    const discoveredPr = githubPr({
      number: 814,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Refresh adopted branch PRs",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/814",
    });

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: backend,
        projectKey: "/repo/wt",
        linkedDirectories: [
          {
            id: "directory:/repo/app",
            label: "app",
            path: "/repo/app",
            kind: "worktree",
            worktreePath: "/repo/wt",
          },
        ],
        gitBranch: "fix/old-branch",
        observedGitBranch: "fix/old-branch",
        updatedAt: 2000,
      },
    ] as never);
    detectPullRequestsForThread.mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    detectPullRequestsForThread.mockClear();

    emitRegistryEvent({
      backend,
      notification: {
        method: "thread/branch/updated",
        params: {
          threadId: "thread-1",
          branch: "fix/adopted-branch",
        },
      },
    });
    emitRegistryEvent({
      backend,
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/adopted-branch",
        directoryPaths: ["/repo/wt"],
        allowPrimedBranchLookup: false,
      });
    });
    expect(detectPullRequestsForThread).not.toHaveBeenCalledWith({
      fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
      branch: "fix/old-branch",
      directoryPaths: ["/repo/wt"],
    });
  });

  it.each(["codex", "claude", "acp:gemini", "acp:grok", "acp:kimi", "acp:qwen", "acp:registry-fixture"] as const)("refreshes pull requests when branch adoption finishes after turn completion (%s)", async (backend) => {
    const discoveredPr = githubPr({
      number: 815,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Refresh late-adopted branch PRs",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/815",
    });

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: backend,
        projectKey: "/repo/wt",
        linkedDirectories: [
          {
            id: "directory:/repo/app",
            label: "app",
            path: "/repo/app",
            kind: "worktree",
            worktreePath: "/repo/wt",
          },
        ],
        gitBranch: "HEAD",
        observedGitBranch: "HEAD",
        updatedAt: 2000,
      },
    ] as never);
    detectPullRequestsForThread
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([discoveredPr]);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    detectPullRequestsForThread.mockClear();

    emitRegistryEvent({
      backend,
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });
    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "HEAD",
        directoryPaths: ["/repo/wt"],
        allowPrimedBranchLookup: false,
      });
    });

    emitRegistryEvent({
      backend,
      notification: {
        method: "thread/branch/updated",
        params: {
          threadId: "thread-1",
          branch: "fix/adopted-after-completion",
        },
      },
    });

    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend,
        threadId: "thread-1",
        prs: [discoveredPr],
        fetchedAt: expect.any(Number),
        refreshKey: buildThreadPrRequestKey({
          backend,
          threadId: "thread-1",
          branch: "fix/adopted-after-completion",
          directoryPaths: ["/repo/wt"],
        }),
      });
    });
  });

  it("preserves PR history when late branch adoption overlaps the post-turn lookup", async () => {
    const oldBranchPr = githubPr({
      number: 816,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "PR discovered from the pre-adoption branch",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/816",
    });
    const adoptedBranchPr = githubPr({
      number: 817,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "PR discovered from the adopted branch",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/817",
    });
    let overlayState: Awaited<ReturnType<typeof setThreadPullRequests>> | undefined;
    const resolveFetches: Array<(prs: PrSummary[]) => void> = [];
    const persistOverlay = async (
      request: Parameters<typeof setThreadPullRequests>[0],
    ): Promise<NonNullable<typeof overlayState>> => {
      overlayState = {
        backend: request.backend,
        threadId: request.threadId,
        executionMode: "default",
        extraLinkedDirectories: [],
        prs: request.prs,
        prsFetchedAt: request.fetchedAt ?? Date.now(),
        prsRefreshKey: request.refreshKey,
      };
      return overlayState;
    };

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [
          {
            id: "directory:/repo/app",
            label: "app",
            path: "/repo/app",
            kind: "worktree",
            worktreePath: "/repo/wt",
          },
        ],
        gitBranch: "HEAD",
        observedGitBranch: "HEAD",
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockImplementation(async () => overlayState);
    setThreadPullRequests
      .mockImplementationOnce(persistOverlay)
      .mockImplementationOnce(persistOverlay);
    detectPullRequestsForThread.mockImplementation(
      async () => await new Promise<PrSummary[]>((resolve) => {
        resolveFetches.push(resolve);
      }),
    );

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });
    await vi.waitFor(() => {
      expect(resolveFetches).toHaveLength(1);
    });

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "thread/branch/updated",
        params: {
          threadId: "thread-1",
          branch: "fix/adopted-after-completion",
        },
      },
    });
    await vi.waitFor(() => {
      expect(resolveFetches).toHaveLength(2);
    });

    resolveFetches[0]?.([oldBranchPr]);
    resolveFetches[1]?.([adoptedBranchPr]);

    await vi.waitFor(() => {
      expect(overlayState?.prs?.map((pr) => pr.number)).toEqual([816, 817]);
    });
  });

  it("refreshes post-turn pull requests for a scoped linked worktree branch", async () => {

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/primary",
        linkedDirectories: [
          {
            id: "directory:/repo/primary",
            label: "primary",
            path: "/repo/primary",
            kind: "local",
          },
          {
            id: "directory:/repo/kube-manifests",
            label: "kube-manifests",
            path: "/repo/kube-manifests",
            kind: "worktree",
            worktreePath: "/worktrees/kube-manifests",
            gitBranch: "fix/channelsv2-live-pods",
          },
        ],
        gitBranch: "main",
        observedGitBranch: "main",
        updatedAt: 2000,
      },
    ] as never);
    detectPullRequestsForThread.mockResolvedValue([]);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    detectPullRequestsForThread.mockClear();

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "main",
        directoryPaths: ["/repo/primary"],
        allowPrimedBranchLookup: false,
      });
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "fix/channelsv2-live-pods",
        directoryPaths: ["/worktrees/kube-manifests"],
        allowPrimedBranchLookup: false,
      });
    });
  });

  it("routes post-turn retained PR refreshes back to HEAD worktree threads", async () => {
    const stalePr = githubPr({
      number: 981,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Restore queued steer",
      state: "pending",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/981",
    });
    const passingPr = githubPr({
      number: stalePr.number,
      org: stalePr.org,
      repo: stalePr.repo,
      title: stalePr.title,
      state: "passing",
      url: stalePr.url,
    });
    const requestKey = buildThreadPrRequestKey({
      backend: "codex",
      threadId: "thread-1",
      branch: "HEAD",
      directoryPaths: ["/worktrees/PwrAgnt"],
    });

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/scratch/project",
        linkedDirectories: [
          {
            id: "/repo/PwrAgnt",
            label: "PwrAgnt",
            path: "/repo/PwrAgnt",
            kind: "worktree",
            worktreePath: "/worktrees/PwrAgnt",
            gitBranch: "HEAD",
          },
          {
            id: "/scratch/project",
            label: "project",
            path: "/scratch/project",
            kind: "local",
          },
        ],
        prs: [stalePr],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValue({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      prs: [stalePr],
      prsFetchedAt: Date.now() - 120_000,
      prsRefreshKey: requestKey,
    });
    fetchPullRequestByUrl.mockResolvedValueOnce(passingPr);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    detectPullRequestsForThread.mockClear();

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "t1",
          turn: { id: "t1", status: "completed" },
        },
      },
    });

    await vi.waitFor(() => {
      expect(detectPullRequestsForThread).toHaveBeenCalledWith({
        fetcher: expect.any(Object),
        onProviderFailure: expect.any(Function),
        branch: "HEAD",
        directoryPaths: ["/worktrees/PwrAgnt"],
        allowPrimedBranchLookup: false,
      });
    });
    await vi.waitFor(() => {
      expect(fetchPullRequestByUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/worktrees/PwrAgnt",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/981",
        }),
      );
    });
    await vi.waitFor(() => {
      expect(setThreadPullRequests).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        prs: [passingPr],
        fetchedAt: expect.any(Number),
        refreshKey: requestKey,
      });
    });
    await vi.waitFor(() => {
      expect(publishLocalEvent).toHaveBeenCalledWith({
        backend: "codex",
        notification: {
          method: "thread/pullRequests/updated",
          params: {
            threadId: "thread-1",
            prs: [passingPr],
          },
        },
      });
    });
  });

  it("ignores a completed non-git command for working-state refresh", async () => {

    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        projectKey: "/repo/wt",
        linkedDirectories: [],
        updatedAt: 2000,
      },
    ] as never);

    registerAppServerIpcHandlers();
    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(writeThreadGitWorkingStateCacheEntry).toHaveBeenCalled();
    });
    const callsAfterSnapshot = readWorktreeWorkingStateEntries.mock.calls.length;
    invalidateWorktreeWorkingState.mockClear();

    emitRegistryEvent({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          item: { id: "i1", type: "command", command: "npm run build" },
        },
      },
    });

    expect(invalidateWorktreeWorkingState).not.toHaveBeenCalled();
    expect(readWorktreeWorkingStateEntries.mock.calls.length).toBe(
      callsAfterSnapshot,
    );
  });

  it("coalesces concurrent identical resolveEditCommitStates requests", async () => {
    const { NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL } = await import(
      "../../shared/ipc"
    );

    registerAppServerIpcHandlers();

    const request = {
      worktreePath: "/repo/wt",
      groups: [{ key: "g-1", paths: ["/repo/wt/a.ts"] }],
    };
    const handler = handlers.get(NAVIGATION_RESOLVE_EDIT_COMMIT_STATES_CHANNEL);
    const first = handler?.({}, request);
    const second = handler?.({}, request);

    // Both requests are in flight; release the single shared registry call.
    await vi.waitFor(() => {
      expect(releaseEditCommitResolve).toBeDefined();
    });
    releaseEditCommitResolve?.();

    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ states: { "g-1": { committed: false } } });
    expect(b).toEqual({ states: { "g-1": { committed: false } } });
    expect(resolveEditCommitStates).toHaveBeenCalledTimes(1);
  });

  it("caps automatic startup directory git status refreshes", async () => {

    const directories = Array.from({ length: 6 }, (_, index) => ({
      key: `directory:/repo/app-${index}`,
      kind: "directory" as const,
      label: `app-${index}`,
      path: `/repo/app-${index}`,
      threadKeys: ["codex:thread-1"],
      needsAttentionCount: 0,
      latestUpdatedAt: 1000 + index,
    }));
    readNavigationQueryIndex.mockReturnValueOnce({ threads: [], directories } as never);

    registerAppServerIpcHandlers();

    await refreshOwnerMetadata();
    await vi.waitFor(() => {
      expect(readDirectoryStatusEntries).toHaveBeenCalled();
    });

    expect(readDirectoryStatusEntries.mock.calls[0]?.[0]).toHaveLength(4);
    expect(
      (readDirectoryStatusEntries.mock.calls[0]![0] as Array<{ key: string }>)
        .map((directory) => directory.key),
    ).toEqual([
      "directory:/repo/app-5",
      "directory:/repo/app-4",
      "directory:/repo/app-3",
      "directory:/repo/app-2",
    ]);
  });

  it("refreshes launchpad directory git status before selecting the default branch", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");

    readDirectoryStatusEntries.mockImplementationOnce((directories: Array<{ key: string }>) =>
      (async function* () {
        yield {
          directoryKey: directories[0]!.key,
          gitStatus: {
            ...directoryGitStatus,
            currentBranch: "fresh-branch",
          },
        };
      })(),
    );

    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      directoryKey: "directory:/repo/app",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/missing-worktree",
      gitStatusSourcePath: "/repo/app",
      currentBranch: "stale-branch",
    });

    expect(readDirectoryStatusEntries).toHaveBeenCalledWith([
      expect.objectContaining({
        key: "directory:/repo/app",
        path: "/repo/app",
      }),
    ], { selected: true });
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryKey: "directory:/repo/app",
        currentBranch: "fresh-branch",
      }),
    );
    expect(writeDirectoryGitStatusCacheEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryKey: "directory:/repo/app",
        directoryPath: "/repo/missing-worktree",
        gitStatus: expect.objectContaining({ currentBranch: "fresh-branch" }),
      }),
    );
    expect(response).toEqual(
      expect.objectContaining({
        gitStatus: expect.objectContaining({
          currentBranch: "fresh-branch",
        }),
      }),
    );
  });

  it("opens a subthread launchpad in a non-Git workspace without a branch error", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const directoryKey = "subthread:codex:parent-thread:local";
    readDirectoryStatusEntries.mockImplementationOnce((directories) =>
      (async function* () {
        yield {
          directoryKey: directories[0]!.key,
          gitStatus: undefined,
        };
      })(),
    );

    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "Scratch workspace",
      directoryPath: "/scratch/project",
      gitStatusSourcePath: "/scratch/project",
      parentThreadId: "parent-thread",
      parentThreadBackend: "codex",
      workMode: "local",
    });

    expect(response).toEqual(expect.objectContaining({
      gitStatus: null,
      launchpad: expect.objectContaining({
        directoryKey,
        directoryPath: "/scratch/project",
        branchName: undefined,
      }),
    }));
    expect(writeDirectoryGitStatusCacheEntry).toHaveBeenLastCalledWith({
      directoryKey,
      directoryPath: "/scratch/project",
      fetchedAt: expect.any(Number),
    });
    expect(mockAppServerLog.warn).not.toHaveBeenCalledWith(
      "launchpad branch status unavailable",
      expect.anything(),
    );
  });

  it.each(["status", "exception"])("reports a launchpad Git probe failure returned as %s", async (failureKind) => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const gitStatus = {
      syncState: "status-unavailable" as const,
      statusUnavailableReason: "Git workspace probe failed",
    };
    readDirectoryStatusEntries.mockImplementationOnce((directories) =>
      (async function* () {
        if (failureKind === "exception") {
          throw new Error(gitStatus.statusUnavailableReason);
        }
        yield {
          directoryKey: directories[0]!.key,
          gitStatus,
        };
      })(),
    );

    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      directoryKey: "subthread:codex:parent-thread:local",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      gitStatusSourcePath: "/repo/app",
      parentThreadId: "parent-thread",
      parentThreadBackend: "codex",
      workMode: "local",
    });

    expect(response).toEqual(expect.objectContaining({ gitStatus }));
  });

  it("keeps owner branch inventory authoritative when viewer and owner paths match", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner_one",
    };
    const ownerGitStatus = {
      currentBranch: "owner/main",
      branches: ["owner/main", "owner/release"],
      branchDetails: [
        { name: "owner/main", lastCommitAt: 200 },
        { name: "owner/release", lastCommitAt: 100 },
      ],
      syncState: "in-sync" as const,
    };
    federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey: "directory:/repo/app",
        directoryKind: "directory",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        backend: "codex",
        executionMode: "default",
        prompt: "",
        branchName: "owner/main",
        createdAt: 100,
        updatedAt: 100,
      },
      defaults: {
        backend: "codex",
        executionMode: "default",
      },
      gitStatus: ownerGitStatus,
    });
    ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey: "directory:/repo/app",
        directoryKind: "directory",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        backend: "codex",
        executionMode: "default",
        prompt: "viewer draft",
        branchName: "viewer/local-only",
        createdAt: 1000,
        updatedAt: 1000,
      },
      defaults: {
        backend: "codex",
        executionMode: "default",
      },
    });

    registerAppServerIpcHandlers();
    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      federationTarget,
      directoryKey: "directory:/repo/app",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      currentBranch: "owner/main",
    });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(
      federationMock.remoteBackend.ensureDirectoryLaunchpad,
    ).toHaveBeenCalledWith({
      directoryKey: "directory:/repo/app",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      currentBranch: "owner/main",
    });
    expect(readDirectoryStatusEntries).not.toHaveBeenCalled();
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryPath: "/repo/app",
        currentBranch: undefined,
      }),
      // A viewer's draft takes neither this machine's filesystem metadata
      // nor its MCP defaults: connection ids are per machine. It is stored
      // under its owner, apart from this machine's draft for the same key.
      {
        skipFilesystemInspection: true,
        skipMcpConnectionDefaults: true,
        owner: federationTarget,
      },
    );
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(response).toEqual(
      expect.objectContaining({
        gitStatus: ownerGitStatus,
        launchpad: expect.objectContaining({
          prompt: "viewer draft",
          branchName: "owner/main",
        }),
      }),
    );
  });

  it("reports the owner's provider when the owner cannot start the preferred one", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "owner_one" };
    const draft = (backend: "claude" | "codex") => ({
      launchpad: {
        directoryKey: "subthread:claude:parent:new-worktree:owner_one",
        directoryKind: "directory",
        directoryLabel: "PwrAgent",
        directoryPath: "/repo/PwrAgent",
        backend,
        executionMode: "auto",
        prompt: "",
        branchName: undefined,
        createdAt: 100,
        updatedAt: 100,
      },
      defaults: { backend, executionMode: "auto" },
    });
    const request = {
      federationTarget,
      directoryKey: "subthread:claude:parent:new-worktree:owner_one",
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/repo/PwrAgent",
      preferredBackend: "claude",
    };
    registerAppServerIpcHandlers();
    const ensure = handlers.get(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL)!;

    // The owner has no Claude sign-in. This viewer, which stores the draft,
    // does, so its own defaults cannot say so. The stored draft switches to
    // the owner's provider; the owner was already asked about Claude.
    federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("codex"));
    ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("claude"));
    await expect(ensure({}, request)).resolves.toMatchObject({
      launchpad: { backend: "codex" },
      preferredBackendFallback: "codex",
    });
    expect(federationMock.remoteBackend.ensureDirectoryLaunchpad).toHaveBeenCalledTimes(1);
    expect(federationMock.remoteBackend.listBackends).not.toHaveBeenCalled();
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(
      {
        directoryKey: request.directoryKey,
        patch: expect.objectContaining({ backend: "codex" }),
      },
      expect.objectContaining({ skipFilesystemInspection: true }),
    );

    updateDirectoryLaunchpad.mockClear();
    federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("claude"));
    ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("claude"));
    const kept = await ensure({}, request);
    expect(kept).not.toHaveProperty("preferredBackendFallback");
    expect(kept).toMatchObject({ launchpad: { backend: "claude" } });
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();

    // A local draft answers from this instance's own providers.
    ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("codex"));
    await expect(ensure({}, { ...request, federationTarget: undefined })).resolves.toMatchObject({
      preferredBackendFallback: "codex",
    });
  });

  it.each(["directory:/repo/app", "subthread:codex:parent:new-worktree:owner_one"])(
    "seeds untouched remote model settings from the owner for %s", async (directoryKey) => {
      const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
      const federationTarget = { scope: "remote" as const, instanceId: "owner_one" };
      const request = { federationTarget, directoryKey, directoryKind: "directory", directoryLabel: "app",
        directoryPath: "/repo/app", preferredBackend: "codex" };
      const local = { launchpad: { directoryKey, directoryKind: "directory" as const, directoryLabel: "app", directoryPath: "/repo/app",
        backend: "codex" as const, executionMode: "default" as const, prompt: "Investigate", model: "viewer-only", reasoningEffort: "high",
        fastMode: true, serviceTier: "priority", branchName: undefined, createdAt: 100, updatedAt: 100 },
        defaults: { backend: "codex" as const, executionMode: "default" as const } };
      const providerSettings = { claude: { model: "owner-saved", reasoningEffort: "high" } };
      const activeDefaults = { backend: "codex" as const, executionMode: "default" as const, model: "owner-model", reasoningEffort: "low",
        fastMode: false, serviceTier: undefined, acpRuntime: undefined };
      const defaults = { ...activeDefaults, providerSettings };
      // The owner's independent draft is not the viewer's source of defaults.
      const owner = { launchpad: { ...local.launchpad, model: "owner-draft-model" }, defaults };
      federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValue(owner);
      ensureDirectoryLaunchpad.mockResolvedValueOnce(local);
      updateDirectoryLaunchpad.mockImplementationOnce(async (update) => ({
        ...local, launchpad: { ...local.launchpad, ...update.patch, providerSettings },
      }));
      registerAppServerIpcHandlers();
      const ensure = handlers.get(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL)!;
      expect(await ensure({}, request)).toMatchObject({ launchpad: {
        model: "owner-model", reasoningEffort: "low", fastMode: false, serviceTier: undefined, prompt: "Investigate", providerSettings,
      } });
      expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(
        {
          directoryKey,
          patch: expect.objectContaining({
            model: "owner-model", reasoningEffort: "low", fastMode: false, serviceTier: undefined, acpRuntime: undefined,
          }),
        },
        expect.objectContaining({ owner: federationTarget, ownerProviderSettings: providerSettings, onlyIf: expect.any(Function) }),
      );
      const onlyIf = (updateDirectoryLaunchpad.mock.calls[0] as unknown as [unknown,
        { onlyIf: (current: object) => boolean }])[1].onlyIf;
      expect(onlyIf({ ...local.launchpad, settingsTouchedAt: 200 })).toBe(false);
      updateDirectoryLaunchpad.mockClear();
      ensureDirectoryLaunchpad.mockResolvedValueOnce({ ...local, launchpad: { ...local.launchpad, ...activeDefaults } });
      await ensure({}, request);
      expect(updateDirectoryLaunchpad).toHaveBeenCalledTimes(1);
      updateDirectoryLaunchpad.mockClear();
      ensureDirectoryLaunchpad.mockResolvedValueOnce({ ...local, launchpad: { ...local.launchpad, ...defaults } });
      await ensure({}, request);
      expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
      const touched = { ...local, launchpad: { ...local.launchpad, settingsTouchedAt: 200 } };
      ensureDirectoryLaunchpad.mockResolvedValueOnce(touched);
      expect(await ensure({}, request)).toMatchObject({ launchpad: { model: "viewer-only" } });
      expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
    },
  );

  it("budgets remote model seeding and unchanged draft reopens", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const { applyNavigationLaunchpadProviderSettingsPatch } = await import("@pwragent/shared/contracts/navigation");
    const { SqliteOverlayStore } = await import("../state/overlay-store-sqlite");
    const { StateDb } = await import("../state/state-db");
    const { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } = await import("../state/sqlite-write-metrics");
    const { expectSqliteWriteBudget } = await import("./fixtures/sqlite-write-budget");
    const { createTempStateDb, removeTempStateDbDir } = await import("./sqlite-test-utils");
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("remote-model-seed-");
    const db = StateDb.open(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    const launchpad = { directoryKey: "directory:/repo/app", directoryKind: "directory" as const,
      directoryLabel: "app", directoryPath: "/repo/app", backend: "codex" as const, executionMode: "default" as const,
      model: "owner-model", workMode: "local" as const, prompt: "Investigate", branchName: undefined, createdAt: 100, updatedAt: 100 };
    const providerSettings = { claude: { model: "owner-saved", reasoningEffort: "high" } };
    const defaults = { backend: "codex" as const, executionMode: "default" as const, model: "owner-model", providerSettings };
    const request = { directoryKey: launchpad.directoryKey, directoryKind: launchpad.directoryKind,
      directoryLabel: launchpad.directoryLabel, directoryPath: launchpad.directoryPath,
      federationTarget: { scope: "remote" as const, instanceId: "owner_one" } };
    try {
      await store.upsertDirectoryLaunchpad(launchpad);
      federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValue({ launchpad, defaults });
      ensureDirectoryLaunchpad.mockImplementation(async () => ({
        launchpad: (await store.getDirectoryLaunchpad({ directoryKey: launchpad.directoryKey }))! as typeof launchpad, defaults,
      }));
      updateDirectoryLaunchpad.mockImplementation(async (update, options?: { ownerProviderSettings?: typeof providerSettings }) => {
        const current = (await store.getDirectoryLaunchpad({ directoryKey: update.directoryKey }))!;
        const patched = applyNavigationLaunchpadProviderSettingsPatch(current, update.patch);
        return {
          launchpad: await store.upsertDirectoryLaunchpad({
            ...patched, providerSettings: { ...patched.providerSettings, ...options?.ownerProviderSettings },
          }) as typeof launchpad,
          defaults,
        };
      });
      registerAppServerIpcHandlers();
      const ensure = handlers.get(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL)!;
      const seeded = await measureSqliteWrites(() => ensure({}, request));
      expect(seeded.result).toMatchObject({ launchpad: { model: "owner-model", providerSettings } });
      expectSqliteWriteBudget({ scenario: "remote-launchpad-model-seed", writes: seeded.writes,
        note: "One owner provider settings correction: 1 commit; ~0.83 MB/day at 100 corrections/day. Unchanged reopens write zero.",
      });
      const reopened = await measureSqliteWrites(async () => {
        for (let index = 0; index < 100; index++) await ensure({}, request);
      });
      expectSqliteWriteBudget({ scenario: "remote-launchpad-model-unchanged", writes: reopened.writes,
        note: "100 unchanged remote model reconciliations: zero commits and 0 MB/day.",
      });
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
      vi.unstubAllEnvs();
    }
  });

  it("adopts the owner's sticky provider and settings for untouched remote drafts", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "owner_one" };
    const directoryKey = "workspace:/Users/fixture/.pwragent/projects";
    const draft = (
      backend: "claude" | "codex",
      extra: { settingsTouchedAt?: number; prompt?: string } = {},
    ) => ({
      launchpad: {
        directoryKey,
        directoryKind: "workspace",
        directoryLabel: "Workspaces",
        directoryPath: "/Users/fixture/.pwragent/projects",
        backend,
        executionMode: "auto",
        prompt: "",
        branchName: undefined,
        createdAt: 100,
        updatedAt: 100,
        ...extra,
      },
      defaults: { backend, executionMode: "auto" },
    });
    // A new top-level draft names no provider: the owner's sticky launchpad
    // state (Codex) is authoritative over this viewer's local default (Claude).
    const request = {
      federationTarget,
      directoryKey,
      directoryKind: "workspace",
      directoryLabel: "Workspaces",
      directoryPath: "/Users/fixture/.pwragent/projects",
    };
    const ownerEnsure = federationMock.remoteBackend.ensureDirectoryLaunchpad;
    const ownerBackends = federationMock.remoteBackend.listBackends;
    registerAppServerIpcHandlers();
    const ensure = handlers.get(NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL)!;

    // Untouched viewer draft holding viewer-local Claude adopts the owner's
    // sticky Codex without an extra listBackends round-trip.
    ownerEnsure.mockResolvedValueOnce(draft("codex"));
    ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("claude"));
    const switched = await ensure({}, request);
    expect(ownerEnsure).toHaveBeenCalledTimes(1);
    expect(ownerBackends).not.toHaveBeenCalled();
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(
      {
        directoryKey,
        patch: expect.objectContaining({ backend: "codex" }),
      },
      expect.objectContaining({ skipFilesystemInspection: true }),
    );
    expect(switched).toMatchObject({
      launchpad: { backend: "codex", federationTarget },
    });
    // Nothing was preferred, so nothing fell back from a preference.
    expect(switched).not.toHaveProperty("preferredBackendFallback");
    // The switch waits for no operator pick made while the owner answered.
    const onlyIf = (updateDirectoryLaunchpad.mock.calls[0] as unknown as [
      unknown,
      { onlyIf: (current: object) => boolean },
    ])[1].onlyIf;
    expect(onlyIf(draft("claude").launchpad)).toBe(true);
    expect(onlyIf(draft("claude", { settingsTouchedAt: 60 }).launchpad)).toBe(false);

    // When the viewer already matches the owner's sticky settings, no write runs.
    ownerEnsure.mockReset();
    ownerBackends.mockReset();
    updateDirectoryLaunchpad.mockClear();
    ownerEnsure.mockResolvedValueOnce(draft("codex"));
    ensureDirectoryLaunchpad.mockResolvedValueOnce(draft("codex"));
    await ensure({}, request);
    expect(ownerBackends).not.toHaveBeenCalled();
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();

    // Settings the operator picked in an active viewer draft are theirs to keep.
    ownerEnsure.mockReset();
    ownerEnsure.mockResolvedValueOnce(draft("codex"));
    ensureDirectoryLaunchpad.mockResolvedValueOnce(
      draft("claude", { settingsTouchedAt: 50, prompt: "viewer wip" }),
    );
    await expect(ensure({}, request)).resolves.toMatchObject({
      launchpad: { backend: "claude", prompt: "viewer wip" },
    });
    expect(ownerBackends).not.toHaveBeenCalled();
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("stores a peer's draft edits under that peer, whichever window sends them", async () => {
    const {
      NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL,
      NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL,
    } = await import("../../shared/ipc");
    const directoryKey = "directory:/Users/fixture/src/app";
    const pinnedPeer = { scope: "remote" as const, instanceId: "owner_one" };
    registerAppServerIpcHandlers();
    const update = handlers.get(NAVIGATION_UPDATE_DIRECTORY_LAUNCHPAD_CHANNEL)!;
    const reset = handlers.get(NAVIGATION_RESET_DIRECTORY_LAUNCHPAD_CHANNEL)!;
    const remoteWindow = { sender: { id: 999 } };

    // This machine's own draft.
    await update({}, { directoryKey, patch: { prompt: "local" } });
    await reset({}, { directoryKey });
    // A pinned peer's draft in the main window names its peer.
    await update({}, { federationTarget: pinnedPeer, directoryKey, patch: { prompt: "pinned" } });
    await reset({}, { federationTarget: pinnedPeer, directoryKey, preserveEnvironment: true });
    // A remote window's drafts are its peer's, never this machine's.
    await update(remoteWindow, { directoryKey, patch: { prompt: "remote" } });
    await reset(remoteWindow, { federationTarget: { scope: "local" }, directoryKey });
    // A draft it moved to another peer with the Machine chip stays that peer's.
    await update(remoteWindow, { federationTarget: pinnedPeer, directoryKey, patch: { prompt: "moved" } });
    await reset(remoteWindow, { federationTarget: pinnedPeer, directoryKey });

    const windowOwner = { scope: "remote", instanceId: "window_owner" };
    const owners = [{ owner: undefined }, { owner: pinnedPeer }, { owner: windowOwner }, { owner: pinnedPeer }];
    expect(updateDirectoryLaunchpad.mock.calls.map((call) => (call as unknown[])[1])).toEqual(owners);
    expect(resetDirectoryLaunchpad.mock.calls.map((call) => (call as unknown[])[1])).toEqual(owners);
    // The owner's key reaches the registry unchanged; it picks the row.
    expect(updateDirectoryLaunchpad.mock.calls.map(([request]) => request.directoryKey))
      .toEqual([directoryKey, directoryKey, directoryKey, directoryKey]);
  });

  it("falls back to owner snapshot metadata when the peer lacks launchpad metadata RPC support", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "older_owner",
    };
    const ownerGitStatus = {
      currentBranch: "owner/main",
      branches: ["owner/main", "owner/release"],
      syncState: "in-sync" as const,
    };
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValueOnce(
      false,
    );
    ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey: "directory:/repo/app",
        directoryKind: "directory",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        backend: "codex",
        executionMode: "default",
        prompt: "viewer draft",
        branchName: "viewer/local-only",
        createdAt: 1000,
        updatedAt: 1000,
      },
      defaults: {
        backend: "codex",
        executionMode: "default",
      },
    });

    registerAppServerIpcHandlers();
    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      federationTarget,
      directoryKey: "directory:/repo/app",
      directoryKind: "directory",
      directoryLabel: "Owner app",
      directoryPath: "/owner/repo/app",
      gitStatus: ownerGitStatus,
      currentBranch: "owner/main",
    });

    expect(
      federationMock.remoteBackend.ensureDirectoryLaunchpad,
    ).not.toHaveBeenCalled();
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryLabel: "Owner app",
        directoryPath: "/owner/repo/app",
        currentBranch: undefined,
      }),
      // A viewer's draft takes neither this machine's filesystem metadata
      // nor its MCP defaults: connection ids are per machine. It is stored
      // under its owner, apart from this machine's draft for the same key.
      {
        skipFilesystemInspection: true,
        skipMcpConnectionDefaults: true,
        owner: federationTarget,
      },
    );
    expect(response).toEqual(
      expect.objectContaining({
        gitStatus: ownerGitStatus,
        launchpad: expect.objectContaining({
          directoryLabel: "Owner app",
          directoryPath: "/owner/repo/app",
          prompt: "viewer draft",
          branchName: "owner/main",
        }),
      }),
    );
  });

  it("preserves owner remote-tracking worktree base branches", async () => {
    const { NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner_one",
    };
    const ownerGitStatus = {
      currentBranch: "main",
      branches: ["main", "release"],
      baseBranches: ["main", "release", "origin/release"],
      baseBranchDetails: [
        { name: "origin/release", lastCommitAt: 200 },
      ],
    };
    federationMock.remoteBackend.ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey: "directory:/repo/app",
        directoryKind: "directory",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        backend: "codex",
        executionMode: "default",
        prompt: "",
        branchName: "main",
        createdAt: 100,
        updatedAt: 100,
      },
      defaults: {
        backend: "codex",
        executionMode: "default",
      },
      gitStatus: ownerGitStatus,
    });
    ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey: "directory:/repo/app",
        directoryKind: "directory",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        backend: "codex",
        executionMode: "default",
        prompt: "viewer draft",
        branchName: "origin/release",
        createdAt: 1000,
        updatedAt: 1000,
      },
      defaults: {
        backend: "codex",
        executionMode: "default",
      },
    });

    registerAppServerIpcHandlers();
    const response = await handlers.get(
      NAVIGATION_ENSURE_DIRECTORY_LAUNCHPAD_CHANNEL,
    )?.({}, {
      federationTarget,
      directoryKey: "directory:/repo/app",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      gitStatus: ownerGitStatus,
    });

    expect(response).toEqual(
      expect.objectContaining({
        launchpad: expect.objectContaining({
          branchName: "origin/release",
        }),
      }),
    );
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("routes remote recent file reads and writes to the owning instance", async () => {
    const {
      NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL,
      NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL,
    } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner_one",
    };
    federationMock.remoteBackend.listRecentFileReferences.mockResolvedValueOnce({
      files: [{ label: "owner.md", path: "/owner/notes/owner.md" }],
    });
    federationMock.remoteBackend.recordRecentFileReferences.mockResolvedValueOnce(
      undefined,
    );
    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_LIST_RECENT_FILE_REFERENCES_CHANNEL,
    )?.({}, { federationTarget });
    await handlers.get(
      NAVIGATION_RECORD_RECENT_FILE_REFERENCES_CHANNEL,
    )?.({}, {
      federationTarget,
      paths: ["/owner/notes/owner.md"],
    });

    expect(response).toEqual({
      files: [{ label: "owner.md", path: "/owner/notes/owner.md" }],
    });
    expect(
      federationMock.remoteBackend.recordRecentFileReferences,
    ).toHaveBeenCalledWith({ paths: ["/owner/notes/owner.md"] });
  });

  it("never opens native filesystem pickers for a federation window", async () => {
    const {
      NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL,
      NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL,
      NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL,
      NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL,
    } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    const event = { sender: { id: 999 } };

    await expect(
      handlers.get(NAVIGATION_PICK_DIRECTORY_FROM_DISK_CHANNEL)?.(event),
    ).resolves.toEqual({ canceled: true });
    await expect(
      handlers.get(NAVIGATION_PICK_FILE_FROM_DISK_CHANNEL)?.(event),
    ).resolves.toEqual({ canceled: true });
    await expect(
      handlers.get(NAVIGATION_PICK_REFERENCE_FROM_DISK_CHANNEL)?.(event),
    ).resolves.toEqual({ canceled: true });
    await expect(
      handlers.get(NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL)?.(
        event,
        { path: "/viewer/project" },
      ),
    ).rejects.toThrow(
      "Remote windows cannot register directories from the viewing instance.",
    );
    expect(registerDirectoryFromDiskService).not.toHaveBeenCalled();
  });

  it("broadcasts mention-source changes after directory registration", async () => {
    const {
      NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
      NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL,
    } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();

    await handlers.get(NAVIGATION_REGISTER_DIRECTORY_FROM_DISK_CHANNEL)?.(
      { sender: { id: 1 } },
      { path: "/repo/new-project" },
    );

    expect(prAutoDispatchBudgetStatusSend).toHaveBeenCalledWith(
      NAVIGATION_MENTION_SOURCES_CHANGED_EVENT_CHANNEL,
    );
  });

  it("attaches directories with path-shaped linked directory ids", async () => {
    const { NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL } = await import("../../shared/ipc");
    const directoryPath = path.resolve("/repo/app");
    const directoryPathId = directoryPath.replace(/\\/g, "/");

    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_ATTACH_DIRECTORY_TO_THREAD_CHANNEL)?.(
      {},
      {
        backend: "codex",
        threadId: "thread-1",
        path: "/repo/app",
      },
    );

    expect(addLinkedDirectory).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      directory: {
        id: directoryPathId,
        kind: "local",
        label: path.basename(directoryPath),
        path: directoryPathId,
      },
    });
    expect(withThreadWorkspaceMutation).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1" }, expect.any(Function), ["/repo/app"]);
    expect(withThreadWorkspaceMutation.mock.invocationCallOrder[0]).toBeLessThan(registerDirectoryFromDiskService.mock.invocationCallOrder[0]!);
    expect(response).toEqual({
      ok: true,
      backend: "codex",
      threadId: "thread-1",
      directory: {
        id: directoryPathId,
        kind: "local",
        label: path.basename(directoryPath),
        path: directoryPathId,
      },
    });
  });

  it("forwards remote directory detachment without reading or writing viewer overlays", async () => {
    const { NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "owner-one" };
    const ownerRequest = { backend: "codex" as const, threadId: "source-thread",
      directory: { id: "/owner/PwrGit", kind: "local" as const, label: "PwrGit", path: "/owner/PwrGit" } };
    const expected = { ok: true, backend: "codex", threadId: "source-thread", directories: [] };
    federationMock.remoteBackend.detachDirectoryFromThread.mockResolvedValueOnce(expected);
    registerAppServerIpcHandlers();

    const response = await handlers.get(NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL)?.(
      { sender: { id: 999 } }, { ...ownerRequest, federationTarget },
    );

    expect(response).toEqual(expected);
    expect(federationMock.remoteBackend.detachDirectoryFromThread).toHaveBeenCalledWith(ownerRequest);
    expect(getThreadOverlayState).not.toHaveBeenCalled();
    expect(removeLinkedDirectory).not.toHaveBeenCalled();
  });

  it("requires an owner target for directory detachment from a federation window", async () => {
    const { NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL } = await import("../../shared/ipc");
    registerAppServerIpcHandlers();
    await expect(handlers.get(NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL)?.(
      { sender: { id: 999 } }, { backend: "codex", threadId: "thread-1",
        directory: { id: "/repo/extra", kind: "local", label: "extra", path: "/repo/extra" } },
    )).rejects.toThrow("Remote directory detachments must target the owning instance.");
    expect(getThreadOverlayState).not.toHaveBeenCalled();
    expect(removeLinkedDirectory).not.toHaveBeenCalled();
  });

  it("detaches a secondary directory while preserving the primary linked directory", async () => {
    const { NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL } =
      await import("../../shared/ipc");
    const primaryDirectory = {
      id: "/repo/pwragent",
      kind: "worktree" as const,
      label: "PwrAgent",
      path: "/repo/pwragent",
      worktreePath: "/repo/pwragent-wt",
    };
    const secondaryDirectory = {
      id: "/repo/agent-kit",
      kind: "local" as const,
      label: "agent-kit",
      path: "/repo/agent-kit",
    };
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [primaryDirectory, secondaryDirectory],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [secondaryDirectory],
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL,
    )?.(
      {},
      {
        backend: "codex",
        threadId: "thread-1",
        directory: secondaryDirectory,
      },
    );

    expect(removeLinkedDirectory).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      directory: secondaryDirectory,
    });
    expect(response).toEqual({
      ok: true,
      backend: "codex",
      threadId: "thread-1",
      directories: [],
    });
  });

  async function expectDetachInProviderPartition(threadId: string, archived: boolean, archivedAt?: number) {
    const { NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL } = await import("../../shared/ipc");
    const primary = { id: "/repo/primary", kind: "local" as const, label: "Primary", path: "/repo/primary" };
    const secondary = { id: "/repo/secondary", kind: "local" as const, label: "Secondary", path: "/repo/secondary" };
    const thread: AppServerThreadSummary = {
      id: threadId, title: "Thread with attachments", titleSource: "explicit", source: "codex",
      projectKey: primary.path, linkedDirectories: [primary], archivedAt,
    };
    getThreadOverlayState.mockResolvedValue({
      backend: "codex", threadId, executionMode: "default", extraLinkedDirectories: [primary, secondary],
    });
    await listThreads.withImplementation(
      async (request) => ((request?.archived === true) === archived ? [thread] : []) as never,
      async () => {
        const response = await handlers.get(NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL)?.(
          {}, { backend: "codex", threadId, directory: secondary },
        );
        expect(response).toMatchObject({ ok: true, threadId });
        expect(removeLinkedDirectory).toHaveBeenLastCalledWith({ backend: "codex", threadId, directory: secondary });
      },
    );
  }

  it("detaches a secondary directory from an archived thread without an archive timestamp", async () => {
    registerAppServerIpcHandlers();
    await expectDetachInProviderPartition("thread-archived", true);
  });

  it.each([false, true].flatMap(archived => [false, true].map(stamped => ({ archived, stamped }))))(
    "detaches a secondary directory (archived=$archived, timestamp=$stamped)",
    async ({ archived, stamped }) => {
      registerAppServerIpcHandlers();
      await expectDetachInProviderPartition("a4d45678-1234-4234-8234-123456789abc", archived, archived && stamped ? 500 : undefined);
    },
  );

  it("rejects detaching the last linked directory", async () => {
    const { NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL } =
      await import("../../shared/ipc");
    const onlyDirectory = {
      id: "/repo/agent-kit",
      kind: "local" as const,
      label: "agent-kit",
      path: "/repo/agent-kit",
    };
    listThreads.mockResolvedValueOnce([
      {
        id: "thread-1",
        title: "Thread one",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [onlyDirectory],
        updatedAt: 2000,
      },
    ] as never);
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [onlyDirectory],
    });

    registerAppServerIpcHandlers();

    const response = await handlers.get(
      NAVIGATION_DETACH_DIRECTORY_FROM_THREAD_CHANNEL,
    )?.(
      {},
      {
        backend: "codex",
        threadId: "thread-1",
        directory: onlyDirectory,
      },
    );

    expect(removeLinkedDirectory).not.toHaveBeenCalled();
    expect(response).toEqual({
      ok: false,
      backend: "codex",
      threadId: "thread-1",
      reason: "last-directory",
      message: "Cannot detach the last linked directory from a thread.",
    });
  });
});
