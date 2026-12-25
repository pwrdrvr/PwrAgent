import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import { describe, expect, it, vi } from "vitest";
import { findPreferredReviewWorkspaceCwd } from "@pwragent/shared/review-branches";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadSummary,
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { CreateScheduledThreadActionRequest } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { NavigationSnapshot, ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { MessagingController } from "../messaging/core/messaging-controller";
import { SqliteMessagingStore } from "../state/messaging-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { bundledSkillRootAliases } from "../agent-tools/bundled-skill-root";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { FederationBackendOperations } from "../federation/federation-backend-bridge";
import { readThreadForPeer } from "../federation/federation-owner-thread-reads";
import {
  DesktopMessagingBackendBridge,
  type DesktopMessagingFederationBridge,
} from "../messaging/desktop-backend-bridge";
import {
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
} from "../shell/transcript-image-protocol";

const {
  getThreadOverlayState,
  readDirectoryGitStatusCache,
  readNavigationQueryIndex,
  reconcileNavigationSnapshot,
} = vi.hoisted(() => ({
  getThreadOverlayState: vi.fn(
    async (): Promise<ThreadOverlayState | undefined> => undefined,
  ),
  readDirectoryGitStatusCache: vi.fn(async () => ({})),
  readNavigationQueryIndex: vi.fn((params: { threads: AppServerThreadSummary[] }) => ({
    threads: params.threads.map(({ id, source, title, titleSource, linkedDirectories, updatedAt }) => ({
      id, source, title, titleSource, linkedDirectories, updatedAt, inbox: { inInbox: false },
    })),
    directories: [],
  })),
  reconcileNavigationSnapshot: vi.fn(async (params: {
    backend: NavigationSnapshot["backend"];
    fetchedAt: number;
    threads: AppServerThreadSummary[];
  }): Promise<NavigationSnapshot> => ({
    backend: params.backend,
    fetchedAt: params.fetchedAt,
    unchanged: false,
    threads: params.threads.map((thread) => ({
      ...thread,
      inbox: { inInbox: false },
    })),
    inboxThreadKeys: [],
    directories: [],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  })),
}));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    getThreadOverlayState,
    readDirectoryGitStatusCache,
    readNavigationQueryIndex,
    reconcileNavigationSnapshot,
  }),
}));

const { hydrateLaunchpadCodexEnvironmentOptions } = vi.hoisted(() => ({
  hydrateLaunchpadCodexEnvironmentOptions: vi.fn(
    async (launchpad: { directoryPath: string }) => ({
      ...launchpad,
      codexEnvironmentOptions: [
        {
          id: "env-default",
          name: "Default",
          sourcePath: "/repos/PwrAgnt/.codex/environments.toml",
          actions: [],
        },
      ],
    }),
  ),
}));

vi.mock("../app-server/codex-environment-config", () => ({
  hydrateLaunchpadCodexEnvironmentOptions,
}));

describe("DesktopMessagingBackendBridge", () => {
  it.each([false, true])("routes shared queue reads and hash-checked cancellation to the owner (remote=%s)", async (remote) => {
    const content = { queueEntryId: "entry", contentHash: "current-hash", input: [{ type: "text", text: "current owner input" }] };
    const readQueuedTurn = vi.fn(async () => content);
    const cancelQueuedTurn = vi.fn(async () => ({ queueEntryId: "entry", cancelled: false, disposition: "already_admitted" as const }));
    const cancelQueuedTurnWithDisposition = vi.fn(() => ({ queueEntryId: "entry", cancelled: false, disposition: "already_admitted" as const }));
    const registry = { readQueuedTurn, cancelQueuedTurnWithDisposition } as unknown as DesktopBackendRegistry;
    const federation = { connectedPeerTargets: () => [], remoteBackend: () => ({ readQueuedTurn, cancelQueuedTurn }) } as unknown as DesktopMessagingFederationBridge;
    const bridge = new DesktopMessagingBackendBridge(registry, federation);
    const federationTarget = remote ? { scope: "remote" as const, instanceId: "owner" } : undefined;
    expect(bridge.ownsTurnQueue).toBe(true);
    await expect(bridge.readQueuedTurn({ backend: "codex", threadId: "thread", queueEntryId: "entry", federationTarget })).resolves.toEqual(content);
    await expect(bridge.cancelQueuedTurn({ queueEntryId: "entry", expectedContentHash: "current-hash", federationTarget }))
      .resolves.toMatchObject({ cancelled: false, disposition: "already_admitted" });
    if (remote) {
      expect(cancelQueuedTurn).toHaveBeenCalledWith({ queueEntryId: "entry", expectedContentHash: "current-hash" });
      expect(cancelQueuedTurnWithDisposition).not.toHaveBeenCalled();
    } else {
      expect(cancelQueuedTurnWithDisposition).toHaveBeenCalledWith("entry", "Cancelled from messaging.", "current-hash");
      expect(cancelQueuedTurn).not.toHaveBeenCalled();
    }
  });

  it("pairs only a local skill listing with this machine's bundled skill root", async () => {
    const data = [{ cwd: "/repo", skills: [] }];
    const registry = { listSkills: vi.fn(async () => ({ data })) } as unknown as DesktopBackendRegistry;
    // A peer that sends a root anyway: its paths are on its own machine.
    const peerListSkills = vi.fn(async () => ({ data, bundledSkillRoots: ["/peer/skills/bundled"] }));
    const federation = {
      connectedPeerTargets: () => [],
      remoteBackend: () => ({ listSkills: peerListSkills }),
    } as unknown as DesktopMessagingFederationBridge;
    const bridge = new DesktopMessagingBackendBridge(registry, federation);

    await expect(bridge.listSkills({ backend: "codex" })).resolves.toEqual({
      data,
      bundledSkillRoots: bundledSkillRootAliases(),
    });
    await expect(
      bridge.listSkills({ backend: "codex", federationTarget: { scope: "remote", instanceId: "peer" } }),
    ).resolves.toEqual({ data });
  });

  it("continues a local Claude thread through the registry and rejects remote recovery", async () => {
    const recover = vi.fn(async (request: { threadId: string }) => request);
    const bridge = new DesktopMessagingBackendBridge({ continueClaudeThreadInNewSession: recover } as unknown as DesktopBackendRegistry);
    await expect(bridge.continueClaudeThreadInNewSession({ threadId: "claude-thread" })).resolves.toEqual({ threadId: "claude-thread" });
    expect(recover).toHaveBeenCalledWith({ threadId: "claude-thread" });
    recover.mockClear();
    await expect(bridge.continueClaudeThreadInNewSession({
      threadId: "claude-thread", federationTarget: { scope: "remote", instanceId: "peer" },
    })).rejects.toThrow("owning instance");
    expect(recover).not.toHaveBeenCalled();
  });

  it("publishes local and fast-peer navigation before a slow peer and shares one deadline", async () => {
    const registry = {
      listThreads: vi.fn(async () => []),
      canonicalizeNavigationThreadPullRequests: vi.fn(async (threads) => threads),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(async (threads) => threads),
      refreshThreadGitWorkingStates: vi.fn(async () => undefined),
      rememberCompleteNavigationSnapshot: vi.fn(),
      readDirectoryStatuses: vi.fn(async () => ({})),
    } as unknown as DesktopBackendRegistry;
    const remoteSnapshot: NavigationSnapshot = {
      backend: "all", fetchedAt: 1, unchanged: false, threads: [],
      directories: [], inboxThreadKeys: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    let finishSlow!: (snapshot: NavigationSnapshot) => void;
    const slow = new Promise<NavigationSnapshot>((resolve) => { finishSlow = resolve; });
    let finishMiddle!: (snapshot: NavigationSnapshot) => void;
    const middle = new Promise<NavigationSnapshot>((resolve) => { finishMiddle = resolve; });
    const remoteNavigationSnapshot = vi.fn(async (target: { instanceId: string }) =>
      target.instanceId === "slow" ? await slow
        : target.instanceId === "middle" ? await middle : remoteSnapshot);
    const bridge = new DesktopMessagingBackendBridge(registry, {
      connectedPeerTargets: () => ["fast", "middle", "slow"].map((instanceId) => ({
        target: { scope: "remote", instanceId }, label: instanceId, capabilities: ["messaging_route"],
      })),
      remoteNavigationSnapshot,
    } as unknown as DesktopMessagingFederationBridge);
    const progress: NavigationSnapshot[] = [];
    let settled = false;
    const pending = bridge.getNavigationSnapshot({}, { onProgress: async (snapshot) => { progress.push(snapshot); } })
      .then((snapshot) => { settled = true; return snapshot; });
    await vi.waitFor(() => expect(progress.at(-1)?.federationRefresh?.pendingPeers).toBe(2));
    expect(progress[0]?.federationRefresh?.pendingPeers).toBe(3);
    expect(settled).toBe(false);
    const calls = remoteNavigationSnapshot.mock.calls as unknown as Array<[unknown, unknown, unknown, { deadlineAt: number }]>;
    expect(calls[0]![3].deadlineAt).toBe(calls[1]![3].deadlineAt);
    finishMiddle(remoteSnapshot);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(progress).toHaveLength(2);
    finishSlow(remoteSnapshot);
    await pending;
    expect(progress).toHaveLength(3);
    expect(progress.at(-1)?.federationRefresh).toEqual({ pendingPeers: 0, failedPeers: 0 });
  });

  it.each(["acp:antigravity", "claude"] as const)("dispatches an ordinary Telegram reply using the authoritative %s access", async (backend) => {
    const db = openInMemoryStateDb();
    const store = new SqliteMessagingStore(db);
    const thread = { id: "fixture-session", source: backend,
      title: "Fixture", linkedDirectories: [], executionMode: "full-access" as const };
    const submitTurn = vi.fn(async () => ({ status: "started", entry: { id: "fixture-entry", backend: thread.source, threadId: thread.id }, turnId: "fixture-turn" }));
    const registry = {
      getCachedThreadSummary: () => thread,
      getActiveTurnForThread: () => undefined,
      getPendingRequestForThread: () => undefined,
      isThreadTurnOccupied: () => false,
      getQueuedExecutionModeForThread: () => undefined,
      getQueuedTurnsForThread: () => [],
      submitTurn,
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);
    const channel = { channel: "telegram" as const, conversation: { id: "-1001", kind: "topic" as const, parentId: "-1000" } };
    const controller = new MessagingController({
      adapter: { capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE, deliver: async () => ({ channel: "telegram", deliveredAt: 1000, outcome: "presented" }) },
      backend: bridge, store, authorizedActorIds: ["42"], inputDebounceMs: 0,
      fullAccessControls: { allowThreadResume: true, allowEscalation: false, warningPolicy: "dismissable" },
    });
    try {
      // attach-existing preserves the session and creates a binding with no mode preference.
      await store.upsertBinding({ id: "fixture-binding", backend: thread.source, threadId: thread.id,
        channel, authorizedActorIds: ["42"], createdAt: 1000, updatedAt: 1000 });
      getThreadOverlayState.mockResolvedValue({ backend: thread.source, threadId: thread.id, executionMode: "default", extraLinkedDirectories: [] });
      await controller.handleInboundEvent({ id: "fixture-message", kind: "text", channel,
        actor: { platformUserId: "42" }, receivedAt: 1000, text: "Fixture reply" });
      expect(submitTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        backend: thread.source, threadId: thread.id, executionMode: backend === "claude" ? "default" : "full-access",
      }));
      expect((await store.getBinding("fixture-binding"))?.preferences?.executionMode).toBeUndefined();
    } finally {
      controller.dispose();
      db.close();
      getThreadOverlayState.mockResolvedValue(undefined);
    }
  });

  // The applied owner mode, not stale overlay metadata, controls process-backed
  // providers. This must agree with registry resolveThread/selected detail.
  it.each(["acp:antigravity", "acp:grok"] as const)(
    "preserves %s applied access across stale overlays and mode changes", async (backend) => {
      let executionMode: "default" | "full-access" = "full-access";
      const registry = {
        getCachedThreadSummary: () => ({
          id: "thread-1", source: backend, title: "Fixture", linkedDirectories: [], executionMode,
        }),
        getActiveTurnForThread: () => undefined,
        getPendingRequestForThread: () => undefined,
        isThreadTurnOccupied: () => false,
        getQueuedExecutionModeForThread: () => undefined,
        getQueuedTurnsForThread: () => [],
      } as unknown as DesktopBackendRegistry;
      const bridge = new DesktopMessagingBackendBridge(registry);
      for (const mode of ["full-access", "default", "full-access"] as const) {
        executionMode = mode;
        getThreadOverlayState.mockResolvedValueOnce({
          backend, threadId: "thread-1", executionMode: mode === "default" ? "full-access" : "default", extraLinkedDirectories: [],
        });
        const state = await bridge.getThreadAdmissionState({ backend, threadId: "thread-1" });
        expect(state.thread?.executionMode).toBe(mode);
      }
    },
  );

  it.each(["default", "full-access"] as const)(
    "reads the applied %s mode after an asynchronous overlay read settles", async (nextMode) => {
      let executionMode = nextMode === "default" ? "full-access" as const : "default" as const;
      const registry = {
        getCachedThreadSummary: () => ({
          id: "thread-race", source: "acp:antigravity", title: "Fixture", linkedDirectories: [], executionMode,
        }),
        getActiveTurnForThread: () => undefined,
        getPendingRequestForThread: () => undefined,
        isThreadTurnOccupied: () => false,
        getQueuedExecutionModeForThread: () => undefined,
        getQueuedTurnsForThread: () => [],
      } as unknown as DesktopBackendRegistry;
      getThreadOverlayState.mockImplementationOnce(async () => {
        await Promise.resolve();
        executionMode = nextMode;
        return { backend: "acp:antigravity", threadId: "thread-race", extraLinkedDirectories: [] };
      });
      const state = await new DesktopMessagingBackendBridge(registry).getThreadAdmissionState({
        backend: "acp:antigravity", threadId: "thread-race",
      });
      expect(state.thread?.executionMode).toBe(nextMode);
    },
  );

  it("resolves admission state from one thread cache and overlay only", async () => {
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
      extraLinkedDirectories: [],
      fastMode: true,
      handoffOrigin: {
        sourceBackend: "codex",
        sourceThreadId: "parent-1",
        seedMode: "clean",
        groupingMode: "none",
        createdAt: 1_000,
        workspace: {
          mode: "same",
          cwd: "/repos/PwrAgnt",
          git: {
            kind: "git_local",
            worktreeCreationAvailable: true,
          },
        },
      },
      model: "gpt-5.5",
    });
    const getCachedThreadSummary = vi.fn(() => ({
      id: "thread-1",
      title: "Cached thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      executionMode: "full-access" as const,
      threadStatus: "idle" as const,
    }));
    const listThreads = vi.fn(async () => []);
    const readDirectoryStatuses = vi.fn(async () => ({}));
    const pendingRequest = {
      method: "item/tool/requestUserInput" as const,
      params: {
        threadId: "thread-1",
        turnId: "turn-live",
        requestId: "question-1",
        questions: [],
      },
    };
    const getPendingRequestForThread = vi.fn(() => pendingRequest);
    const registry = {
      getActiveTurnForThread: vi.fn(() => ({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-live",
      })),
      getCachedThreadSummary,
      getPendingRequestForThread,
      isThreadTurnOccupied: vi.fn(() => true),
      getQueuedExecutionModeForThread: vi.fn(() => ({ mode: "full-access", queuedAt: 2_000 })),
      getQueuedTurnsForThread: vi.fn(() => [
          {
            queueEntryId: "queue-1",
            origin: "messaging",
            displayText: "queued reply",
            createdAt: 2_100,
            position: 0,
          },
      ]),
      listThreads,
      readDirectoryStatuses,
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const state = await bridge.getThreadAdmissionState({
      backend: "codex",
      threadId: "thread-1",
    });

    expect(state).toMatchObject({
      activeTurn: { turnId: "turn-live" },
      pendingRequest,
      threadStatus: "active",
      thread: {
        executionMode: "default",
        fastMode: true,
        handoffOrigin: { sourceThreadId: "parent-1" },
        model: "gpt-5.5",
        queuedExecutionMode: "full-access",
        queuedTurns: [{ queueEntryId: "queue-1" }],
        title: "Cached thread",
      },
    });
    expect(getCachedThreadSummary).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(getPendingRequestForThread).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(listThreads).not.toHaveBeenCalled();
    expect(readDirectoryStatuses).not.toHaveBeenCalled();
  });

  it("preserves overlay branch metadata when the thread summary cache is cold", async () => {
    getThreadOverlayState.mockResolvedValueOnce({
      backend: "codex",
      threadId: "thread-cold",
      extraLinkedDirectories: [
        {
          id: "directory:/repos/PwrAgnt",
          kind: "local",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
        },
      ],
      gitBranch: "feature/cache-owner",
      observedGitBranch: "feature/cache-owner-observed",
    });
    const registry = {
      getActiveTurnForThread: vi.fn(() => undefined),
      getPendingRequestForThread: vi.fn(() => undefined),
      getCachedThreadSummary: vi.fn(() => undefined),
      getQueuedExecutionModeForThread: vi.fn(() => undefined),
      getQueuedTurnsForThread: vi.fn(() => []),
      isThreadTurnOccupied: vi.fn(() => false),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    await expect(bridge.getThreadAdmissionState({
      backend: "codex",
      threadId: "thread-cold",
    })).resolves.toMatchObject({
      thread: {
        gitBranch: "feature/cache-owner",
        observedGitBranch: "feature/cache-owner-observed",
        linkedDirectories: [
          expect.objectContaining({ path: "/repos/PwrAgnt" }),
        ],
      },
      threadStatus: "idle",
    });
  });

  it("serves cached directory status without awaiting a fleet refresh", async () => {
    const cachedGitStatus = {
      currentBranch: "main",
      syncState: "in-sync" as const,
    };
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repos/PwrAgnt",
          kind: "directory",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    readDirectoryGitStatusCache.mockResolvedValueOnce({
      "directory:/repos/PwrAgnt": {
        directoryKey: "directory:/repos/PwrAgnt",
        directoryPath: "/repos/PwrAgnt",
        fetchedAt: Date.now(),
        gitStatus: cachedGitStatus,
      },
    });
    const readDirectoryStatuses = vi.fn(async () => ({}));
    const refreshDirectoryGitStatuses = vi.fn(async () => ({ scheduledCount: 0 }));
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      listThreads: vi.fn(async () => []),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      readDirectoryStatuses,
      refreshDirectoryGitStatuses,
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const snapshot = await bridge.getNavigationSnapshot({});

    expect(snapshot.directories[0]?.gitStatus).toEqual(cachedGitStatus);
    expect(readDirectoryStatuses).not.toHaveBeenCalled();
  });

  it("reads messaging bindings once for the whole bridge snapshot", async () => {
    const messagingStoreModule = await import("../messaging/desktop-messaging-store");
    const thread = (id: string): AppServerThreadSummary => ({
      id, title: id, titleSource: "explicit", source: "codex", linkedDirectories: [], updatedAt: 1,
    });
    const store = {
      findActiveBindings: vi.fn(async () => [
        {
          id: "binding-beta", backend: "codex", threadId: "thread-beta", authorizedActorIds: [],
          createdAt: 1, updatedAt: 1,
          channel: { channel: "telegram", conversation: { kind: "topic", id: "topic-beta", title: "Beta" } },
        },
      ]),
      findActiveBindingsForThread: vi.fn(async () => []),
    };
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      listThreads: vi.fn(async () => [thread("thread-alpha"), thread("thread-beta")]),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      readDirectoryStatuses: vi.fn(async () => ({})),
      refreshDirectoryGitStatuses: vi.fn(async () => ({ scheduledCount: 0 })),
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    messagingStoreModule.setDesktopMessagingStoreForTests(
      store as unknown as Parameters<typeof messagingStoreModule.setDesktopMessagingStoreForTests>[0],
    );
    try {
      await new DesktopMessagingBackendBridge(registry).getNavigationSnapshot({});

      expect(store.findActiveBindings).toHaveBeenCalledTimes(1);
      expect(store.findActiveBindingsForThread).not.toHaveBeenCalled();
      expect(reconcileNavigationSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({
        messagingBindingsByThreadKey: {
          "codex:thread-beta": [expect.objectContaining({ bindingId: "binding-beta", conversationTitle: "Beta" })],
        },
      }));
    } finally {
      messagingStoreModule.resetDesktopMessagingStoreForTests();
    }
  });

  it("shares bounded owner queries for navigation search without queue or binding hydration", async () => {
    const listedThreads: AppServerThreadSummary[] = [
      {
        id: "thread-alpha",
        title: "Alpha federation work",
        summary: "large provider preview".repeat(100_000),
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 2_000,
      },
      {
        id: "thread-beta",
        title: "Beta federation work",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        updatedAt: 1_000,
      },
    ];
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      listThreads: vi.fn(async () => listedThreads),
      withNavigationPrimaryGitRepositories: (threads: NavigationSnapshot["threads"]) => threads,
      hydrateThreadGitWorkingStates: vi.fn(async (threads) => threads),
      withNavigationSubAgentActivity: vi.fn((threads: NavigationSnapshot["threads"]) => threads),
      getNavigationInputRequestThreadKeys: vi.fn(() => new Set()),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);
    const queryRead = vi.spyOn(bridge, "getNavigationQueryPage");
    const snapshotRead = vi.spyOn(bridge, "getNavigationSnapshot");

    await expect(bridge.searchNavigationThreads({ query: "alpha" }))
      .resolves.toMatchObject({ results: [{ id: "thread-alpha" }] });
    await expect(bridge.searchNavigationThreads({ query: "beta" }))
      .resolves.toMatchObject({ results: [{ id: "thread-beta" }] });
    const wireResponse = await bridge.searchNavigationThreads({ query: "alpha" });
    expect(Buffer.byteLength(JSON.stringify(wireResponse))).toBeLessThan(8 * 1024);
    expect(wireResponse.results[0]).not.toHaveProperty("summary");

    expect(queryRead).toHaveBeenCalledWith(expect.objectContaining({ protocol: 2,
      consumer: "search", query: { kind: "search", text: "alpha" }, pageSize: 8 }));
    expect(wireResponse.results[0]).toMatchObject({ ref: { backend: "codex", threadId: "thread-alpha" } });
    expect(registry.getQueuedTurnsSnapshot).not.toHaveBeenCalled();
    expect(registry.getQueuedExecutionModesSnapshot).not.toHaveBeenCalled();
    expect(snapshotRead).not.toHaveBeenCalled();
  });

  it("filters and bounds generic search on the owner without reconciliation", async () => {
    const listThreads = vi.fn(async (request?: { archived?: boolean }) =>
      request?.archived
        ? [
            {
              id: "archived-newer",
              title: "Collector result",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              projectKey: "PwrSuiteLab",
              archivedAt: 6_000,
              updatedAt: 5_500,
            },
            {
              id: "archived-older",
              title: "Collector result",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              projectKey: "PwrSuiteLab",
              archivedAt: 5_000,
              updatedAt: 4_500,
            },
          ]
        : [
            ...Array.from({ length: 1_200 }, (_, index) => ({
              id: `active-match-${index}`,
              title: "Collector result",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              projectKey: "PwrSuiteLab",
              updatedAt: 5_000,
            })),
            {
              id: "wrong-project",
              title: "Collector result",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              projectKey: "OtherProject",
              updatedAt: 5_000,
            },
          ]);
    const registry = { listThreadSearchCandidates: listThreads } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);
    const reconcileCallsBefore = reconcileNavigationSnapshot.mock.calls.length;

    await expect(bridge.searchFederatedThreads({
      query: "collector",
      backend: "codex",
      includeArchived: true,
      projectKeys: ["PwrSuiteLab"],
      updatedAfter: 4_000,
      updatedBefore: 6_000,
      limit: 1,
    })).resolves.toMatchObject({
      threads: [{ id: "archived-newer" }],
      totalCount: 1_202,
      truncated: true,
    });
    expect(listThreads).toHaveBeenNthCalledWith(1, {
      backend: "codex",
      archived: false,
      deadlineAt: undefined,
    });
    expect(listThreads).toHaveBeenNthCalledWith(2, {
      backend: "codex",
      archived: true,
      deadlineAt: undefined,
    });
    expect(reconcileNavigationSnapshot).toHaveBeenCalledTimes(
      reconcileCallsBefore,
    );
  });

  it("returns a broad snapshot before its stale directory batch finishes", async () => {
    const parked: NavigationSnapshot["threads"][number] = { id: "parked", source: "codex", title: "Parked",
      titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false }, settledAt: 1 };
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [parked],
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repos/PwrAgnt",
          kind: "directory",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
          threadKeys: [],
          needsAttentionCount: 0,
        },
        {
          key: "directory:/repos/parked",
          kind: "directory",
          label: "Parked",
          path: "/repos/parked",
          threadKeys: ["codex:parked"],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    readDirectoryGitStatusCache.mockResolvedValueOnce({});
    let finishRefresh: (() => void) | undefined;
    const refreshDirectoryGitStatuses = vi.fn(
      async () => await new Promise<{ scheduledCount: number }>((resolve) => {
        finishRefresh = () => resolve({ scheduledCount: 1 });
      }),
    );
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      listThreads: vi.fn(async () => []),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      refreshDirectoryGitStatuses,
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    await expect(bridge.getNavigationSnapshot({})).resolves.toMatchObject({
      directories: [{ key: "directory:/repos/PwrAgnt" }, { key: "directory:/repos/parked" }],
    });
    expect(refreshDirectoryGitStatuses).toHaveBeenCalledExactlyOnceWith({
      directoryKeys: ["directory:/repos/PwrAgnt"],
      force: false,
    });
    finishRefresh?.();
  });

  it("serves cached review working state and probes in the background", async () => {
    const pwrAgentWorktree = "/worktrees/PwrAgnt";
    const listedThread: AppServerThreadSummary = {
      id: "thread-1",
      title: "PwrAgent federation dogfood PR #735",
      titleSource: "explicit",
      source: "codex",
      projectKey: pwrAgentWorktree,
      linkedDirectories: [
        {
          id: "pwragent",
          kind: "worktree",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
          worktreePath: pwrAgentWorktree,
        },
      ],
    };
    const reconciledThread: NavigationSnapshot["threads"][number] = {
      ...listedThread,
      linkedDirectories: [
        ...listedThread.linkedDirectories,
        {
          id: "pwrsnap",
          kind: "local",
          label: "PwrSnap",
          path: "/repos/PwrSnap",
        },
      ],
      inbox: { inInbox: false },
    };
    const gitWorkingState = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      baseBranch: "main",
      baseAheadCommitCount: 16,
    };
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "codex",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [reconciledThread],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(async (
        threads: NavigationSnapshot["threads"],
      ) =>
        threads.map((thread) => ({ ...thread, gitWorkingState }))
      ),
      listThreads: vi.fn(async () => [listedThread]),
      readDirectoryStatuses: vi.fn(async () => ({})),
      // A Git fleet that never settles: the snapshot must not wait on it.
      refreshThreadGitWorkingStates: vi.fn(() => new Promise(() => {})),
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const snapshot = await bridge.getNavigationSnapshot({ backend: "codex" });

    expect(registry.hydrateThreadGitWorkingStates).toHaveBeenCalledWith(
      [reconciledThread],
      { probeMissing: false },
    );
    // The canonical threads, not the hydrated ones: scheduling reads the
    // cache to decide staleness, and passing threads that hydration just
    // stamped from that same cache is how a probe stops converging.
    expect(registry.refreshThreadGitWorkingStates).toHaveBeenCalledExactlyOnceWith(
      [reconciledThread],
    );
    expect(findPreferredReviewWorkspaceCwd(snapshot.threads[0])).toBe(
      pwrAgentWorktree,
    );
  });

  it("awaits the working-state fleet when the caller opts in", async () => {
    // The messenger's review picker resolves a multi-project thread's
    // workspace from working state (findPreferredReviewWorkspaceCwd) and
    // infers its base branch from it (buildReviewBranchOptions), so it cannot
    // race a background probe: on a cold cache it would pick linkedDirectories[0].
    const pwrAgentWorktree = "/worktrees/PwrAgnt";
    const listedThread: AppServerThreadSummary = {
      id: "thread-1",
      title: "PwrAgent federation dogfood PR #735",
      titleSource: "explicit",
      source: "codex",
      projectKey: pwrAgentWorktree,
      linkedDirectories: [
        {
          id: "pwrsnap",
          kind: "local",
          label: "PwrSnap",
          path: "/repos/PwrSnap",
        },
        {
          id: "pwragent",
          kind: "worktree",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
          worktreePath: pwrAgentWorktree,
        },
      ],
    };
    const reconciledThread: NavigationSnapshot["threads"][number] = {
      ...listedThread,
      inbox: { inInbox: false },
    };
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "codex",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [reconciledThread],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      // Only the awaited probe answers here; a cached read returns the
      // threads untouched, which is what a cold cache looks like.
      hydrateThreadGitWorkingStates: vi.fn(async (
        threads: NavigationSnapshot["threads"],
        options?: { probeMissing?: boolean },
      ) =>
        options?.probeMissing
          ? threads.map((thread) => ({
            ...thread,
            gitWorkingState: {
              dirtyFiles: 2,
              dirtyAdditions: 9,
              dirtyDeletions: 1,
              untrackedFiles: 0,
              unpushedCommits: 0,
              baseBranch: "main",
              baseAheadCommitCount: 16,
            },
          }))
          : threads
      ),
      listThreads: vi.fn(async () => [listedThread]),
      readDirectoryStatuses: vi.fn(async () => ({})),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const snapshot = await bridge.getNavigationSnapshot({
      backend: "codex",
      probeWorkingStates: true,
    });

    expect(registry.hydrateThreadGitWorkingStates).toHaveBeenCalledWith(
      [reconciledThread],
      { probeMissing: true },
    );
    // An opted-in caller already awaited the fleet; scheduling a second
    // round behind it would re-probe the paths it just read.
    expect(registry.refreshThreadGitWorkingStates).not.toHaveBeenCalled();
    expect(findPreferredReviewWorkspaceCwd(snapshot.threads[0])).toBe(
      pwrAgentWorktree,
    );
  });

  it("hydrates launchpad Codex environment options for served snapshots", async () => {
    // Federation remote viewers get their navigation snapshot through
    // this bridge; without hydration here their launchpad has no
    // Environment picker even though the local window's does.
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [
        {
          key: "directory:/repos/PwrAgnt",
          kind: "directory",
          label: "PwrAgnt",
          path: "/repos/PwrAgnt",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryPath: "/repos/PwrAgnt",
            backend: "codex",
          },
        },
        {
          key: "directory:/repos/PwrSnap",
          kind: "directory",
          label: "PwrSnap",
          path: "/repos/PwrSnap",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    } as unknown as NavigationSnapshot);
    const registry = {
      canonicalizeNavigationThreadPullRequests: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates: vi.fn(
        async (threads: NavigationSnapshot["threads"]) => threads,
      ),
      listThreads: vi.fn(async () => []),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      readDirectoryStatuses: vi.fn(async () => ({})),
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const snapshot = await bridge.getNavigationSnapshot({});

    expect(hydrateLaunchpadCodexEnvironmentOptions).toHaveBeenCalledTimes(1);
    expect(snapshot.directories[0]?.launchpad).toMatchObject({
      directoryPath: "/repos/PwrAgnt",
      codexEnvironmentOptions: [{ id: "env-default", name: "Default" }],
    });
    // Directories without a launchpad pass through untouched.
    expect(snapshot.directories[1]?.launchpad).toBeUndefined();
  });

  it("serves canonical PR status rather than the stale overlay copy", async () => {
    // The background poller writes fresh status into the PR status
    // registry, never back into the thread overlay. A federation viewer
    // is served through this bridge, so without canonicalization it sees
    // the status frozen at the last attachment rewrite — a PR that
    // merged hours ago still rendered open with checks running, and it
    // never converges because the poller skips terminal PRs.
    const stalePr = {
      number: 1242,
      provider: "github" as const,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "federation queue boundary review",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1242",
      state: "open" as const,
      lifecycleState: "open" as const,
      checkState: "pending" as const,
      checksStillRunning: true,
    };
    const canonicalPr = {
      ...stalePr,
      state: "merged" as const,
      lifecycleState: "merged" as const,
      checkState: "success" as const,
      checksStillRunning: false,
    };
    reconcileNavigationSnapshot.mockResolvedValueOnce({
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      threads: [
        {
          id: "thread-1",
          title: "Thread",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: false },
          prs: [stalePr],
        },
        {
          id: "thread-2",
          title: "No PRs",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      ],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    } as unknown as NavigationSnapshot);
    const canonicalizeNavigationThreadPullRequests = vi.fn(
      async (threads: NavigationSnapshot["threads"]) =>
        threads.map((thread) =>
          thread.prs?.length ? { ...thread, prs: [canonicalPr] } : thread
        ),
    );
    const hydrateThreadGitWorkingStates = vi.fn(
      async (threads: NavigationSnapshot["threads"]) => threads,
    );
    const registry = {
      canonicalizeNavigationThreadPullRequests,
      getQueuedExecutionModesSnapshot: vi.fn(() => ({})),
      getQueuedTurnsSnapshot: vi.fn(() => ({})),
      hydrateThreadGitWorkingStates,
      listThreads: vi.fn(async () => []),
      readDirectoryStatuses: vi.fn(async () => ({})),
      refreshThreadGitWorkingStates: vi.fn(async () => ({ scheduledCount: 0 })),
      rememberCompleteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const snapshot = await bridge.getNavigationSnapshot({});

    expect(canonicalizeNavigationThreadPullRequests).toHaveBeenCalledTimes(1);
    expect(snapshot.threads[0]?.prs).toEqual([canonicalPr]);
    // A thread with no attached PRs passes through untouched.
    expect(snapshot.threads[1]?.prs).toBeUndefined();
    // Canonicalization runs before git hydration, so hydration already
    // sees the canonical chips rather than the reconciled overlay ones.
    const hydratedThreads = hydrateThreadGitWorkingStates.mock.calls[0]?.[0];
    expect(hydratedThreads?.[0]?.prs).toEqual([canonicalPr]);
    expect(hydratedThreads?.[1]?.prs).toBeUndefined();
  });

  it("preserves enriched messaging provenance when starting a turn", async () => {
    const submitTurn = vi.fn(async (request) => ({
      status: "started" as const,
      entry: {
        ...request,
        id: "queue-entry-1",
        createdAt: 1_000,
      },
      turnId: "turn-1",
    }));
    const bridge = new DesktopMessagingBackendBridge({
      submitTurn,
    } as unknown as DesktopBackendRegistry);
    const messageOrigin = {
      kind: "messaging" as const,
      messaging: {
        platform: "slack" as const,
        surface: {
          id: "thread-1",
          kind: "thread" as const,
          title: "api-search circuit breaker timeout",
          parentTitle: "signals-chat",
          ancestorTitle: "PwrAgent",
        },
        actor: {
          platformUserId: "U012345",
          displayName: "Hunter",
          username: "fixtureuser",
        },
      },
    };

    await bridge.startTurn({
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "Go for it." }],
      messageOrigin,
    });

    expect(submitTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "Go for it." }],
      messageOrigin,
      origin: "messaging",
    });
  });

  it.each([false, true])("preserves monitor read activity classification at the owner (remote=%s)", async (remote) => {
    const response: AppServerReadThreadResponse = {
      backend: "codex", threadId: "thread-1", fetchedAt: 1_000, threadStatus: "idle",
      replay: {
        entries: [], messages: [], lastAssistantMessage: "Fixture reply",
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
    const readThread = vi.fn(async (_request: AppServerReadThreadRequest) => response);
    const registry = {
      readThread,
      getThreadTranscriptImageRoots: vi.fn(async () => []),
    } as unknown as DesktopBackendRegistry;
    const remoteReadThread = vi.fn(async (request: AppServerReadThreadRequest) =>
      await readThreadForPeer(registry, request));
    const bridge = new DesktopMessagingBackendBridge(registry, {
      connectedPeerTargets: () => [{
        target: { scope: "remote", instanceId: "peer-a" }, label: "peer-a", capabilities: ["messaging_route"],
      }],
      remoteBackend: () => ({ readThread: remoteReadThread } as unknown as FederationBackendOperations),
    } as unknown as DesktopMessagingFederationBridge);
    const thread = {
      backend: "codex" as const, threadId: "thread-1",
      ...(remote ? { federationTarget: { scope: "remote" as const, instanceId: "peer-a" } } : {}),
    };

    expect(await bridge.readThreadStatus({ ...thread, countsAsActivity: false })).toBe("idle");
    expect(await bridge.readThreadLastAssistantMessage({ ...thread, countsAsActivity: false })).toBe("Fixture reply");
    await bridge.readThreadStatus(thread);

    expect(readThread).toHaveBeenNthCalledWith(1, expect.objectContaining({
      countsAsActivity: false, includeTurns: false, limit: 0,
    }));
    expect(readThread).toHaveBeenNthCalledWith(2, expect.objectContaining({ countsAsActivity: false, limit: 20 }));
    expect(readThread.mock.calls[2]?.[0]).not.toHaveProperty("countsAsActivity");
    expect(remoteReadThread).toHaveBeenCalledTimes(remote ? 3 : 0);
  });

  it("reads active turns from the registry", async () => {
    const bridge = createBridge({
      entries: [],
      messages: [],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    });

    await expect(
      bridge.readActiveTurn({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).resolves.toEqual({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-live",
    });
  });

  it("prefers newer transcript assistant entries over stale replay messages", async () => {
    const bridge = createBridge({
      entries: [
        {
          type: "message",
          id: "newer-entry",
          role: "assistant",
          text: "Actually latest bot reply.",
          createdAt: 3_000,
        },
      ],
      messages: [
        {
          id: "stale-message",
          role: "assistant",
          text: "Stale nested response item.",
          createdAt: 1_000,
        },
      ],
      lastAssistantMessage: "Stale nested response item.",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    });

    await expect(
      bridge.readThreadLastAssistantReply({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).resolves.toEqual({
      text: "Actually latest bot reply.",
      createdAt: 3_000,
    });
  });

  it("prefers the latest replay message over older transcript entries", async () => {
    const bridge = createBridge({
      entries: [
        {
          type: "message",
          id: "older-entry",
          role: "assistant",
          text: "Older transcript entry.",
          createdAt: 1_000,
        },
      ],
      messages: [
        {
          id: "older-message",
          role: "assistant",
          text: "Older transcript entry.",
        },
        {
          id: "newer-nested-message",
          role: "assistant",
          text: "Newer nested response item.",
          createdAt: 2_000,
        },
      ],
      lastAssistantMessage: "Newer nested response item.",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    });

    await expect(
      bridge.readThreadLastAssistantReply({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).resolves.toEqual({
      text: "Newer nested response item.",
      createdAt: 2_000,
    });
  });

  it("uses matching transcript entry timestamps when replay messages lack one", async () => {
    const bridge = createBridge({
      entries: [
        {
          type: "message",
          id: "entry-final",
          role: "assistant",
          text: "Final turn-shaped answer.",
          createdAt: 3_000,
        },
      ],
      messages: [
        {
          id: "message-final",
          role: "assistant",
          text: "Final turn-shaped answer.",
        },
      ],
      lastAssistantMessage: "Final turn-shaped answer.",
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    });

    await expect(
      bridge.readThreadLastAssistantReply({
        backend: "codex",
        threadId: "thread-1",
      }),
    ).resolves.toEqual({
      text: "Final turn-shaped answer.",
      createdAt: 3_000,
    });
  });

  it("passes allowProviderWake: false on passive messaging status, snippet, reply, pending-plan, and remote active-turn reads", async () => {
    const emptyReplay: AppServerReadThreadResponse["replay"] = {
      entries: [],
      messages: [],
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus: "idle",
    };
    const localReadThread = vi.fn(async ({ backend, threadId }) => ({
      backend,
      fetchedAt: 1,
      threadId,
      threadStatus: "idle" as const,
      replay: emptyReplay,
    }));
    const remoteReadThread = vi.fn(async ({ backend, threadId }) => ({
      backend,
      fetchedAt: 1,
      threadId,
      threadStatus: "idle" as const,
      replay: emptyReplay,
    }));
    const bridge = new DesktopMessagingBackendBridge(
      {
        readThread: localReadThread,
        getActiveTurnForThread: () => undefined,
      } as never,
      {
        connectedPeerTargets: () => [],
        remoteBackend: () => ({ readThread: remoteReadThread }),
      } as never,
    );

    await bridge.readThreadStatus({ backend: "acp:grok", threadId: "t-1" });
    await bridge.readThreadLastAssistantReply({ backend: "acp:grok", threadId: "t-1" });
    await bridge.readThreadAssistantReply({
      backend: "acp:grok", threadId: "t-1", turnId: "turn-1", itemId: "item-1",
    });
    await bridge.readThreadPendingPlan({ backend: "acp:grok", threadId: "t-1" });
    await bridge.readActiveTurn({
      backend: "acp:grok",
      threadId: "t-1",
      federationTarget: { scope: "remote", instanceId: "peer-1" },
    });

    expect(localReadThread).toHaveBeenCalledTimes(4);
    for (const [call] of localReadThread.mock.calls) {
      expect(call.allowProviderWake).toBe(false);
    }
    expect(remoteReadThread).toHaveBeenCalledTimes(1);
    expect(remoteReadThread.mock.calls[0]?.[0]).toMatchObject({
      backend: "acp:grok",
      threadId: "t-1",
      countsAsActivity: false,
      allowProviderWake: false,
    });
  });

  it("resolves and shares final assistant images across messaging controllers", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-1",
      replay: {
        entries: [],
        messages: [
          {
            id: "assistant-final",
            role: "assistant",
            text: "Final screenshot.",
            parts: [
              { type: "text", text: "Final screenshot." },
              {
                type: "image",
                url: "https://example.com/final.png",
                alt: "Final screenshot",
              },
            ],
          },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const readThread = vi.fn(async () => response);
    const readThreadTurnReplay = vi.fn(async () => response.replay);
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThread,
      readThreadTurnReplay,
    } as unknown as DesktopBackendRegistry);
    const request = {
      backend: "codex" as const,
      text: "Final screenshot.",
      threadId: "thread-1",
      turnId: "turn-1",
    };

    await expect(Promise.all([
      bridge.resolveAssistantMessageImages(request),
      bridge.resolveAssistantMessageImages(request),
    ])).resolves.toEqual([
      [
        {
          type: "image",
          url: "https://example.com/final.png",
          alt: "Final screenshot",
          source: "assistant",
        },
      ],
      [
        {
          type: "image",
          url: "https://example.com/final.png",
          alt: "Final screenshot",
          source: "assistant",
        },
      ],
    ]);
    // A turn end reads only its own turn, once for both controllers.
    expect(readThreadTurnReplay).toHaveBeenCalledTimes(1);
    expect(readThread).not.toHaveBeenCalled();
  });

  it("resolves the exact image-only assistant replay message by item id", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-1",
      replay: {
        entries: [],
        messages: [
          {
            id: "other-empty-assistant",
            role: "assistant",
            text: "",
            parts: [{ type: "image", url: "https://example.com/other.png" }],
          },
          {
            id: "target-empty-assistant",
            role: "assistant",
            text: "",
            parts: [{ type: "image", url: "https://example.com/target.png" }],
          },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThreadTurnReplay: vi.fn(async () => response.replay),
    } as unknown as DesktopBackendRegistry);

    await expect(bridge.resolveAssistantMessageImages({
      backend: "codex",
      itemId: "other-empty-assistant",
      text: "",
      threadId: "thread-1",
      turnId: "turn-1",
    })).resolves.toEqual([
      expect.objectContaining({
        type: "image",
        url: "https://example.com/other.png",
      }),
    ]);
  });

  it("does not reuse an older image-only message for an unrelated empty turn", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-1",
      replay: {
        entries: [
          {
            id: "older-image-only",
            role: "assistant",
            text: "",
            type: "message",
            turn: { id: "turn-older" },
            parts: [{ type: "image", url: "https://example.com/older.png" }],
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThreadTurnReplay: vi.fn(async () => response.replay),
    } as unknown as DesktopBackendRegistry);

    await expect(bridge.resolveAssistantMessageImages({
      backend: "codex",
      text: "",
      threadId: "thread-1",
      turnId: "turn-current",
    })).resolves.toEqual([]);
  });

  it("resolves an image-only assistant replay entry by turn id", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-1",
      replay: {
        entries: [
          {
            id: "current-image-only",
            role: "assistant",
            text: "",
            type: "message",
            turn: { id: "turn-current" },
            parts: [{ type: "image", url: "https://example.com/current.png" }],
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThreadTurnReplay: vi.fn(async () => response.replay),
    } as unknown as DesktopBackendRegistry);

    await expect(bridge.resolveAssistantMessageImages({
      backend: "codex",
      text: "",
      threadId: "thread-1",
      turnId: "turn-current",
    })).resolves.toEqual([
      expect.objectContaining({
        type: "image",
        url: "https://example.com/current.png",
      }),
    ]);
  });

  it.each([
    { label: "fails", readThreadTurnReplay: vi.fn(async () => { throw new Error("items list unavailable"); }) },
    { label: "is unsupported", readThreadTurnReplay: vi.fn(async () => undefined) },
  ])("resolves the reply from its completed item when the turn read $label", async ({ readThreadTurnReplay }) => {
    const readThread = vi.fn();
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThread,
      readThreadTurnReplay,
    } as unknown as DesktopBackendRegistry);

    await expect(bridge.resolveAssistantMessageImages({
      backend: "codex",
      item: {
        id: "assistant-image-only",
        type: "agentMessage",
        text: "",
        content: [{ type: "output_image", image_url: "https://example.com/item.png", alt: "Item image" }],
      },
      itemId: "assistant-image-only",
      text: "",
      threadId: "thread-1",
      turnId: "turn-current",
    })).resolves.toEqual([
      expect.objectContaining({
        type: "image",
        url: "https://example.com/item.png",
        alt: "Item image",
      }),
    ]);
    expect(readThreadTurnReplay).toHaveBeenCalledTimes(1);
    // The fallback never reaches for a transcript page.
    expect(readThread).not.toHaveBeenCalled();
  });

  it("fetches a peer-owned thread's assistant images from the owning peer", async () => {
    const ownerImageUrl = toTranscriptImageProtocolUrl(
      "file:///owner/profiles/work/state/thread-images/codex/thread-1/markdown-a.png",
    );
    const unreadableImageUrl = toTranscriptImageProtocolUrl(
      "file:///owner/profiles/work/state/thread-images/codex/thread-1/markdown-gone.png",
    );
    const textImageUrl = toTranscriptImageProtocolUrl(
      "file:///owner/profiles/work/state/thread-images/codex/thread-1/markdown-text.png",
    );
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-1",
      replay: {
        entries: [
          {
            id: "item-final",
            role: "assistant",
            text: "![chart](/tmp/charts/chart.png)",
            type: "message",
            turn: { id: "turn-1" },
            parts: [
              { type: "text", text: "![chart](/tmp/charts/chart.png)" },
              {
                type: "image",
                url: toFederatedTranscriptImageProtocolUrl("peer-a", ownerImageUrl),
              },
              {
                type: "image",
                url: toFederatedTranscriptImageProtocolUrl("peer-b", ownerImageUrl),
              },
              {
                type: "image",
                url: toFederatedTranscriptImageProtocolUrl("peer-a", unreadableImageUrl),
              },
              {
                type: "image",
                url: toFederatedTranscriptImageProtocolUrl("peer-a", textImageUrl),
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
    };
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const remoteReadThread = vi.fn(async () => response);
    const readTranscriptImage = vi.fn(async ({ url }: { url: string }) => {
      if (url === unreadableImageUrl) {
        throw new Error("transcript image not found");
      }
      return {
        dataBase64: pngBytes.toString("base64"),
        mimeType: url === textImageUrl ? "text/html" : "image/png",
      };
    });
    const localReadThread = vi.fn();
    const bridge = new DesktopMessagingBackendBridge({
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      readThread: localReadThread,
    } as unknown as DesktopBackendRegistry, {
      connectedPeerTargets: () => [{
        target: { scope: "remote", instanceId: "peer-a" },
        label: "peer-a",
        capabilities: ["messaging_route"],
      }],
      remoteBackend: () => ({
        readThread: remoteReadThread,
        readTranscriptImage,
      } as unknown as FederationBackendOperations),
    } as unknown as DesktopMessagingFederationBridge);

    await expect(bridge.resolveAssistantMessageImages({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      itemId: "item-final",
      text: "![chart](/tmp/charts/chart.png)",
      threadId: "thread-1",
      turnId: "turn-1",
    })).resolves.toEqual([
      expect.objectContaining({
        source: "assistant",
        type: "image",
        url: `data:image/png;base64,${pngBytes.toString("base64")}`,
      }),
    ]);
    expect(remoteReadThread).toHaveBeenCalledWith({
      backend: "codex",
      limit: 20,
      threadId: "thread-1",
    });
    expect(readTranscriptImage.mock.calls.map(([request]) => request.url)).toEqual([
      ownerImageUrl,
      unreadableImageUrl,
      textImageUrl,
    ]);
    expect(localReadThread).not.toHaveBeenCalled();
  });

  it("resolves an explicit remote attach target with a federated thread ref", async () => {
    const remoteThread: NavigationSnapshot["threads"][number] = {
      id: "remote-thread",
      title: "Remote collector",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
    };
    const remoteNavigation: NavigationSnapshot = {
      backend: "codex",
      fetchedAt: 2_000,
      unchanged: false,
      threads: [remoteThread],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const resolveThread = vi.fn(async () => ({
      thread: {
        ...remoteThread,
        inbox: undefined,
      },
    }));
    const federation = {
      connectedPeerTargets: () => [{
        target: { scope: "remote" as const, instanceId: "pwr_remote" },
        label: "Remote Mac",
        capabilities: ["thread_navigation", "messaging_route"] as const,
      }],
      health: async () => ({
        enabled: true,
        role: "dual" as const,
        status: "connected" as const,
        peers: [],
      }),
      onRemoteBackendEvent: () => () => undefined,
      remoteBackend: () => ({ resolveThread } as unknown as FederationBackendOperations),
      remoteNavigationSnapshot: vi.fn(async () => remoteNavigation),
      remoteNavigationSelectedDetail: vi.fn<NonNullable<DesktopMessagingFederationBridge["remoteNavigationSelectedDetail"]>>(async (_target, request) => ({
        protocol: 2, ref: request.ref, revision: "fixture", readiness: "ready", identity: "present", thread: remoteThread,
      })),
    } satisfies DesktopMessagingFederationBridge;
    const registry = {
      listThreads: vi.fn(async () => []),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry, federation);

    await expect(bridge.resolveThreadTarget({
      backend: "codex",
      threadId: "remote-thread",
      instanceId: "pwr_remote",
    })).resolves.toMatchObject({
      thread: { id: "remote-thread" },
      federatedThread: {
        backend: "codex",
        threadId: "remote-thread",
        target: { scope: "remote", instanceId: "pwr_remote" },
      },
    });
  });

  it("locks a local thread as messaging, and hands a remote one to its owner", async () => {
    const remoteSetThreadLock = vi.fn(async () => ({ backend: "codex" as const, threadId: "remote-thread" }));
    const federation = {
      connectedPeerTargets: () => [],
      health: async () => ({
        enabled: false,
        role: "dual" as const,
        status: "disabled" as const,
        peers: [],
      }),
      onRemoteBackendEvent: () => () => undefined,
      remoteBackend: () => ({ setThreadLock: remoteSetThreadLock } as unknown as FederationBackendOperations),
      remoteNavigationSnapshot: vi.fn(),
    } satisfies DesktopMessagingFederationBridge;
    const setThreadLock = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1" }));
    const bridge = new DesktopMessagingBackendBridge(
      { setThreadLock } as unknown as DesktopBackendRegistry,
      federation,
    );

    await bridge.setThreadLock({ backend: "codex", threadId: "thread-1", locked: true });
    expect(setThreadLock).toHaveBeenCalledWith(
      { backend: "codex", threadId: "thread-1", locked: true },
      { source: "messaging" },
    );

    await bridge.setThreadLock({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "client_one" },
      threadId: "remote-thread",
      locked: false,
    });
    expect(remoteSetThreadLock).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "remote-thread",
      locked: false,
    });
    expect(setThreadLock).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    { kind: "messaging" as const, causalMessagingSource: { ownerId: "profile", requestId: "request" } },
  ])("tells a remote owner that a contact wrote a steer (%j)", async (messageOrigin) => {
    const steerTurn = vi.fn(async () => ({
      backend: "codex" as const, threadId: "thread-1", turnId: "active", disposition: "steered" as const,
    }));
    const localSteer = vi.fn();
    const target = { scope: "remote" as const, instanceId: "peer" };
    const bridge = new DesktopMessagingBackendBridge(
      { steerTurn: localSteer } as unknown as DesktopBackendRegistry,
      { connectedPeerTargets: () => [{ target, capabilities: ["messaging_route"] }], remoteBackend: () => ({ steerTurn }) } as unknown as DesktopMessagingFederationBridge,
    );
    const request = {
      backend: "codex" as const, threadId: "thread-1", expectedTurnId: "active", requestId: "steer",
      input: [{ type: "text" as const, text: "Continue" }],
    };
    await bridge.steerTurn({ ...request, messageOrigin, federationTarget: target });
    expect(steerTurn).toHaveBeenCalledWith({ ...request, messageOrigin: messageOrigin ?? { kind: "messaging" } });
    expect(localSteer).not.toHaveBeenCalled();
  });

  it.each([
    undefined, { kind: "messaging" as const, fullAccessCleared: true as const },
  ])("tells a remote owner that a contact asked for a new thread (%j)", async (messageOrigin) => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({ backend: "codex" as const, threadId: "new", executionMode: "default" as const, workMode: "local" as const }));
    const target = { scope: "remote" as const, instanceId: "peer" };
    const bridge = new DesktopMessagingBackendBridge(
      {} as DesktopBackendRegistry,
      { connectedPeerTargets: () => [{ target, capabilities: ["messaging_route"] }], remoteBackend: () => ({ materializeDirectoryLaunchpad }) } as unknown as DesktopMessagingFederationBridge,
    );
    await bridge.materializeDirectoryLaunchpad({ directoryKey: "dir", federationTarget: target }, { messageOrigin });
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({ directoryKey: "dir" }, { messageOrigin: messageOrigin ?? { kind: "messaging" } });
  });

  it("routes targeted messaging turns and navigation to the remote backend", async () => {
    const startTurn = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      turnId: "turn-remote",
      queueStatus: "started" as const,
    }));
    const remoteNavigation: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 2_000,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const remoteNavigationSnapshot = vi.fn(async () => remoteNavigation);
    const pendingRequest = {
      method: "item/tool/requestUserInput" as const,
      params: { threadId: "thread-1", turnId: "turn-remote", requestId: "question-remote", questions: [] },
    };
    const resolveThreadAdmissionState = vi.fn(async () => ({
      activeTurn: { backend: "codex" as const, threadId: "thread-1", turnId: "turn-remote" },
      pendingRequest,
      thread: {
        id: "thread-1",
        title: "Remote thread",
        titleSource: "explicit" as const,
        source: "codex" as const,
        linkedDirectories: [],
        inbox: { inInbox: false },
      },
      threadStatus: "active" as const,
    }));
    const listBackends = vi.fn(async () => ({
      fetchedAt: 2_000,
      backends: [
        {
          kind: "codex" as const,
          label: "Remote Codex",
          available: true,
          methods: [],
          capabilities: {},
          executionModes: [],
        },
      ],
    }));
    const createScheduledThreadAction = vi.fn(async (
      request: CreateScheduledThreadActionRequest,
    ) => ({
      action: {
        ...request,
        id: "scheduled-remote",
        origin: "messaging" as const,
        status: "scheduled" as const,
        createdAt: 2_000,
        updatedAt: 2_000,
      },
    }));
    const listScheduledThreadActions = vi.fn(async () => ({ actions: [] }));
    const federation = {
      connectedPeerTargets: () => [],
      health: async () => ({
        enabled: false,
        role: "dual" as const,
        status: "disabled" as const,
        peers: [],
      }),
      onRemoteBackendEvent: () => () => undefined,
      remoteBackend: () => ({
        createScheduledThreadAction,
        listBackends,
        listScheduledThreadActions,
        resolveThreadAdmissionState,
        startTurn,
      } as unknown as FederationBackendOperations),
      remoteNavigationSnapshot,
    } satisfies DesktopMessagingFederationBridge;
    const registry = {
      submitTurn: vi.fn(() => {
        throw new Error("local turn should not run");
      }),
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry, federation);
    const target = { scope: "remote" as const, instanceId: "client_one" };

    await expect(
      bridge.startTurn({
        backend: "codex",
        federationTarget: target,
        threadId: "thread-1",
        input: [{ type: "text", text: "ship it" }],
      }),
    ).resolves.toMatchObject({ turnId: "turn-remote" });
    await expect(
      bridge.getNavigationSnapshot({
        backend: "all",
        federationTarget: target,
      }),
    ).resolves.toBe(remoteNavigation);
    await expect(
      bridge.getThreadAdmissionState({
        backend: "codex",
        federationTarget: target,
        threadId: "thread-1",
      }),
    ).resolves.toMatchObject({
      activeTurn: { turnId: "turn-remote" },
      pendingRequest,
      thread: {
        id: "thread-1",
        federation: {
          instanceLabel: "client_one",
          ref: {
            backend: "codex",
            threadId: "thread-1",
            target: { scope: "remote", instanceId: "client_one" },
          },
        },
      },
    });
    await expect(
      bridge.listBackends({
        includeUnavailable: true,
        federationTarget: target,
      }),
    ).resolves.toMatchObject({
      backends: [{ label: "Remote Codex" }],
    });
    await expect(
      bridge.createScheduledThreadAction({
        backend: "codex",
        federationTarget: target,
        threadId: "thread-1",
        kind: "turn",
        origin: "messaging",
        scheduledFor: 3_000,
        displayText: "Follow up",
        turn: { input: [{ type: "text", text: "Follow up" }] },
      }),
    ).resolves.toMatchObject({ action: { id: "scheduled-remote" } });
    await bridge.listScheduledThreadActions({
      backend: "codex",
      federationTarget: target,
      threadId: "thread-1",
    });

    expect(startTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "ship it" }],
    });
    expect(remoteNavigationSnapshot).toHaveBeenCalledWith(target, {
      backend: "all",
      federationTarget: target,
    });
    expect(resolveThreadAdmissionState).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
    });
    expect(createScheduledThreadAction).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "messaging",
      scheduledFor: 3_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text", text: "Follow up" }] },
    });
    expect(listScheduledThreadActions).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
  });

  it("requires an upgrade when an older peer lacks targeted admission", async () => {
    const methodNotFound = Object.assign(
      new Error("Unknown federation method: resolve_thread_admission_state"),
      { code: "method_not_found" },
    );
    const resolveThreadAdmissionState = vi.fn(async () => {
      throw methodNotFound;
    });
    const remoteNavigation: NavigationSnapshot = {
      backend: "codex",
      fetchedAt: 2_000,
      unchanged: false,
      threads: [
        {
          id: "thread-1",
          title: "Remote thread",
          titleSource: "explicit",
          source: "codex",
          threadStatus: "active",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      ],
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const remoteNavigationSnapshot = vi.fn(async () => remoteNavigation);
    const target = { scope: "remote" as const, instanceId: "legacy_peer" };
    const federation = {
      connectedPeerTargets: () => [
        {
          capabilities: ["messaging_route"],
          label: "Legacy Peer",
          target,
        },
      ],
      onRemoteBackendEvent: () => () => undefined,
      remoteBackend: () => ({
        resolveThreadAdmissionState,
      } as unknown as FederationBackendOperations),
      remoteNavigationSnapshot,
    } as unknown as DesktopMessagingFederationBridge;
    const bridge = new DesktopMessagingBackendBridge(
      {} as DesktopBackendRegistry,
      federation,
    );

    await expect(
      bridge.getThreadAdmissionState({
        backend: "codex",
        federationTarget: target,
        threadId: "thread-1",
      }),
    ).rejects.toThrow("Upgrade the owning instance");
    expect(remoteNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("subscribes messaging controllers to local and remote backend events", async () => {
    let localListener: ((event: AgentEvent) => void | Promise<void>) | undefined;
    let remoteListener: ((event: AgentEvent) => void | Promise<void>) | undefined;
    const unsubscribeLocal = vi.fn();
    const unsubscribeRemote = vi.fn();
    const registry = {
      onEvent: vi.fn(
        (listener: (event: AgentEvent) => void | Promise<void>) => {
          localListener = listener;
          return unsubscribeLocal;
        },
      ),
    } as unknown as DesktopBackendRegistry;
    const federation = {
      connectedPeerTargets: () => [],
      onRemoteBackendEvent: (
        listener: (event: AgentEvent) => void | Promise<void>,
      ) => {
        remoteListener = listener;
        return unsubscribeRemote;
      },
      remoteBackend: vi.fn(),
      remoteNavigationSnapshot: vi.fn(),
    } as unknown as DesktopMessagingFederationBridge;
    const bridge = new DesktopMessagingBackendBridge(registry, federation);
    const listener = vi.fn();

    const unsubscribe = bridge.onEvent(listener);
    await remoteListener?.({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "client_one" },
      notification: {
        method: "turn/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: { id: "turn-1" },
        },
      },
    });
    await localListener?.({
      backend: "codex",
      notification: {
        method: "turn/started",
        params: {
          threadId: "thread-2",
          turnId: "turn-2",
          turn: { id: "turn-2" },
        },
      },
    });
    unsubscribe();

    expect(listener).toHaveBeenCalledTimes(2);
    expect(unsubscribeLocal).toHaveBeenCalledOnce();
    expect(unsubscribeRemote).toHaveBeenCalledOnce();
  });

  it("reads launchpad branch inventory from the owner filesystem", async () => {
    const ownerGitStatus = {
      currentBranch: "owner/main",
      branches: ["owner/main", "owner/release"],
      syncState: "in-sync" as const,
    };
    const readDirectoryStatusEntries = vi.fn(() => (async function* () {
      yield {
        directoryKey: "directory:/shared/PwrAgent",
        gitStatus: ownerGitStatus,
      };
    })());
    const ensureDirectoryLaunchpad = vi.fn(async (request: {
      currentBranch?: string;
    }) => ({
      launchpad: {
        directoryKey: "directory:/shared/PwrAgent",
        directoryKind: "directory" as const,
        directoryLabel: "PwrAgent",
        directoryPath: "/shared/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: request.currentBranch,
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const registry = {
      ensureDirectoryLaunchpad,
      readDirectoryStatusEntries,
    } as unknown as DesktopBackendRegistry;
    const bridge = new DesktopMessagingBackendBridge(registry);

    const response = await bridge.ensureDirectoryLaunchpad({
      directoryKey: "directory:/shared/PwrAgent",
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/shared/PwrAgent",
      currentBranch: "viewer/local-only",
    });

    expect(readDirectoryStatusEntries).toHaveBeenCalledWith([
      expect.objectContaining({
        key: "directory:/shared/PwrAgent",
        path: "/shared/PwrAgent",
      }),
    ]);
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({ currentBranch: "owner/main" }),
    );
    expect(response.gitStatus).toEqual(ownerGitStatus);
    expect(response.launchpad.branchName).toBe("owner/main");
  });
});

function createBridge(replay: AppServerThreadReplay): DesktopMessagingBackendBridge {
  const response: AppServerReadThreadResponse = {
    backend: "codex",
    fetchedAt: 1,
    threadId: "thread-1",
    replay,
  };
  const registry = {
    getActiveTurnForThread: vi.fn(async () => ({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-live",
    })),
    readThread: vi.fn(async () => response),
  } as unknown as DesktopBackendRegistry;
  return new DesktopMessagingBackendBridge(registry);
}

it("routes exact messaging configuration through V2 without a legacy snapshot fallback", async () => {
  const target = { scope: "remote" as const, instanceId: "peer" };
  const ref = { backend: "codex" as const, threadId: "chosen", ownerInstanceId: "peer" };
  const remoteNavigationSnapshot = vi.fn(async () => { throw new Error("Legacy snapshot is forbidden"); });
  const remoteNavigationSelectedDetail = vi.fn(async () => ({ protocol: 2 as const, ref, revision: "r",
    identity: "present" as const, readiness: "ready" as const,
    thread: { source: "codex" as const, id: "chosen", title: "Chosen", titleSource: "explicit" as const, linkedDirectories: [], inbox: { inInbox: false } } }));
  const federation = { remoteNavigationSelectedDetail, remoteNavigationSnapshot } as unknown as DesktopMessagingFederationBridge;
  const bridge = new DesktopMessagingBackendBridge({} as DesktopBackendRegistry, federation);
  await expect(bridge.getNavigationSelectedDetail({ protocol: 2, ref, probeWorkingStates: true })).resolves.toMatchObject({ identity: "present" });
  expect(remoteNavigationSelectedDetail).toHaveBeenCalledWith(target, { protocol: 2, ref, probeWorkingStates: true });
  const oldPeer = new DesktopMessagingBackendBridge({} as DesktopBackendRegistry,
    { remoteNavigationSnapshot } as unknown as DesktopMessagingFederationBridge);
  await expect(oldPeer.getNavigationSelectedDetail({ protocol: 2, ref })).rejects.toThrow("Upgrade");
  expect(remoteNavigationSnapshot).not.toHaveBeenCalled();
});


describe("outpost PDF tool support", () => {
  it("queries the selected owner and exact persisted thread catalog, with fail-closed capability negotiation", async () => {
    const local = vi.fn(async () => false);
    const remote = vi.fn(async () => true);
    const target = { scope: "remote" as const, instanceId: "pwr_outpost_pdf" };
    const peers = [{ target, label: "Fixture outpost", capabilities: ["messaging_route", "messaging_files"] }];
    const bridge = new DesktopMessagingBackendBridge({ supportsMessagingPdfTools: local } as unknown as DesktopBackendRegistry, {
      connectedPeerTargets: () => peers,
      remoteBackend: () => ({ supportsMessagingPdfTools: remote }),
    } as unknown as DesktopMessagingFederationBridge);
    expect(await bridge.supportsMessagingPdfTools({ backend: "codex", threadId: "thread", federationTarget: target })).toBe(true);
    expect(remote).toHaveBeenCalledWith({ backend: "codex", threadId: "thread" });
    remote.mockResolvedValue(false);
    expect(await bridge.supportsMessagingPdfTools({ backend: "codex", threadId: "legacy-thread", federationTarget: target })).toBe(false);
    peers[0]!.capabilities = ["messaging_route"];
    expect(await bridge.supportsMessagingPdfTools({ backend: "codex", threadId: "thread", federationTarget: target })).toBe(false);
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await bridge.supportsMessagingPdfTools({ backend: "codex", threadId: "local" })).toBe(false);
    expect(local).toHaveBeenCalledWith({ backend: "codex", threadId: "local" });
  });
});
