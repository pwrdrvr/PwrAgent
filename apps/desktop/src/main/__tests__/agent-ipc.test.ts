import { EventEmitter } from "node:events";
import type { AppServerThreadPlanStep } from "@pwragent/shared/contracts/normalized-app-server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  CodexEnvironmentSetupProgressEvent,
  ApplyThreadModelMigrationRequest,
  CancelQueuedTurnRequest,
  ReleaseQueuedTurnRequest,
  MoveQueuedTurnRequest,
  SetQueuedTurnPausedRequest,
  CancelThreadExecutionModeQueueRequest,
  CancelThreadPrAutoDispatchRequest,
  CheckThreadBranchDriftRequest,
  CompactThreadRequest,
  DismissFailedSubAgentsRequest,
  ForkThreadRequest,
  InterruptTurnRequest,
  ListThreadMcpServersRequest,
  MaterializeDirectoryLaunchpadRequest,
  QueueThreadExecutionModeRequest,
  RunCodexEnvironmentActionRequest,
  RetainThreadBranchDriftRequest,
  ReloadCodexMcpConfigRequest,
  StopCodexEnvironmentActionRequest,
  SetAcpSessionRuntimeOptionRequest,
  SetCodexThreadEnvironmentRequest,
  SendThreadPrAutoDispatchNowRequest,
  SetThreadExecutionModeRequest,
  SetThreadModelSettingsRequest,
  SetThreadPrAutoDispatchRequest,
  StopSubAgentRequest,
  StartReviewRequest,
  StartThreadRequest,
  StartTurnRequest,
  SubmitThreadReplyRequest,
  SteerTurnRequest,
  SubmitServerRequestRequest,
  TrustCodexProjectRequest,
  UpdateThreadExpectedBranchRequest,
} from "@pwragent/shared/contracts/agent";
import type { ListBackendsRequest } from "@pwragent/shared/contracts/backend";
import type { ThreadTurnQueueSubmissionResult } from "@pwragent/owner-core/thread-turn-queue";

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const invalidateExactOwner = vi.hoisted(() => vi.fn());
const send = vi.fn();
const windowForSender = vi.fn();
const mockAppServerLog = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
// A second subscriber standing in for a federation (remote viewer)
// window, so PR-authority fan-out can be asserted per window kind.
const federationWindowSend = vi.fn();
const federationWindowWebContents = { id: 2, send: federationWindowSend };
let channelSubscribers: Array<{ id: number; send: typeof send }> = [
  { id: 1, send },
  federationWindowWebContents,
];
const channelSubscriberTargets = new Map<number, {
  scope: "remote";
  instanceId: string;
}>();
const localMainWindowIds = new Set<number>([1]);
let registryListener: ((event: AgentEvent) => void | Promise<void>) | undefined;

const registry = {
  isPullRequestLocallyMonitored: vi.fn((_prKey: string) => false),
  listBackends: vi.fn(async (_request?: ListBackendsRequest) => ({
    fetchedAt: 1,
    backends: [],
  })),
  onEvent: vi.fn((listener: (event: AgentEvent) => void | Promise<void>) => {
    registryListener = listener;
    return () => {
      registryListener = undefined;
    };
  }),
  startThreadWithoutLaunchpad: vi.fn(async (request: StartThreadRequest) => ({
    backend: request.backend,
    threadId: "thread-1",
  })),
  startTurn: vi.fn(async (request: StartTurnRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    turnId: "turn-1",
  })),
  submitTurn: vi.fn(
    async (
      request: StartTurnRequest & { origin: "manual" },
    ): Promise<ThreadTurnQueueSubmissionResult> => ({
      status: "started" as const,
      entry: {
        id: "queue-1",
        backend: request.backend,
        createdAt: 1,
        input: request.input,
        origin: request.origin,
        threadId: request.threadId,
      },
      turnId: "turn-1",
    }),
  ),
  submitHeldTurn: vi.fn(),
  submitThreadReply: vi.fn(
    async (
      request: SubmitThreadReplyRequest,
    ): Promise<ThreadTurnQueueSubmissionResult> => ({
      status: "queued" as const,
      entry: {
        id: "reply-1",
        backend: request.backend,
        createdAt: 3,
        delivery: "queued-steer" as const,
        input: request.input,
        origin: "manual" as const,
        threadId: request.threadId,
      },
      position: 1,
    }),
  ),
  startReview: vi.fn(async (request: StartReviewRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    reviewThreadId: request.threadId,
    turnId: "turn-review-1",
  })),
  listThreadMcpServers: vi.fn(async (request: ListThreadMcpServersRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    detail: request.detail ?? "toolsAndAuthOnly" as const,
    servers: [],
  })),
  reloadCodexMcpConfig: vi.fn(async (request: ReloadCodexMcpConfigRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    queued: true as const,
  })),
  cancelQueuedTurn: vi.fn(() => true),
  cancelQueuedTurnWithDisposition: vi.fn((queueEntryId: string) => ({
    queueEntryId,
    cancelled: true,
    disposition: "cancelled" as const,
  })),
  releaseQueuedTurnWithDisposition: vi.fn(async (queueEntryId: string) => ({
    queueEntryId,
    disposition: "started" as const,
    turnId: "turn-released-1",
  })),
  moveQueuedTurn: vi.fn(async (request: MoveQueuedTurnRequest) => ({
    queueEntryId: request.queueEntryId,
    disposition: "moved" as const,
    queueEntryIds: [request.queueEntryId],
  })),
  setQueuedTurnPaused: vi.fn(async (request: SetQueuedTurnPausedRequest) => ({
    queueEntryId: request.queueEntryId,
    disposition: "updated" as const,
    paused: request.paused,
  })),
  controlActiveTurn: vi.fn(async () => ({ ok: true })),
  interruptTurn: vi.fn(async (request: InterruptTurnRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    turnId: request.turnId,
  })),
  dismissFailedSubAgents: vi.fn(async (request: DismissFailedSubAgentsRequest) => ({
    dismissedCount: request.attempts.length,
  })),
  stopSubAgent: vi.fn(async (request: StopSubAgentRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    monitorId: request.monitorId,
    stoppedAt: 1,
  })),
  steerTurn: vi.fn(async (request: SteerTurnRequest) => ({
    backend: request.backend,
    threadId: request.threadId,
    turnId: request.expectedTurnId,
  })),
  materializeDirectoryLaunchpad: vi.fn(
    async (request: MaterializeDirectoryLaunchpadRequest) => ({
      backend: "codex" as const,
      threadId: `materialized:${request.directoryKey}`,
      executionMode: "default" as const,
      workMode: "local" as const,
      turnId: "turn-2",
    }),
  ),
  trustCodexProject: vi.fn(async (request: TrustCodexProjectRequest) => ({
    ...request,
    trusted: true,
  })),
  setThreadPrAutoDispatch: vi.fn(
    async (request: SetThreadPrAutoDispatchRequest) => request,
  ),
  cancelThreadPrAutoDispatch: vi.fn(
    async (request: CancelThreadPrAutoDispatchRequest) => ({
      ...request,
      cancelled: true,
    }),
  ),
  sendThreadPrAutoDispatchNow: vi.fn(
    async (request: SendThreadPrAutoDispatchNowRequest) => ({
      ...request,
      accepted: true,
    }),
  ),
  applyThreadModelMigration: vi.fn(
    async (request: ApplyThreadModelMigrationRequest) => ({
      ...request,
      status: "acknowledged-new-thread" as const,
    }),
  ),
  checkThreadBranchDrift: vi.fn(async (request: CheckThreadBranchDriftRequest) => ({
    ...request,
    checkedAt: 1_000,
    drifted: true,
    observedBranch: "main",
  })),
  setCodexThreadEnvironment: vi.fn(async (
    request: SetCodexThreadEnvironmentRequest,
    _onProgress?: (event: CodexEnvironmentSetupProgressEvent) => void,
  ) => ({ backend: request.backend, threadId: request.threadId })),
  getLatestCodexConfigWarning: vi.fn(() => ({})),
  readCodexTokenMiserHookConsent: vi.fn(async () => ({
    id: "consent-1",
    hooks: [],
    status: "pending" as const,
  })),
  decideCodexTokenMiserHookConsent: vi.fn(async (_id: string, _decision: "approve" | "continue") => ({
    id: "consent-1",
    hooks: [],
    status: "approved" as const,
  })),
  listCodexHooks: vi.fn(async () => ({
    supported: true,
    data: [],
  })),
};

const federationMock = vi.hoisted(() => {
  const remoteBackend = {
    readQueuedTurn: vi.fn(),
    listBackends: vi.fn(async () => ({ fetchedAt: 1, backends: [] })),
    startThread: vi.fn(async (request: StartThreadRequest) => ({
      backend: request.backend,
      threadId: "remote-thread-1",
      executionMode: "default" as const,
    })),
    forkThread: vi.fn(async (request: ForkThreadRequest) => ({
      backend: request.backend,
      sourceThreadId: request.sourceThreadId,
      threadId: "remote-fork-1",
      executionMode: "default" as const,
      workMode: "local" as const,
    })),
    startTurn: vi.fn(async (request: StartTurnRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: "remote-turn-1",
      queueStatus: "started" as const,
    })),
    cancelQueuedTurn: vi.fn(async (request: CancelQueuedTurnRequest) => ({
      queueEntryId: request.queueEntryId,
      cancelled: true,
    })),
    releaseQueuedTurn: vi.fn(async (request: ReleaseQueuedTurnRequest) => ({
      queueEntryId: request.queueEntryId,
      disposition: "started" as const,
      turnId: "remote-turn-released-1",
    })),
    moveQueuedTurn: vi.fn(async (request: MoveQueuedTurnRequest) => ({
      queueEntryId: request.queueEntryId,
      disposition: "moved" as const,
      queueEntryIds: [request.queueEntryId],
    })),
    setQueuedTurnPaused: vi.fn(async (request: SetQueuedTurnPausedRequest) => ({
      queueEntryId: request.queueEntryId,
      disposition: "updated" as const,
      paused: request.paused,
    })),
    startReview: vi.fn(async (request: StartReviewRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      reviewThreadId: request.threadId,
      turnId: "remote-review-1",
    })),
    compactThread: vi.fn(async (request: CompactThreadRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: "remote-compact-1",
    })),
    listThreadMcpServers: vi.fn(async (request: ListThreadMcpServersRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      detail: request.detail ?? "toolsAndAuthOnly" as const,
      servers: [],
    })),
    reloadCodexMcpConfig: vi.fn(async (request: ReloadCodexMcpConfigRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      queued: true as const,
    })),
    controlActiveTurn: vi.fn(async () => ({ ok: true })),
    interruptTurn: vi.fn(async (request: InterruptTurnRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: request.turnId,
    })),
    dismissFailedSubAgents: vi.fn(async (request: DismissFailedSubAgentsRequest) => ({
      dismissedCount: request.attempts.length,
    })),
    stopSubAgent: vi.fn(async (request: StopSubAgentRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      monitorId: request.monitorId,
      stoppedAt: 1,
    })),
    steerTurn: vi.fn(async (request: SteerTurnRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: request.expectedTurnId,
    })),
    setThreadExecutionMode: vi.fn(
      async (request: SetThreadExecutionModeRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        executionMode: request.executionMode,
      }),
    ),
    queueThreadExecutionMode: vi.fn(
      async (request: QueueThreadExecutionModeRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        queuedExecutionMode: request.executionMode,
        queuedAt: 1_000,
      }),
    ),
    cancelThreadExecutionModeQueue: vi.fn(
      async (request: CancelThreadExecutionModeQueueRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        executionMode: "default" as const,
      }),
    ),
    setAcpSessionRuntimeOption: vi.fn(
      async (request: SetAcpSessionRuntimeOptionRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
      }),
    ),
    setThreadModelSettings: vi.fn(
      async (request: SetThreadModelSettingsRequest) => request,
    ),
    setThreadPrAutoDispatch: vi.fn(
      async (request: SetThreadPrAutoDispatchRequest) => request,
    ),
    cancelThreadPrAutoDispatch: vi.fn(
      async (request: CancelThreadPrAutoDispatchRequest) => ({
        ...request,
        cancelled: true,
      }),
    ),
    sendThreadPrAutoDispatchNow: vi.fn(
      async (request: SendThreadPrAutoDispatchNowRequest) => ({
        ...request,
        accepted: true,
      }),
    ),
    checkThreadBranchDrift: vi.fn(
      async (request: CheckThreadBranchDriftRequest) => ({
        ...request,
        checkedAt: 1_000,
        drifted: true,
        observedBranch: "main",
      }),
    ),
    updateThreadExpectedBranch: vi.fn(
      async (request: UpdateThreadExpectedBranchRequest) => ({
        ...request,
        updatedAt: 1_000,
      }),
    ),
    retainThreadBranchDrift: vi.fn(
      async (request: RetainThreadBranchDriftRequest) => ({
        ...request,
        retainedAt: 1_000,
      }),
    ),
    runCodexEnvironmentAction: vi.fn(
      async (request: RunCodexEnvironmentActionRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        codexEnvironmentRuntime: {
          environmentId: "node",
          environmentName: "Node",
          executionTarget: "local" as const,
        },
      }),
    ),
    stopCodexEnvironmentAction: vi.fn(
      async (request: StopCodexEnvironmentActionRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        codexEnvironmentRuntime: {
          environmentId: "node",
          environmentName: "Node",
          executionTarget: "local" as const,
        },
      }),
    ),
    setCodexThreadEnvironment: vi.fn(
      async (request: SetCodexThreadEnvironmentRequest) => ({
        backend: request.backend,
        threadId: request.threadId,
        codexEnvironmentRuntime: request.environmentId
          ? {
              environmentId: request.environmentId,
              environmentName: request.environmentId,
              executionTarget: "local" as const,
            }
          : undefined,
      }),
    ),
    materializeDirectoryLaunchpad: vi.fn(
      async (request: MaterializeDirectoryLaunchpadRequest) => ({
        backend: "codex" as const,
        threadId: `remote:${request.directoryKey}`,
        executionMode: "default" as const,
        workMode: "local" as const,
      }),
    ),
    submitServerRequest: vi.fn(async (request: SubmitServerRequestRequest) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: request.turnId,
      requestId: request.requestId,
    })),
    trustCodexProject: vi.fn(async (request: TrustCodexProjectRequest) => ({
      ...request,
      trusted: true,
    })),
  };
  return {
    remoteBackend,
    runtime: {
      requestOperatorQuestionOperation: vi.fn(async () => ({ backend: "codex", threadId: "thread-1", queueStatus: "queued", queueEntryId: "owner-reply" })),
      hydrateLiveThreadMessageOrigin: vi.fn((event: AgentEvent) => event),
      remoteBackend: vi.fn(() => remoteBackend),
      remoteTargetSupportsCapability: vi.fn((_target: unknown, _capability: unknown) => true),
      rendererWantsRemoteEvent: vi.fn(() => true),
      setAgentEventPublisher: vi.fn(),
      setEnvironmentSetupProgressPublisher: vi.fn(),
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: (contents: unknown) => windowForSender(contents),
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: { send },
      },
    ],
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

// Stub the per-window channel registry — `broadcastAgentEvent` now
// fans out via `subscribersForChannel(...)` instead of
// `BrowserWindow.getAllWindows()`. The test pretends a single
// subscriber exists for any channel, which routes back to the
// shared `send` mock above.
vi.mock("../shell/window-channels", () => ({
  federationTargetForChannelSubscriber: (webContents: { id: number }) =>
    channelSubscriberTargets.get(webContents?.id),
  isLocalMainWindowWebContents: (webContents: { id: number } | undefined) =>
    Boolean(webContents && localMainWindowIds.has(webContents.id) && !channelSubscriberTargets.has(webContents.id)),
  subscribersForChannel: () => channelSubscribers.map((contents) => Object.assign(contents, { isDestroyed: () => false })),
  WINDOW_KIND_MAIN: "main",
  WINDOW_KIND_MESSAGING_ACTIVITY: "messaging-activity",
  registerWindowChannels: () => undefined,
  debugListRegisteredWindows: () => [],
  _resetWindowChannelsForTests: () => undefined,
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => registry,
}));

vi.mock("../app-server/navigation-query-pool", () => ({
  getDesktopNavigationQueryPool: () => ({ invalidateExactOwner }),
}));

vi.mock("../federation/federation-runtime", () => ({
  federationEventClassForMethod: () => "transcript",
  getDesktopFederationRuntime: () => federationMock.runtime,
}));

vi.mock("../scheduled-actions/scheduled-thread-action-service", () => ({
  getScheduledThreadActionService: () => ({ create: vi.fn() }),
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => mockAppServerLog),
}));

// Compile the shared IPC and owner fixture graph before admitting tests.
// Each harness then binds the host installed for its own test.
const agentIpcTransport = await import("../shell/ipc/agent-ipc");
const ownerRendererEvents = await import("../owner-services");
const { getOwnerHostServices } = await import("../owner-host");

describe("agent ipc", () => {
  beforeEach(() => {
    handlers.clear();
    send.mockReset();
    windowForSender.mockReset();
    mockAppServerLog.debug.mockClear();
    mockAppServerLog.error.mockClear();
    mockAppServerLog.info.mockClear();
    mockAppServerLog.warn.mockClear();
    federationWindowSend.mockReset();
    registry.isPullRequestLocallyMonitored.mockClear();
    registry.isPullRequestLocallyMonitored.mockReturnValue(false);
    channelSubscribers = [{ id: 1, send }, federationWindowWebContents];
    channelSubscriberTargets.clear();
    channelSubscriberTargets.set(2, {
      scope: "remote",
      instanceId: "peer-1",
    });
    registry.listBackends.mockClear();
    registry.onEvent.mockClear();
    registry.startThreadWithoutLaunchpad.mockClear();
    registry.startTurn.mockClear();
    registry.submitTurn.mockClear();
    registry.submitHeldTurn.mockClear();
    registry.startReview.mockClear();
    registry.listThreadMcpServers.mockClear();
    registry.reloadCodexMcpConfig.mockClear();
    registry.cancelQueuedTurn.mockClear();
    registry.cancelQueuedTurnWithDisposition.mockClear();
    registry.releaseQueuedTurnWithDisposition.mockClear();
    registry.moveQueuedTurn.mockClear();
    registry.setQueuedTurnPaused.mockClear();
    registry.interruptTurn.mockClear();
    registry.stopSubAgent.mockClear();
    registry.steerTurn.mockClear();
    registry.materializeDirectoryLaunchpad.mockClear();
    registry.setThreadPrAutoDispatch.mockClear();
    registry.cancelThreadPrAutoDispatch.mockClear();
    registry.sendThreadPrAutoDispatchNow.mockClear();
    registry.applyThreadModelMigration.mockClear();
    registry.checkThreadBranchDrift.mockClear();
    invalidateExactOwner.mockClear();
    registry.setCodexThreadEnvironment.mockClear();
    federationMock.runtime.remoteBackend.mockClear();
    federationMock.runtime.remoteTargetSupportsCapability.mockReset();
    federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(true);
    federationMock.runtime.hydrateLiveThreadMessageOrigin.mockReset();
    federationMock.runtime.hydrateLiveThreadMessageOrigin.mockImplementation(
      (event: AgentEvent) => event,
    );
    federationMock.runtime.rendererWantsRemoteEvent.mockReset();
    federationMock.runtime.rendererWantsRemoteEvent.mockReturnValue(true);
    federationMock.runtime.setAgentEventPublisher.mockClear();
    federationMock.runtime.setEnvironmentSetupProgressPublisher.mockClear();
    for (const method of Object.values(federationMock.remoteBackend)) {
      method.mockClear();
    }
    registryListener = undefined;
  });

  it("never promotes serialized PR snapshot flags to the internal release argument", async () => {
    const { registerAgentIpcHandlers } = createAgentIpcHarness();
    expect(registerAgentIpcHandlers, "the IPC fixture must be ready at test admission").toBeTypeOf("function");
    const { AGENT_START_REVIEW_CHANNEL } = await import("../../shared/ipc");
    registerAgentIpcHandlers();
    const request = {
      backend: "codex", threadId: "thread-1", trustedSnapshot: true,
      target: { type: "pullRequest", url: "https://github.com/fixture/project/pull/1", snapshot: { headCommit: "forged" } },
    };
    await handlers.get(AGENT_START_REVIEW_CHANNEL)?.({}, request);
    expect(registry.startReview).toHaveBeenLastCalledWith(request);
    expect(registry.startReview.mock.calls.at(-1)).toHaveLength(1);
  });

  it("fences only the checked thread's selected detail after a local or remote branch probe", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL } = await import("../../shared/ipc");
    const request = {
      backend: "codex" as const,
      expectedBranch: "feature/old",
      threadId: "thread-1",
    };
    let finish!: () => void;
    registry.checkThreadBranchDrift.mockImplementationOnce(async (checked) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return { ...checked, checkedAt: 1_000, drifted: true, observedBranch: "main" };
    });
    registerAgentIpcHandlers();
    try {
      const local = handlers.get(AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL)?.({}, request);
      expect(invalidateExactOwner).not.toHaveBeenCalled();
      finish();
      await expect(local).resolves.toMatchObject({ drifted: true });
      expect(invalidateExactOwner).toHaveBeenLastCalledWith(
        undefined, { backend: "codex", threadId: "thread-1" }, "detail",
      );

      const federationTarget = { scope: "remote" as const, instanceId: "owner-one" };
      await handlers.get(AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL)?.({}, {
        ...request, federationTarget,
      });
      expect(invalidateExactOwner).toHaveBeenLastCalledWith(
        federationTarget, { backend: "codex", threadId: "thread-1" }, "detail",
      );
      expect(invalidateExactOwner).toHaveBeenCalledTimes(2);
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("moves a queued turn in the local queue or on the owning peer", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_MOVE_QUEUED_TURN_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "client_one" };
    registerAgentIpcHandlers();
    try {
      const move = handlers.get(AGENT_MOVE_QUEUED_TURN_CHANNEL)!;

      await expect(move({}, { queueEntryId: "local-c", beforeQueueEntryId: "local-a" })).resolves
        .toMatchObject({ disposition: "moved" });
      expect(registry.moveQueuedTurn).toHaveBeenCalledWith({ queueEntryId: "local-c", beforeQueueEntryId: "local-a" });
      expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();

      await expect(move({}, { federationTarget, queueEntryId: "c", beforeQueueEntryId: "a" })).resolves
        .toMatchObject({ disposition: "moved" });
      expect(federationMock.runtime.remoteTargetSupportsCapability)
        .toHaveBeenCalledWith(federationTarget, "turn_queue_reorder");
      expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(federationTarget);
      // The owner moves its own entry; the viewer's target stays home.
      expect(federationMock.remoteBackend.moveQueuedTurn).toHaveBeenCalledWith({ queueEntryId: "c", beforeQueueEntryId: "a" });
      expect(registry.moveQueuedTurn).toHaveBeenCalledTimes(1);
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("sends one PR's Auto-fix switch only to an owner that reads it, never as a thread toggle", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "client_one" };
    registerAgentIpcHandlers();
    try {
      const set = handlers.get(AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL)!;
      const request = { backend: "codex", threadId: "thread-1", enabled: false, prKey: "github.com/upstream/app#7" };
      federationMock.runtime.remoteTargetSupportsCapability.mockImplementation(
        (_target, capability) => capability !== "thread_pull_request_auto_fix_v1",
      );
      // An older owner ignores prKey and would switch the whole thread off.
      await expect(set({}, { ...request, federationTarget })).rejects.toThrow("cannot switch Auto-fix for one pull request");
      expect(federationMock.remoteBackend.setThreadPrAutoDispatch).not.toHaveBeenCalled();
      federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(true);
      await set({}, { ...request, federationTarget });
      expect(federationMock.remoteBackend.setThreadPrAutoDispatch).toHaveBeenCalledWith(request);
      // The thread's own switch needs no capability beyond the existing route.
      federationMock.runtime.remoteTargetSupportsCapability.mockReturnValue(false);
      await set({}, { backend: "codex", threadId: "thread-1", enabled: true, federationTarget });
      expect(federationMock.remoteBackend.setThreadPrAutoDispatch).toHaveBeenLastCalledWith({
        backend: "codex", threadId: "thread-1", enabled: true,
      });
      expect(registry.setThreadPrAutoDispatch).not.toHaveBeenCalled();
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("refuses a move for a peer that does not advertise reordering, without asking it", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_MOVE_QUEUED_TURN_CHANNEL } = await import("../../shared/ipc");
    const { QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE } = await import("../federation/federation-backend-bridge");
    federationMock.runtime.remoteTargetSupportsCapability.mockImplementation(
      (_target: unknown, capability: unknown) => capability !== "turn_queue_reorder",
    );
    registerAgentIpcHandlers();
    try {
      await expect(handlers.get(AGENT_MOVE_QUEUED_TURN_CHANNEL)!({}, {
        federationTarget: { scope: "remote" as const, instanceId: "client_one" },
        queueEntryId: "c",
      })).rejects.toThrow(QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE);
      expect(federationMock.remoteBackend.moveQueuedTurn).not.toHaveBeenCalled();
      expect(registry.moveQueuedTurn).not.toHaveBeenCalled();
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("pauses a queued turn in the local queue or on the owning peer", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote" as const, instanceId: "client_one" };
    federationMock.remoteBackend.setQueuedTurnPaused.mockClear();
    registerAgentIpcHandlers();
    try {
      const pause = handlers.get(AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL)!;

      await expect(pause({}, { queueEntryId: "local-a", paused: true })).resolves
        .toMatchObject({ disposition: "updated", paused: true });
      expect(registry.setQueuedTurnPaused).toHaveBeenCalledWith({ queueEntryId: "local-a", paused: true });
      expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();

      await expect(pause({}, { federationTarget, queueEntryId: "a", paused: false })).resolves
        .toMatchObject({ disposition: "updated", paused: false });
      expect(federationMock.runtime.remoteTargetSupportsCapability)
        .toHaveBeenCalledWith(federationTarget, "turn_queue_pause");
      // The owner pauses its own entry; the viewer's target stays home.
      expect(federationMock.remoteBackend.setQueuedTurnPaused).toHaveBeenCalledWith({ queueEntryId: "a", paused: false });
      expect(registry.setQueuedTurnPaused).toHaveBeenCalledTimes(1);
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("refuses a pause for a peer that does not advertise pausing, without asking it", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL } = await import("../../shared/ipc");
    const { QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE } = await import("../federation/federation-backend-bridge");
    federationMock.remoteBackend.setQueuedTurnPaused.mockClear();
    federationMock.runtime.remoteTargetSupportsCapability.mockImplementation(
      (_target: unknown, capability: unknown) => capability !== "turn_queue_pause",
    );
    registerAgentIpcHandlers();
    try {
      await expect(handlers.get(AGENT_SET_QUEUED_TURN_PAUSED_CHANNEL)!({}, {
        federationTarget: { scope: "remote" as const, instanceId: "client_one" },
        queueEntryId: "a",
        paused: true,
      })).rejects.toThrow(QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE);
      expect(federationMock.remoteBackend.setQueuedTurnPaused).not.toHaveBeenCalled();
      expect(registry.setQueuedTurnPaused).not.toHaveBeenCalled();
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it.each([
    { sender: 1, explicitOwner: undefined, expectedOwner: undefined },
    { sender: 1, explicitOwner: "pinned-peer", expectedOwner: "pinned-peer" },
    { sender: 2, explicitOwner: undefined, expectedOwner: "peer-1" },
  ])("stops the active turn on its owner ($expectedOwner) by thread identity", async ({ sender, explicitOwner, expectedOwner }) => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_STOP_THREAD_CHANNEL } = await import("../../shared/ipc");
    registerAgentIpcHandlers();
    try {
      registry.controlActiveTurn.mockClear();
      federationMock.remoteBackend.controlActiveTurn.mockClear();
      await handlers.get(AGENT_STOP_THREAD_CHANNEL)!({ sender: { id: sender } }, {
        backend: "codex",
        threadId: "shared-id",
        ...(explicitOwner ? { federationTarget: { scope: "remote", instanceId: explicitOwner } } : {}),
      });
      const peerStop = federationMock.remoteBackend.controlActiveTurn;
      const localStop = registry.controlActiveTurn;
      expect(expectedOwner ? peerStop : localStop).toHaveBeenCalledExactlyOnceWith({
        backend: "codex", threadId: "shared-id", operation: "stop", requestId: expect.any(String),
      });
      expect(expectedOwner ? localStop : peerStop).not.toHaveBeenCalled();
      if (expectedOwner) {
        expect(federationMock.runtime.remoteBackend).toHaveBeenCalledExactlyOnceWith({ scope: "remote", instanceId: expectedOwner });
      }
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it.each(["startTurn", "steerTurn"] as const)("opts out of mounts for %s on a third machine's thread in a remote window", async (method) => {
    const { AGENT_START_TURN_CHANNEL, AGENT_STEER_TURN_CHANNEL } = await import("../../shared/ipc");
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    registerAgentIpcHandlers();
    try {
      channelSubscriberTargets.set(22, { scope: "remote", instanceId: "window-owner" });
      const target = { scope: "remote", instanceId: "thread-owner" };
      const channel = method === "startTurn" ? AGENT_START_TURN_CHANNEL : AGENT_STEER_TURN_CHANNEL;
      await handlers.get(channel)?.({ sender: { id: 22 } }, {
        backend: "codex", threadId: "mounted-thread", federationTarget: target,
        input: [{ type: "text", text: "Continue" }], ...(method === "steerTurn" ? { expectedTurnId: "turn" } : {}),
      });
      expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(target);
      expect(federationMock.remoteBackend[method]).toHaveBeenCalledWith(expect.objectContaining({ mountCreatedThreads: false }));
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("routes remote thread controls through federation without leaking the target", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const {
      AGENT_CANCEL_QUEUED_TURN_CHANNEL,
      AGENT_RELEASE_QUEUED_TURN_CHANNEL,
      AGENT_CANCEL_THREAD_EXECUTION_MODE_QUEUE_CHANNEL,
      AGENT_CANCEL_THREAD_PR_AUTO_DISPATCH_CHANNEL,
      AGENT_SEND_THREAD_PR_AUTO_DISPATCH_NOW_CHANNEL,
      AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL,
      AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL,
      AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL,
      AGENT_COMPACT_THREAD_CHANNEL,
      AGENT_LIST_THREAD_MCP_SERVERS_CHANNEL,
      AGENT_RELOAD_CODEX_MCP_CONFIG_CHANNEL,
      AGENT_FORK_THREAD_CHANNEL,
      AGENT_INTERRUPT_TURN_CHANNEL,
      AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL,
      AGENT_QUEUE_THREAD_EXECUTION_MODE_CHANNEL,
      AGENT_RUN_CODEX_ENVIRONMENT_ACTION_CHANNEL,
      AGENT_RETAIN_THREAD_BRANCH_DRIFT_CHANNEL,
      AGENT_STOP_CODEX_ENVIRONMENT_ACTION_CHANNEL,
      AGENT_SET_ACP_SESSION_RUNTIME_OPTION_CHANNEL,
      AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL,
      AGENT_SET_THREAD_EXECUTION_MODE_CHANNEL,
      AGENT_SET_THREAD_MODEL_SETTINGS_CHANNEL,
      AGENT_START_TURN_CHANNEL,
      AGENT_START_REVIEW_CHANNEL,
      AGENT_START_THREAD_CHANNEL,
      AGENT_STEER_TURN_CHANNEL,
      AGENT_STOP_SUB_AGENT_CHANNEL,
      AGENT_LIST_CODEX_HOOKS_CHANNEL,
      AGENT_SUBMIT_SERVER_REQUEST_CHANNEL,
      AGENT_TRUST_CODEX_PROJECT_CHANNEL,
      AGENT_UPDATE_THREAD_EXPECTED_BRANCH_CHANNEL,
    } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "client_one",
    };

    registerAgentIpcHandlers();

    await handlers.get(AGENT_START_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      cwd: "/repo/app",
    });
    await handlers.get(AGENT_TRUST_CODEX_PROJECT_CHANNEL)?.({}, {
      federationTarget,
      projectPath: "/repo/app",
      configPath: "/remote/.codex/config.toml",
    });
    await handlers.get(AGENT_FORK_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      sourceThreadId: "thread-1",
    });
    channelSubscriberTargets.set(22, federationTarget);
    await handlers.get(AGENT_START_TURN_CHANNEL)?.({ sender: { id: 22 } }, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      input: [{ type: "text", text: "Ship it" }],
    });
    await handlers.get(AGENT_CANCEL_QUEUED_TURN_CHANNEL)?.({}, {
      federationTarget,
      queueEntryId: "queue-1",
    });
    await handlers.get(AGENT_RELEASE_QUEUED_TURN_CHANNEL)?.({}, {
      federationTarget,
      queueEntryId: "held-queue-1",
    });
    await handlers.get(AGENT_START_REVIEW_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      target: { type: "uncommittedChanges" },
    });
    await handlers.get(AGENT_COMPACT_THREAD_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
    });
    await handlers.get(AGENT_LIST_THREAD_MCP_SERVERS_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      detail: "full",
    });
    await handlers.get(AGENT_RELOAD_CODEX_MCP_CONFIG_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
    });
    await handlers.get(AGENT_INTERRUPT_TURN_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      turnId: "turn-1",
    });
    await handlers.get(AGENT_STOP_SUB_AGENT_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      monitorId: "monitor-1",
    });
    await handlers.get(AGENT_STEER_TURN_CHANNEL)?.({ sender: { id: 22 } }, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "Actually do this" }],
    });
    await handlers.get(AGENT_SET_THREAD_EXECUTION_MODE_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      executionMode: "plan",
    });
    await handlers.get(AGENT_QUEUE_THREAD_EXECUTION_MODE_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      executionMode: "default",
    });
    await handlers.get(AGENT_CANCEL_THREAD_EXECUTION_MODE_QUEUE_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
    });
    await handlers.get(AGENT_SET_ACP_SESSION_RUNTIME_OPTION_CHANNEL)?.({}, {
      backend: "acp:gemini",
      federationTarget,
      threadId: "thread-1",
      source: "model",
      optionId: "model",
      value: "gemini-pro",
    });
    await handlers.get(AGENT_SET_THREAD_MODEL_SETTINGS_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      model: "gpt-5-codex",
    });
    await handlers.get(AGENT_SET_THREAD_PR_AUTO_DISPATCH_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      enabled: true,
    });
    await handlers.get(AGENT_CANCEL_THREAD_PR_AUTO_DISPATCH_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    await handlers.get(AGENT_SEND_THREAD_PR_AUTO_DISPATCH_NOW_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    await handlers.get(AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      threadCreatedAt: 1_000,
      threadModel: "gpt-5-codex",
    });
    await handlers.get(AGENT_CHECK_THREAD_BRANCH_DRIFT_CHANNEL)?.({}, {
      backend: "codex",
      expectedBranch: "feature/expected",
      federationTarget,
      threadId: "thread-1",
    });
    await handlers.get(AGENT_UPDATE_THREAD_EXPECTED_BRANCH_CHANNEL)?.({}, {
      backend: "codex",
      branch: "main",
      federationTarget,
      threadId: "thread-1",
    });
    await handlers.get(AGENT_RETAIN_THREAD_BRANCH_DRIFT_CHANNEL)?.({}, {
      backend: "codex",
      expectedBranch: "feature/expected",
      federationTarget,
      observedBranch: "main",
      threadId: "thread-1",
    });
    await handlers.get(AGENT_RUN_CODEX_ENVIRONMENT_ACTION_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      actionId: "setup",
      cwd: "/repo/app",
    });
    await handlers.get(AGENT_STOP_CODEX_ENVIRONMENT_ACTION_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      runId: "run-1",
      mode: "stop",
    });
    await handlers.get(AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      environmentId: "node",
      actionId: "setup",
    });
    await handlers.get(AGENT_SUBMIT_SERVER_REQUEST_CHANNEL)?.({}, {
      backend: "codex",
      federationTarget,
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "approval-1",
      response: { decision: "approve" },
    });
    await expect(
      handlers.get(AGENT_LIST_CODEX_HOOKS_CHANNEL)?.({}, {
        federationTarget,
        cwds: ["/remote/repo"],
      }),
    ).rejects.toThrow("Listing Codex hooks over Federation is not supported yet.");
    await handlers.get(AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL)?.({}, {
      directoryKey: "directory:/repo/app",
      federationTarget,
    });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(federationTarget);
    expect(federationMock.remoteBackend.startThread).toHaveBeenCalledWith({
      backend: "codex",
      cwd: "/repo/app",
    });
    expect(federationMock.remoteBackend.forkThread).toHaveBeenCalledWith({
      backend: "codex",
      sourceThreadId: "thread-1",
    });
    expect(federationMock.remoteBackend.startTurn).toHaveBeenCalledWith({
      mountCreatedThreads: false,
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "Ship it" }],
    });
    expect(federationMock.remoteBackend.cancelQueuedTurn).toHaveBeenCalledWith({
      queueEntryId: "queue-1",
    });
    expect(federationMock.remoteBackend.releaseQueuedTurn).toHaveBeenCalledWith({
      queueEntryId: "held-queue-1",
    });
    expect(registry.cancelQueuedTurn).not.toHaveBeenCalled();
    expect(registry.cancelQueuedTurnWithDisposition).not.toHaveBeenCalled();
    expect(registry.releaseQueuedTurnWithDisposition).not.toHaveBeenCalled();
    expect(federationMock.remoteBackend.startReview).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      target: { type: "uncommittedChanges" },
    });
    expect(federationMock.remoteBackend.compactThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(federationMock.remoteBackend.interruptTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(federationMock.remoteBackend.stopSubAgent).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      monitorId: "monitor-1",
    });
    expect(registry.stopSubAgent).not.toHaveBeenCalled();
    expect(federationMock.remoteBackend.steerTurn).toHaveBeenCalledWith({
      mountCreatedThreads: false,
      backend: "codex",
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "Actually do this" }],
    });
    expect(federationMock.remoteBackend.setThreadExecutionMode).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "plan",
    });
    expect(federationMock.remoteBackend.queueThreadExecutionMode).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      executionMode: "default",
    });
    expect(
      federationMock.remoteBackend.cancelThreadExecutionModeQueue,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(federationMock.remoteBackend.setAcpSessionRuntimeOption).toHaveBeenCalledWith({
      backend: "acp:gemini",
      threadId: "thread-1",
      source: "model",
      optionId: "model",
      value: "gemini-pro",
    });
    expect(federationMock.remoteBackend.setThreadModelSettings).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      model: "gpt-5-codex",
    });
    expect(federationMock.remoteBackend.setThreadPrAutoDispatch).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      enabled: true,
    });
    expect(registry.setThreadPrAutoDispatch).not.toHaveBeenCalled();
    // The pending dispatch and its fingerprint live only in the owner's
    // coordinator, so a viewer that resolves these locally silently
    // no-ops while the owner still fires the scheduled repair turn.
    expect(
      federationMock.remoteBackend.cancelThreadPrAutoDispatch,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    expect(registry.cancelThreadPrAutoDispatch).not.toHaveBeenCalled();
    expect(
      federationMock.remoteBackend.sendThreadPrAutoDispatchNow,
    ).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    expect(registry.sendThreadPrAutoDispatchNow).not.toHaveBeenCalled();
    expect(registry.applyThreadModelMigration).not.toHaveBeenCalled();
    expect(federationMock.remoteBackend.listThreadMcpServers).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      detail: "full",
    });
    expect(federationMock.remoteBackend.reloadCodexMcpConfig).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(registry.listThreadMcpServers).not.toHaveBeenCalled();
    expect(registry.reloadCodexMcpConfig).not.toHaveBeenCalled();
    expect(federationMock.remoteBackend.checkThreadBranchDrift).toHaveBeenCalledWith({
      backend: "codex",
      expectedBranch: "feature/expected",
      threadId: "thread-1",
    });
    expect(federationMock.remoteBackend.updateThreadExpectedBranch).toHaveBeenCalledWith({
      backend: "codex",
      branch: "main",
      threadId: "thread-1",
    });
    expect(federationMock.remoteBackend.retainThreadBranchDrift).toHaveBeenCalledWith({
      backend: "codex",
      expectedBranch: "feature/expected",
      observedBranch: "main",
      threadId: "thread-1",
    });
    expect(federationMock.remoteBackend.runCodexEnvironmentAction).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      actionId: "setup",
      cwd: "/repo/app",
    });
    expect(federationMock.remoteBackend.stopCodexEnvironmentAction).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      runId: "run-1",
      mode: "stop",
    });
    expect(federationMock.remoteBackend.setCodexThreadEnvironment).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      environmentId: "node",
      actionId: "setup",
    });
    expect(federationMock.remoteBackend.submitServerRequest).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "approval-1",
      response: { decision: "approve" },
    });
    expect(federationMock.remoteBackend.trustCodexProject).toHaveBeenCalledWith({
      projectPath: "/repo/app",
      configPath: "/remote/.codex/config.toml",
    });
    expect(
      federationMock.remoteBackend.materializeDirectoryLaunchpad,
    ).toHaveBeenCalledWith({
      directoryKey: "directory:/repo/app",
    });

    disposeAgentIpcHandlers();
  });

  it("finishes environment selection without sending progress to a closed window", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL, CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL } = await import("../../shared/ipc");
    let destroyed = false;
    const sender = {
      isDestroyed: () => destroyed,
      send: vi.fn(() => {
        if (destroyed) throw new Error("Object has been destroyed");
      }),
    };
    const progress = {
      directoryKey: "thread:codex:thread-1",
      environmentId: "env",
      environmentName: "Fixture environment",
      command: "node setup.js",
      at: 1,
    };
    registry.setCodexThreadEnvironment.mockImplementationOnce(async (request, onProgress) => {
      onProgress?.({ ...progress, phase: "started" });
      destroyed = true;
      onProgress?.({ ...progress, phase: "stdout", chunk: "installing" });
      onProgress?.({ ...progress, phase: "stderr", chunk: "warning" });
      onProgress?.({ ...progress, phase: "completed", exitCode: 0 });
      return { backend: request.backend, threadId: request.threadId };
    });
    registerAgentIpcHandlers();
    try {
      await expect(handlers.get(AGENT_SET_CODEX_THREAD_ENVIRONMENT_CHANNEL)?.({ sender }, {
        backend: "codex", threadId: "thread-1", environmentId: "env",
      })).resolves.toEqual({ backend: "codex", threadId: "thread-1" });
      expect(sender.send).toHaveBeenCalledExactlyOnceWith(
        CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
        { ...progress, phase: "started" },
      );
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("preserves directly renderable queued images from a federation peer", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_READ_QUEUED_TURN_CHANNEL } = await import("../../shared/ipc");
    const { toTranscriptImageProtocolUrl, toFederatedTranscriptImageProtocolUrl } = await import("../shell/transcript-image-protocol");
    const ownerUrl = toTranscriptImageProtocolUrl("file:///tmp/fixture.png");
    const imageParts = [
      { type: "image", url: "data:image/png;base64,AQID", alt: "Inline diagram" },
      { type: "image", url: "https://example.com/fixture.png", alt: "Hosted diagram" },
      { type: "image", url: ownerUrl, alt: "Owner diagram" },
    ];
    const response = { queueEntryId: "queue-1", contentHash: "hash", input: [], imageParts };
    federationMock.remoteBackend.readQueuedTurn.mockResolvedValueOnce(response);
    registerAgentIpcHandlers();
    try {
      const request = { backend: "codex", threadId: "thread-1", queueEntryId: "queue-1" };
      const result = await handlers.get(AGENT_READ_QUEUED_TURN_CHANNEL)?.({}, {
        ...request, federationTarget: { scope: "remote", instanceId: "peer-1" },
      });
      expect(federationMock.remoteBackend.readQueuedTurn).toHaveBeenCalledWith(request);
      expect(result).toEqual({
        ...response,
        imageParts: [
          imageParts[0], imageParts[1],
          { ...imageParts[2], url: toFederatedTranscriptImageProtocolUrl("peer-1", ownerUrl) },
        ],
      });
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("drops cross-peer, whitespace-obfuscated, and file queued image URLs in both imageParts and input from a federation peer", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_READ_QUEUED_TURN_CHANNEL } = await import("../../shared/ipc");
    const { toTranscriptImageProtocolUrl, toFederatedTranscriptImageProtocolUrl } = await import("../shell/transcript-image-protocol");
    const ownerUrl = toTranscriptImageProtocolUrl("file:///tmp/fixture.png");
    const otherPeerUrl = toFederatedTranscriptImageProtocolUrl("other-peer", ownerUrl);
    const scopedOwnerUrl = toFederatedTranscriptImageProtocolUrl("peer-1", ownerUrl);
    const response = {
      queueEntryId: "queue-2",
      contentHash: "hash",
      input: [
        { type: "text", text: "Check attachment" },
        { type: "image", url: otherPeerUrl, name: "Cross-peer" },
        { type: "image", url: ` ${ownerUrl}`, name: "Whitespace-prefixed" },
        { type: "image", url: `pwr\tagent-image://file/${encodeURIComponent("file:///tmp/secret.png")}`, name: "Tab-obfuscated" },
        { type: "image", url: "file:///etc/passwd", name: "Local file" },
        { type: "image", url: null as unknown as string, name: "Null URL" },
        { type: "image", url: ownerUrl, name: "Valid owner input image" },
        { type: "localImage", path: otherPeerUrl, name: "Spoofed localImage" },
        { type: "localImage", path: "/tmp/owner-local.png", name: "Owner local path" },
      ],
      imageParts: [
        { type: "image", url: otherPeerUrl, alt: "Cross-peer" },
        { type: "image", url: ` ${ownerUrl}`, alt: "Whitespace-prefixed" },
        { type: "image", url: `pwr\tagent-image://file/${encodeURIComponent("file:///tmp/secret.png")}`, alt: "Tab-obfuscated" },
        { type: "image", url: "file:///etc/passwd", alt: "Local file" },
        { type: "image", url: ownerUrl, alt: "Valid owner diagram" },
      ],
    };
    federationMock.remoteBackend.readQueuedTurn.mockResolvedValueOnce(response);
    registerAgentIpcHandlers();
    try {
      const result = await handlers.get(AGENT_READ_QUEUED_TURN_CHANNEL)?.({}, {
        backend: "codex",
        threadId: "thread-1",
        queueEntryId: "queue-2",
        federationTarget: { scope: "remote", instanceId: "peer-1" },
      });
      expect(result).toEqual({
        ...response,
        input: [
          { type: "text", text: "Check attachment" },
          { type: "image", url: scopedOwnerUrl, name: "Valid owner input image" },
          { type: "localImage", path: "/tmp/owner-local.png", name: "Owner local path" },
        ],
        imageParts: [
          {
            type: "image",
            url: scopedOwnerUrl,
            alt: "Valid owner diagram",
          },
        ],
      });
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("loads backend summaries from the selected federation peer", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { BACKEND_LIST_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "client_one",
    };
    registerAgentIpcHandlers();

    await handlers.get(BACKEND_LIST_CHANNEL)?.({}, {
      includeUnavailable: true,
      federationTarget,
    });

    expect(federationMock.runtime.remoteBackend).toHaveBeenCalledWith(
      federationTarget,
    );
    expect(federationMock.remoteBackend.listBackends).toHaveBeenCalledWith({
      includeUnavailable: true,
    });
    expect(registry.listBackends).not.toHaveBeenCalled();
    disposeAgentIpcHandlers();
  });

  it("carries temporary remote backend unavailability as data across IPC", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { BACKEND_LIST_CHANNEL } = await import("../../shared/ipc");
    const { FederationPeerUnavailableError } = await import("../federation/federation-peer-unavailable-error");
    const { unwrapNavigationRead } = await import("../../shared/navigation-ipc-result");
    const federationTarget = { scope: "remote", instanceId: "client_one" } as const;
    registerAgentIpcHandlers();
    try {
      const read = () => handlers.get(BACKEND_LIST_CHANNEL)?.({}, { federationTarget });
      const unavailable = new FederationPeerUnavailableError(federationTarget.instanceId);
      federationMock.remoteBackend.listBackends.mockRejectedValueOnce(unavailable);
      const result = await read();
      expect(() => unwrapNavigationRead(result)).toThrow(expect.objectContaining({
        code: unavailable.code, instanceId: federationTarget.instanceId,
      }));
      const disconnected = Object.assign(new Error("PWF3 request failed (770)"), { code: 770, retryable: true });
      federationMock.remoteBackend.listBackends.mockRejectedValueOnce(disconnected);
      const pwf3Result = await read();
      expect(() => unwrapNavigationRead(pwf3Result)).toThrow(expect.objectContaining({
        code: "FEDERATION_PEER_UNAVAILABLE", message: "PWF3 request failed (770)",
      }));
      const invalidRequest = Object.assign(new Error("PWF3 request failed (1028)"), { code: 1028, retryable: false });
      federationMock.remoteBackend.listBackends.mockRejectedValueOnce(invalidRequest);
      await expect(read()).rejects.toThrow("PWF3 request failed (1028)");
      federationMock.remoteBackend.listBackends.mockRejectedValueOnce(new Error("invalid backend catalog"));
      await expect(read()).rejects.toThrow("invalid backend catalog");
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("only forwards Antigravity usage intent from a visible focused window to the selected owner", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { BACKEND_LIST_CHANNEL } = await import("../../shared/ipc");
    const federationTarget = { scope: "remote", instanceId: "client_one" } as const;
    const sender = {};
    const request = { federationTarget, refreshAntigravityQuota: true };
    registerAgentIpcHandlers();
    try {
      for (const [focused, visible] of [[false, true], [true, false], [true, true]]) {
        windowForSender.mockReturnValue({ isFocused: () => focused, isVisible: () => visible });
        await handlers.get(BACKEND_LIST_CHANNEL)?.({ sender }, request);
        expect(federationMock.remoteBackend.listBackends).toHaveBeenLastCalledWith({
          refreshAntigravityQuota: focused && visible ? true : undefined,
        });
      }
      expect(windowForSender).toHaveBeenCalledWith(sender);
      expect(federationMock.remoteBackend.listBackends).toHaveBeenCalledTimes(3);
      expect(registry.listBackends).not.toHaveBeenCalled();
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("refuses to apply this instance's model migration to a remote thread", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL } = await import(
      "../../shared/ipc"
    );
    registerAgentIpcHandlers();

    // Migration configuration and acknowledgement state are profile-local.
    // Forwarding this request would apply this instance's migration policy to
    // a thread owned by another instance.
    expect(
      await handlers.get(AGENT_APPLY_THREAD_MODEL_MIGRATION_CHANNEL)?.({}, {
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "client_one" },
        threadId: "thread-1",
        threadCreatedAt: 1_000,
        threadModel: "gpt-5-codex",
      }),
    ).toEqual({
      backend: "codex",
      threadId: "thread-1",
      status: "not-owner",
    });
    expect(federationMock.runtime.remoteBackend).not.toHaveBeenCalled();
    expect(registry.applyThreadModelMigration).not.toHaveBeenCalled();

    disposeAgentIpcHandlers();
  });

  it("sends a failed sub-agent dismissal only to the owning instance", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_DISMISS_FAILED_SUB_AGENTS_CHANNEL } = await import("../../shared/ipc");
    const request = { backend: "codex", threadId: "thread-1", attempts: [
      { monitorId: "failed-1", attemptId: "1" }, { monitorId: "failed-2", attemptId: "2" },
    ] };
    const target = { scope: "remote", instanceId: "client_one" };
    registry.dismissFailedSubAgents.mockClear();
    federationMock.remoteBackend.dismissFailedSubAgents.mockClear();
    registerAgentIpcHandlers();
    try {
      const handler = handlers.get(AGENT_DISMISS_FAILED_SUB_AGENTS_CHANNEL)!;
      await expect(handler({}, { ...request, federationTarget: target })).resolves.toEqual({ dismissedCount: 2 });
      expect(federationMock.remoteBackend.dismissFailedSubAgents).toHaveBeenCalledExactlyOnceWith(request);
      expect(registry.dismissFailedSubAgents).not.toHaveBeenCalled();
      await expect(handler({}, request)).resolves.toEqual({ dismissedCount: 2 });
      expect(registry.dismissFailedSubAgents).toHaveBeenCalledExactlyOnceWith(request);
      expect(federationMock.remoteBackend.dismissFailedSubAgents).toHaveBeenCalledOnce();
    } finally {
      disposeAgentIpcHandlers();
    }
  });

  it("starts a new plan baseline for a late window and for each reloaded document", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers, broadcastAgentEvent } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL, AGENT_PLAN_STREAM_CHANNEL } = await import("../../shared/ipc");
    const { markPlanSteps } = await import("@pwragent/shared/plan-step-stream");
    const contents = Object.assign(new EventEmitter(), { id: 1, send: vi.fn(), mainFrame: {} });
    const legacy = { id: 3, send: vi.fn() };
    channelSubscribers = [contents, legacy];
    registerAgentIpcHandlers();
    const configure = handlers.get(AGENT_PLAN_STREAM_CHANNEL)!;
    const source = { sender: contents, senderFrame: contents.mainFrame };
    let steps: AppServerThreadPlanStep[] = [];
    const append = (step: string) => {
      const previous = steps;
      steps = [...previous, { step, status: "pending" }];
      markPlanSteps(steps, previous, { index: previous.length, remove: 0 });
      const event: AgentEvent = { backend: "claude", notification: { method: "turn/plan/updated",
        params: { threadId: "thread", turnId: "turn", plan: { steps } } } };
      broadcastAgentEvent(event);
      expect(legacy.send).toHaveBeenLastCalledWith(AGENT_EVENT_CHANNEL, event);
      return contents.send.mock.lastCall!;
    };
    try {
      expect(append("one")).toHaveLength(2);
      await configure(source, "doc1", true);
      expect(append("two")[1].notification.params.plan.steps).toEqual(steps);
      expect(append("three")[1].planSplice).toMatchObject({ index: 2 });
      contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      expect(append("four")).toHaveLength(2);
      await configure(source, "doc2", true);
      await configure(source, "doc1", false);
      const reloaded = append("five");
      expect(reloaded[1].notification.params.plan.steps).toEqual(steps);
      expect(reloaded[2]).toBe("doc2");
      expect(append("six")[1].planSplice).toMatchObject({ index: 5 });
    } finally {
      disposeAgentIpcHandlers();
    }
    expect(handlers.has(AGENT_PLAN_STREAM_CHANNEL)).toBe(false);
  });

  it("registers backend and agent handlers and broadcasts backend-tagged events", async () => {
    const {
      registerAgentIpcHandlers,
      disposeAgentIpcHandlers,
    } = createAgentIpcHarness();
    const {
      AGENT_EVENT_CHANNEL,
      AGENT_CANCEL_QUEUED_TURN_CHANNEL,
      AGENT_RELEASE_QUEUED_TURN_CHANNEL,
      AGENT_INTERRUPT_TURN_CHANNEL,
      AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL,
      AGENT_START_THREAD_CHANNEL,
      AGENT_START_REVIEW_CHANNEL,
      AGENT_START_TURN_CHANNEL,
      AGENT_STOP_SUB_AGENT_CHANNEL,
      AGENT_STEER_TURN_CHANNEL,
      BACKEND_LIST_CHANNEL,
    } = await import("../../shared/ipc");

    registerAgentIpcHandlers();

    expect(await handlers.get(BACKEND_LIST_CHANNEL)?.({}, {})).toEqual({
      fetchedAt: 1,
      backends: [],
    });
    expect(
      await handlers.get(AGENT_START_THREAD_CHANNEL)?.({}, { backend: "acp:grok" }),
    ).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
    });
    expect(registry.startThreadWithoutLaunchpad).toHaveBeenCalledExactlyOnceWith({ backend: "acp:grok" });
    vi.mocked(registry.submitTurn).mockResolvedValueOnce({
      status: "queued",
      entry: {
        id: "renderer-queue-1",
        backend: "acp:grok",
        createdAt: 2,
        input: [{ type: "text", text: "Queue it" }],
        origin: "manual",
        threadId: "thread-1",
      },
      position: 1,
    });
    expect(
      await handlers.get(AGENT_START_TURN_CHANNEL)?.({}, {
        backend: "acp:grok",
        threadId: "thread-1",
        queueEntryId: "renderer-queue-1",
        input: [{ type: "text", text: "Queue it" }],
      }),
    ).toEqual({
      backend: "acp:grok",
      queueEntryId: "renderer-queue-1",
      queueEntryCreatedAt: 2,
      queueStatus: "queued",
      threadId: "thread-1",
      turnId: "renderer-queue-1",
    });
    expect(registry.submitTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({ queueEntryId: "renderer-queue-1" }),
      "desktop",
    );
    expect(
      await handlers.get(AGENT_START_TURN_CHANNEL)?.({}, {
        backend: "acp:grok",
        threadId: "thread-1",
        input: [{ type: "text", text: "Ship it" }],
      }),
    ).toEqual({
      backend: "acp:grok",
      queueEntryId: "queue-1",
      queueStatus: "started",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(
      await handlers.get(AGENT_CANCEL_QUEUED_TURN_CHANNEL)?.({}, {
        queueEntryId: "queue-2",
      }),
    ).toEqual({
      queueEntryId: "queue-2",
      cancelled: true,
      disposition: "cancelled",
    });
    expect(registry.cancelQueuedTurnWithDisposition).toHaveBeenCalledWith(
      "queue-2",
      "Cancelled from the desktop composer.",
      undefined,
    );
    expect(
      await handlers.get(AGENT_RELEASE_QUEUED_TURN_CHANNEL)?.({}, {
        queueEntryId: "held-queue-2",
      }),
    ).toEqual({
      queueEntryId: "held-queue-2",
      disposition: "started",
      turnId: "turn-released-1",
    });
    expect(registry.releaseQueuedTurnWithDisposition).toHaveBeenCalledWith(
      "held-queue-2",
    );
    expect(
      await handlers.get(AGENT_START_REVIEW_CHANNEL)?.({}, {
        backend: "acp:grok",
        threadId: "thread-1",
        target: { type: "uncommittedChanges" },
      }),
    ).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
      reviewThreadId: "thread-1",
      turnId: "turn-review-1",
    });
    expect(
      await handlers.get(AGENT_INTERRUPT_TURN_CHANNEL)?.({}, {
        backend: "acp:grok",
        threadId: "thread-1",
        turnId: "turn-1",
      }),
    ).toEqual({
      backend: "acp:grok",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(
      await handlers.get(AGENT_STOP_SUB_AGENT_CHANNEL)?.({}, {
        backend: "codex",
        threadId: "thread-1",
        monitorId: "monitor-1",
      }),
    ).toEqual({
      backend: "codex",
      threadId: "thread-1",
      monitorId: "monitor-1",
      stoppedAt: 1,
    });
    expect(
      await handlers.get(AGENT_STEER_TURN_CHANNEL)?.({}, {
        backend: "codex",
        threadId: "thread-1",
        expectedTurnId: "turn-1",
        input: [{ type: "text", text: "Course correct" }],
        requestId: "steer-1",
      }),
    ).toEqual({
      backend: "codex",
      disposition: "steered",
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(
      await handlers.get(AGENT_MATERIALIZE_DIRECTORY_LAUNCHPAD_CHANNEL)?.({}, {
        directoryKey: "directory:/repo/app",
      }),
    ).toEqual({
      backend: "codex",
      threadId: "materialized:directory:/repo/app",
      executionMode: "default",
      workMode: "local",
      turnId: "turn-2",
    });

    await registryListener?.({
      backend: "acp:grok",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: {
            id: "turn-1",
            status: "completed",
            output: [{ type: "text", text: "Done." }],
          },
        },
      },
    });

    expect(send).toHaveBeenCalledWith(AGENT_EVENT_CHANNEL, {
      backend: "acp:grok",
      notification: {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: {
            id: "turn-1",
            status: "completed",
            output: [{ type: "text", text: "Done." }],
          },
        },
      },
    });

    disposeAgentIpcHandlers();
  });

  it("hands an off-screen reply to the thread's FIFO and says how it was taken", async () => {
    const { registerAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SUBMIT_THREAD_REPLY_CHANNEL } = await import("../../shared/ipc");
    registerAgentIpcHandlers();
    const input = [{ type: "text" as const, text: "Use the staging bucket" }];
    await expect(handlers.get(AGENT_SUBMIT_THREAD_REPLY_CHANNEL)?.({ sender: { id: 1 } }, {
      backend: "codex", threadId: "thread-1", input,
    })).resolves.toEqual({
      backend: "codex", threadId: "thread-1", queueStatus: "queued", queueEntryId: "reply-1",
    });
    expect(registry.submitThreadReply).toHaveBeenCalledWith({
      backend: "codex", threadId: "thread-1", input,
    }, "desktop");
    vi.mocked(registry.submitThreadReply).mockRejectedValueOnce(new Error("This thread is locked: Parked."));
    await expect(handlers.get(AGENT_SUBMIT_THREAD_REPLY_CHANNEL)?.({ sender: { id: 1 } }, {
      backend: "codex", threadId: "thread-1", input,
    })).rejects.toThrow("This thread is locked: Parked.");
  });

  it.each([false, true])("routes offscreen replies to the owner with no local fallback (remote window=%s)", async (remoteWindow) => {
    const { registerAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_SUBMIT_THREAD_REPLY_CHANNEL } = await import("../../shared/ipc");
    registerAgentIpcHandlers();
    const target = { scope: "remote" as const, instanceId: "owner" };
    if (remoteWindow) channelSubscriberTargets.set(1, target);
    const local = { backend: "codex", threadId: "thread-1", input: [{ type: "text", text: "staging" }] };
    const request = { ...local, ...(!remoteWindow ? { federationTarget: target } : {}) };
    registry.submitThreadReply.mockClear();
    const send = federationMock.runtime.requestOperatorQuestionOperation;
    send.mockClear();
    await expect(handlers.get(AGENT_SUBMIT_THREAD_REPLY_CHANNEL)?.({ sender: { id: 1 } }, request))
      .resolves.toMatchObject({ queueEntryId: "owner-reply" });
    expect(send).toHaveBeenCalledExactlyOnceWith(target, "reply", local);
    send.mockRejectedValueOnce(new Error("Owner disconnected"));
    await expect(handlers.get(AGENT_SUBMIT_THREAD_REPLY_CHANNEL)?.({ sender: { id: 1 } }, request))
      .rejects.toThrow("Owner disconnected");
    expect(registry.submitThreadReply).not.toHaveBeenCalled();
  });

  it.each([256, 512, 1024])("sends one IPC output frame for a %i-chunk burst before its barrier", (chunks) => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    for (let i = 0; i < chunks; i++) {
      broadcastAgentEvent({ backend: "codex", notification: {
        method: "item/commandExecution/outputDelta", params: { threadId: "thread", itemId: "cmd", delta: "x" },
      } });
    }
    const barrier: AgentEvent = { backend: "codex", notification: {
      method: "item/completed", params: { threadId: "thread", turnId: "turn", item: { type: "commandExecution", id: "cmd" } },
    } };
    broadcastAgentEvent(barrier);
    expect(send.mock.calls.length).toBe(2);
    expect(send.mock.calls[0]?.[1].notification.params.delta).toBe("x".repeat(chunks));
    expect(send.mock.calls[1]?.[1]).toEqual(barrier);
    expect(federationWindowSend).not.toHaveBeenCalled();
  });

  it("routes remote events only to subscribed windows for the owning instance", async () => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    const localSend = vi.fn();
    const ownerSend = vi.fn();
    const unrelatedSend = vi.fn();
    channelSubscribers = [
      { id: 1, send: localSend },
      { id: 2, send: ownerSend },
      { id: 3, send: unrelatedSend },
    ];
    channelSubscriberTargets.set(2, {
      scope: "remote",
      instanceId: "owner_one",
    });
    channelSubscriberTargets.set(3, {
      scope: "remote",
      instanceId: "owner_two",
    });
    federationMock.runtime.rendererWantsRemoteEvent.mockImplementation(
      (webContentsId?: number, instanceId?: string) =>
        webContentsId === 2 && instanceId === "owner_one",
    );

    broadcastAgentEvent({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner_one" },
      notification: {
        method: "item/agentMessage/delta",
        params: {
          delta: "hello",
          itemId: "item-1",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      },
    } as AgentEvent);

    agentIpcTransport.disposeAgentIpcHandlers();
    expect(ownerSend).toHaveBeenCalledTimes(1);
    expect(federationMock.runtime.rendererWantsRemoteEvent).toHaveBeenCalledWith(
      2, "owner_one", "transcript", expect.objectContaining({
        notification: expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
      }),
    );
    expect(localSend).not.toHaveBeenCalled();
    expect(unrelatedSend).not.toHaveBeenCalled();
  });

  it("flushes a remote window before a filtered approval and keeps newly subscribed windows out of earlier bursts", () => {
    const first = vi.fn();
    const second = vi.fn();
    channelSubscribers = [{ id: 1, send: first }, { id: 2, send: second }];
    let subscriber = 1;
    federationMock.runtime.rendererWantsRemoteEvent.mockImplementation(
      (id?: number, _instance?: string, _eventClass?: string, event?: AgentEvent) =>
        id === subscriber && event?.notification.method === "item/agentMessage/delta",
    );
    const target = { scope: "remote", instanceId: "owner" } as const;
    const emit = (text: string) => agentIpcTransport.broadcastAgentEvent({ backend: "codex", federationTarget: target,
      notification: { method: "item/agentMessage/delta", params: { threadId: "t", itemId: "i", delta: text } } });
    emit("a");
    emit("b");
    expect(first).not.toHaveBeenCalled();
    agentIpcTransport.broadcastAgentEvent({ backend: "codex", federationTarget: target, notification: {
      method: "item/tool/requestUserInput", params: { threadId: "t", requestId: "r", questions: [] },
    } });
    expect(first.mock.calls.map((call) => call[1].notification.params.delta)).toEqual(["ab"]);
    subscriber = 2;
    emit("c");
    agentIpcTransport.disposeAgentIpcHandlers();
    expect(second.mock.calls.map((call) => call[1].notification.params.delta)).toEqual(["c"]);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("delivers process-owned shutdown notices to remote windows without thread demand", async () => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    const localSend = vi.fn();
    const remoteSend = vi.fn();
    channelSubscribers = [{ id: 1, send: localSend }, { id: 2, send: remoteSend }];
    channelSubscriberTargets.set(2, { scope: "remote", instanceId: "owner_one" });
    federationMock.runtime.rendererWantsRemoteEvent.mockReturnValue(false);
    broadcastAgentEvent({ backend: "codex", notification: { method: "federation/shutdown/changed", params: { notices: [] } } });
    expect(localSend).toHaveBeenCalledTimes(1);
    expect(remoteSend).toHaveBeenCalledTimes(1);
  });

  it("delivers local authentication health changes to remote windows without thread demand", async () => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    const localSend = vi.fn();
    const remoteSend = vi.fn();
    channelSubscribers = [{ id: 1, send: localSend }, { id: 2, send: remoteSend }];
    channelSubscriberTargets.set(2, { scope: "remote", instanceId: "owner_one" });
    federationMock.runtime.rendererWantsRemoteEvent.mockReturnValue(false);
    broadcastAgentEvent({ backend: "codex", notification: { method: "federation/health/changed", params: {} } });
    expect(localSend).toHaveBeenCalledTimes(1);
    expect(remoteSend).toHaveBeenCalledTimes(1);
  });

  it.each(["disconnected", "connected"])("delivers process-owned %s status without thread demand", async (status) => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    const localSend = vi.fn();
    const ownerSend = vi.fn();
    const unrelatedSend = vi.fn();
    channelSubscribers = [
      { id: 1, send: localSend },
      { id: 2, send: ownerSend },
      { id: 3, send: unrelatedSend },
    ];
    channelSubscriberTargets.set(2, { scope: "remote", instanceId: "owner_one" });
    channelSubscriberTargets.set(3, { scope: "remote", instanceId: "owner_two" });
    // Disconnect can remove the selected thread's demand before the status
    // notification is broadcast. Transport liveness must not depend on it.
    federationMock.runtime.rendererWantsRemoteEvent.mockReturnValue(false);
    const event = {
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner_one" },
      notification: {
        method: "federation/peerStatus/changed",
        params: { instanceId: "owner_one", status },
      },
    } as AgentEvent;
    broadcastAgentEvent(event);
    expect(localSend).toHaveBeenCalledWith(AGENT_EVENT_CHANNEL, event);
    expect(ownerSend).toHaveBeenCalledWith(AGENT_EVENT_CHANNEL, event);
    expect(unrelatedSend).not.toHaveBeenCalled();
  });

  it("hydrates live message provenance before broadcasting it", async () => {
    const { broadcastAgentEvent } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    federationMock.runtime.hydrateLiveThreadMessageOrigin.mockImplementation(
      (event: AgentEvent) => ({
        ...event,
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "user-message-1",
              type: "userMessage",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "source_one",
                  instanceLabel: "Source Mac",
                  celestialIcon: "moon",
                  threadId: "source-thread",
                  title: "Source thread",
                },
              },
              content: [{ type: "text", text: "Remote result" }],
            },
          },
        },
      } as AgentEvent),
    );

    broadcastAgentEvent({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "user-message-1",
            type: "userMessage",
            origin: {
              kind: "agent",
              sourceThread: {
                backend: "codex",
                instanceId: "source_one",
                threadId: "source-thread",
                title: "Source thread",
              },
            },
            content: [{ type: "text", text: "Remote result" }],
          },
        },
      },
    } as AgentEvent);

    expect(send).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      expect.objectContaining({
        notification: expect.objectContaining({
          params: expect.objectContaining({
            item: expect.objectContaining({
              origin: expect.objectContaining({
                sourceThread: expect.objectContaining({
                  instanceLabel: "Source Mac",
                  celestialIcon: "moon",
                }),
              }),
            }),
          }),
        }),
      }),
    );
  });

  it.each(["item/agentMessage/delta", "item/completed"])(
    "preserves full message Markdown in %s events",
    async (method) => {
      const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
      const markdown = "| Finding | Test |\n| --- | --- |\n"
        + "| Preserve content | Keep every table row |\n".repeat(1_000);
      const notification = {
        method,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          ...(method === "item/completed"
            ? { item: { id: "message-1", type: "agentMessage", text: markdown } }
            : { itemId: "message-1", delta: markdown }),
        },
      };
      registerAgentIpcHandlers();
      await registryListener?.({ backend: "codex", notification } as AgentEvent);
      disposeAgentIpcHandlers();
      const frames = send.mock.calls.map(([, event]) => (event as AgentEvent).notification);
      if (method === "item/completed") {
        expect(frames).toEqual([notification]);
      } else {
        expect(frames).toHaveLength(2);
        const text = frames.map(frame => {
          if (frame.method !== "item/agentMessage/delta") throw new Error("Unexpected Markdown frame");
          const delta = frame.params.delta;
          expect(frame).toEqual({ ...notification, params: { ...notification.params, delta } });
          if (typeof delta !== "string") throw new Error("Expected Markdown delta");
          expect(Buffer.byteLength(delta)).toBeLessThanOrEqual(32 * 1024);
          return delta;
        });
        expect(text.join("")).toBe(markdown);
      }
    },
  );

  it("preserves oversized live agent event strings when broadcasting to renderer subscribers", async () => {
    const {
      registerAgentIpcHandlers,
      disposeAgentIpcHandlers,
    } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    const oversizedOutput =
      `{"backend":"codex","captureId":"2026-04-19T01-40-27-292Z-codex"}` +
      "x".repeat(80_000) +
      "protocol-tail";

    registerAgentIpcHandlers();

    await registryListener?.({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "cat protocol-capture.json",
            data: {
              aggregatedOutput: oversizedOutput,
            },
          },
        },
      },
    } as AgentEvent);

    const sentEvent = send.mock.calls[0]?.[1] as AgentEvent | undefined;
    const item =
      sentEvent?.notification.method === "item/completed"
        ? sentEvent.notification.params.item
        : undefined;
    const output = (item as { data?: Record<string, unknown> } | undefined)
      ?.data?.aggregatedOutput;

    expect(send).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      expect.objectContaining({
        backend: "codex",
      }),
    );
    expect(typeof output).toBe("string");
    expect(output === oversizedOutput).toBe(true);

    disposeAgentIpcHandlers();
  });

  it("preserves oversized live diff payloads when broadcasting to renderer subscribers", async () => {
    const {
      registerAgentIpcHandlers,
      disposeAgentIpcHandlers,
    } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    const oversizedDiff =
      `{"backend":"codex","captureId":"2026-04-19T01-40-27-292Z-codex"}` +
      "x".repeat(80_000) +
      "protocol-tail";

    registerAgentIpcHandlers();

    await registryListener?.({
      backend: "codex",
      notification: {
        method: "turn/diff/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          diff: oversizedDiff,
        },
      },
    } as AgentEvent);

    const sentEvent = send.mock.calls[0]?.[1] as AgentEvent | undefined;
    const diff =
      sentEvent?.notification.method === "turn/diff/updated"
        ? sentEvent.notification.params.diff
        : undefined;

    expect(send).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      expect.objectContaining({
        backend: "codex",
      }),
    );
    expect(typeof diff).toBe("string");
    expect(diff === oversizedDiff).toBe(true);
    expect(mockAppServerLog.debug).toHaveBeenCalledWith(
      "agentEvent",
      expect.objectContaining({
        method: "turn/diff/updated",
        threadId: "thread-1",
        turnId: "turn-1",
      }),
    );
    expect(mockAppServerLog.info).not.toHaveBeenCalledWith(
      "agentEvent",
      expect.anything(),
    );

    disposeAgentIpcHandlers();
  });

  it.each(["codex", "claude"] as const)("attaches pre-shaped %s live diff activity before broadcasting to renderer subscribers", async (backend) => {
    const {
      registerAgentIpcHandlers,
      disposeAgentIpcHandlers,
    } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
    const diff = [
      "diff --git a/src/example.ts b/src/example.ts",
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -1,1 +1,2 @@",
      " existing",
      "+added",
    ].join("\n");

    registerAgentIpcHandlers();

    await registryListener?.({
      backend,
      notification: {
        method: "turn/diff/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          diff,
        },
      },
    } as AgentEvent);

    expect(send).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      expect.objectContaining({
        rendererActivityEntry: expect.objectContaining({
          id: "live-diff-turn-1",
          summary: "Edited 1 file, +1, -0",
          details: [
            expect.objectContaining({
              label: "Update example.ts",
              path: "src/example.ts",
              fileDiff: expect.objectContaining({
                diff: "",
                diffRef: expect.objectContaining({
                  source: "live",
                  threadId: "thread-1",
                  entryId: "live-diff-turn-1",
                  detailId: "live-diff-turn-1-1",
                }),
                additions: 1,
                removals: 0,
              }),
            }),
          ],
        }),
      }),
    );

    disposeAgentIpcHandlers();
  });

  it("withholds a peer's PR status from windows that monitor the PR locally", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");

    registerAgentIpcHandlers();

    const remotePrEvent = {
      backend: "codex" as const,
      federationTarget: { scope: "remote" as const, instanceId: "peer-1" },
      notification: {
        method: "pullRequest/status/updated" as const,
        params: {
          prKey: "github/pwrdrvr/pwragent#1270",
          pr: {
            number: 1270,
            provider: "github" as const,
            org: "pwrdrvr",
            repo: "PwrAgent",
            title: "canonical PR status",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/1270",
            state: "open" as const,
          },
        },
      },
    };

    // Not attached locally: the peer is the only observer, so every
    // window — including the main one rendering a pinned remote row —
    // needs it.
    registry.isPullRequestLocallyMonitored.mockReturnValue(false);
    await registryListener?.(remotePrEvent as unknown as AgentEvent);
    expect(send).toHaveBeenCalledWith(
      AGENT_EVENT_CHANNEL,
      expect.objectContaining({ federationTarget: { scope: "remote", instanceId: "peer-1" } }),
    );
    expect(federationWindowSend).toHaveBeenCalledTimes(1);

    // Attached locally: our own poller owns this PR and its events
    // already patch the pinned row by prKey, so the peer's copy must not
    // reach the main window. The federation window has no local monitor
    // to defer to and still gets it.
    send.mockReset();
    federationWindowSend.mockReset();
    registry.isPullRequestLocallyMonitored.mockReturnValue(true);
    await registryListener?.(remotePrEvent as unknown as AgentEvent);
    expect(send).not.toHaveBeenCalled();
    expect(federationWindowSend).toHaveBeenCalledTimes(1);

    // The gate is scoped to remote PR status: a local observation of the
    // same PR still reaches every window.
    send.mockReset();
    await registryListener?.({
      ...remotePrEvent,
      federationTarget: undefined,
    } as unknown as AgentEvent);
    expect(send).toHaveBeenCalledTimes(1);

    // A peer's ATTACHMENT LIST is never gated, even while we monitor a
    // PR on that list ourselves: which PRs hang off a peer's thread is
    // the peer's to declare, and only its own rows are rewritten (the
    // renderer scopes that apply by federation origin). Widening the
    // gate to cover this method would silently freeze pinned remote
    // rows, so this asymmetry is pinned on purpose.
    send.mockReset();
    federationWindowSend.mockReset();
    registry.isPullRequestLocallyMonitored.mockReturnValue(true);
    await registryListener?.({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "peer-1" },
      notification: {
        method: "thread/pullRequests/updated",
        params: { threadId: "peer-thread-1", prs: [remotePrEvent.notification.params.pr] },
      },
    } as unknown as AgentEvent);
    expect(send).toHaveBeenCalledTimes(1);
    expect(federationWindowSend).toHaveBeenCalledTimes(1);

    disposeAgentIpcHandlers();
  });

  it("restricts Token Miser hook consent and Codex hook listing to top-level local main windows", async () => {
    const { registerAgentIpcHandlers, disposeAgentIpcHandlers } = createAgentIpcHarness();
    const {
      AGENT_DECIDE_TOKEN_MISER_HOOK_CONSENT_CHANNEL,
      AGENT_LIST_CODEX_HOOKS_CHANNEL,
      AGENT_READ_TOKEN_MISER_HOOK_CONSENT_CHANNEL,
    } = await import("../../shared/ipc");
    const { registerFederationWindowWebContents } = await import("../shell/federation-window-registry");

    registry.readCodexTokenMiserHookConsent.mockClear();
    registry.decideCodexTokenMiserHookConsent.mockClear();
    registry.listCodexHooks.mockClear();
    registerAgentIpcHandlers();

    const readConsent = handlers.get(AGENT_READ_TOKEN_MISER_HOOK_CONSENT_CHANNEL)!;
    const decideConsent = handlers.get(AGENT_DECIDE_TOKEN_MISER_HOOK_CONSENT_CHANNEL)!;
    const listHooks = handlers.get(AGENT_LIST_CODEX_HOOKS_CHANNEL)!;

    const mainFrame = {};
    const localMainSender = { id: 1, mainFrame };
    const localEvent = { sender: localMainSender, senderFrame: mainFrame };
    const subframeEvent = { sender: localMainSender, senderFrame: {} };
    const missingFrameEvent = { sender: localMainSender, senderFrame: undefined };
    const missingSenderEvent = {};
    const auxiliaryWindowEvent = { sender: { id: 503, mainFrame }, senderFrame: mainFrame };
    const remoteViaChannelEvent = { sender: { id: 501, mainFrame }, senderFrame: mainFrame };
    const remoteViaRegistryEvent = { sender: { id: 502, mainFrame }, senderFrame: mainFrame };

    localMainWindowIds.add(501);
    localMainWindowIds.add(502);
    channelSubscriberTargets.set(501, { scope: "remote", instanceId: "peer-channel" });
    const unregisterRegistry = registerFederationWindowWebContents(502, {
      scope: "remote",
      instanceId: "peer-registry",
    });

    try {
      // Positive controls: top-level local main window reaches registry methods with exact arguments.
      await expect(readConsent(localEvent, { revealDeclined: true, includeSettled: false })).resolves.toMatchObject({
        id: "consent-1",
        status: "pending",
      });
      expect(registry.readCodexTokenMiserHookConsent).toHaveBeenCalledExactlyOnceWith({
        revealDeclined: true,
        includeSettled: false,
      });

      await expect(decideConsent(localEvent, "consent-1", "approve")).resolves.toMatchObject({
        id: "consent-1",
        status: "approved",
      });
      expect(registry.decideCodexTokenMiserHookConsent).toHaveBeenCalledExactlyOnceWith("consent-1", "approve");

      await expect(listHooks(localEvent, {})).resolves.toEqual({ supported: true, data: [] });
      expect(registry.listCodexHooks).toHaveBeenCalledTimes(1);

      // Invalid decision payload rejected locally before touching registry.
      await expect(decideConsent(localEvent, "consent-1", "deny")).rejects.toThrow("Invalid Token Miser hook consent decision.");
      await expect(decideConsent(localEvent, 123 as unknown as string, "approve")).rejects.toThrow("Invalid Token Miser hook consent decision.");
      // Explicit remote federationTarget on listCodexHooks rejected.
      await expect(listHooks(localEvent, {
        federationTarget: { scope: "remote", instanceId: "peer-explicit" },
      })).rejects.toThrow("Listing Codex hooks over Federation is not supported yet.");

      registry.readCodexTokenMiserHookConsent.mockClear();
      registry.decideCodexTokenMiserHookConsent.mockClear();
      registry.listCodexHooks.mockClear();

      // Denied senders: remote viewers (either registry), subframes, missing frames, missing sender, and auxiliary windows.
      for (const deniedEvent of [
        remoteViaChannelEvent,
        remoteViaRegistryEvent,
        subframeEvent,
        missingFrameEvent,
        missingSenderEvent,
        auxiliaryWindowEvent,
      ]) {
        await expect(readConsent(deniedEvent, { revealDeclined: true, includeSettled: true })).resolves.toBeNull();
        await expect(decideConsent(deniedEvent, "consent-1", "approve"))
          .rejects.toThrow("local operator window");
        await expect(listHooks(deniedEvent, {}))
          .rejects.toThrow("local operator window");
      }

      expect(registry.readCodexTokenMiserHookConsent).not.toHaveBeenCalled();
      expect(registry.decideCodexTokenMiserHookConsent).not.toHaveBeenCalled();
      expect(registry.listCodexHooks).not.toHaveBeenCalled();
    } finally {
      unregisterRegistry();
      localMainWindowIds.delete(501);
      localMainWindowIds.delete(502);
      channelSubscriberTargets.delete(501);
      disposeAgentIpcHandlers();
    }
  });
});

function createAgentIpcHarness() {
  const host = getOwnerHostServices();
  host.renderer.agentEvent = agentIpcTransport.broadcastAgentEvent;
  host.renderer.environmentSetupProgress = agentIpcTransport.broadcastCodexEnvironmentSetupProgress;
  return {
    ...agentIpcTransport,
    registerAgentIpcHandlers: () => { ownerRendererEvents.wireOwnerRendererEvents(); agentIpcTransport.registerAgentIpcHandlers(); },
    disposeAgentIpcHandlers: () => { ownerRendererEvents.disposeOwnerRendererEvents(); agentIpcTransport.disposeAgentIpcHandlers(); },
  };
}
