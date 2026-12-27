import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const runtimeMock = vi.hoisted(() => ({
  applyConfig: vi.fn(async (_config: unknown, _options?: unknown) => undefined),
  deliverPairingOutcome: vi.fn(async () => undefined),
  getConnectionPairingStore: vi.fn((_connectionId?: string) => pairingStoreMock),
  getPlatformStatuses: vi.fn(() => []),
  isEnabled: vi.fn(() => true),
  listPairingRequests: vi.fn((): { entries: unknown[] } => ({ entries: [] })),
  notifyBindingsChanged: vi.fn(),
  onBindingsChanged: vi.fn(() => vi.fn()),
  onPairingChanged: vi.fn(() => vi.fn()),
  getPairingAccountStatus: vi.fn<() => "current" | "different" | "unavailable">(() => "current"),
  onPlatformStatus: vi.fn(() => vi.fn()),
  requestBindingRevoke: vi.fn(async (_request: unknown) => ({ revoked: true, notifiedPlatform: true })),
  stop: vi.fn(async () => undefined),
}));
const settingsServiceMock = vi.hoisted(() => ({
  readMessagingSettings: vi.fn(),
  readConfiguredTelegramConnections: vi.fn(() => []),
  readTelegramPairingGrants: vi.fn(),
  resolveSlackBotTokenSync: vi.fn(),
  resolveTelegramBotTokenSync: vi.fn(() => "654321:replacement-bot"),
  saveTelegramConnection: vi.fn(async () => undefined),
  writeConfigPatchTargeted: vi.fn(async () => ({ configPath: "/tmp/pwragent-config.toml" })),
}));
const pairingStoreMock = vi.hoisted(() => ({
  approveTelegramPairing: vi.fn(),
  revokeTelegramGrant: vi.fn(),
  markStatus: vi.fn(),
  recordApproval: vi.fn(),
}));
const activityLogMock = vi.hoisted(() => ({
  getPlatformActivitySummary: vi.fn(() => ({ summaries: [] as unknown[] })),
  record: vi.fn(),
}));
const messagingConfigMocks = vi.hoisted(() => ({
  loadDesktopMessagingConfigFromSettings: vi.fn(async () => ({
    enabled: true,
    inputDebounceMs: 500,
  })),
}));
const leaseCoordinatorMock = vi.hoisted(() => ({
  snapshot: vi.fn(() => ({ leaseHeld: false, leaseHolder: { instanceId: "messaging-owner" } })),
  applyLatestConfig: vi.fn(
    async (
      runtime: typeof runtimeMock,
      loadConfig: (options: unknown) => Promise<unknown>,
      options: unknown,
    ) => {
      const config = await loadConfig(options);
      await runtime.applyConfig(config, { allowStart: true });
      return { enabled: true };
    },
  ),
  disableForSession: vi.fn(async (runtime: typeof runtimeMock) => {
    await runtime.stop();
    return { enabled: false, disabledReasonKind: "runtime_stopped" };
  }),
  shutdown: vi.fn(async (runtime: typeof runtimeMock) => {
    await runtime.stop();
  }),
}));
const slackProviderMock = vi.hoisted(() => ({
  resolveContact: vi.fn(),
}));
const messagingRoutesServiceMock = vi.hoisted(() => ({
  clearDesktopMessagingDefaultAgent: vi.fn(),
  listDesktopMessagingRoutes: vi.fn(),
  resetDesktopMessagingToolUpdateBindings: vi.fn(),
  setDesktopMessagingDefaultAgent: vi.fn(),
}));
const federationMock = vi.hoisted(() => {
  const readMessagingPlatformStatuses = vi.fn(async () => [] as unknown[]);
  const revokeThreadMessagingBindingV1 = vi.fn(async (_request: unknown) => ({
    outcome: "revoked" as "revoked" | "not_found",
    notifiedPlatform: true,
  }));
  return {
    connectedPeerTargets: vi.fn((): Array<{ target: { scope: "remote"; instanceId: string }; capabilities: string[] }> => []),
    readMessagingPlatformStatuses,
    revokeThreadMessagingBindingV1,
    remoteBackend: vi.fn((_target: unknown) => ({ readMessagingPlatformStatuses, revokeThreadMessagingBindingV1 })),
    setBindingRevoker: vi.fn(),
    setStatusReader: vi.fn(),
  };
});
const windowChannelsMock = vi.hoisted(() => ({
  federationTargetForChannelSubscriber: vi.fn((_sender: unknown): { scope: "remote"; instanceId: string } | undefined => undefined),
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
        handlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
}));

vi.mock("../messaging/messaging-runtime", () => ({
  getDesktopMessagingRuntime: vi.fn(() => runtimeMock),
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: vi.fn(() => ({
    connectedPeerTargets: federationMock.connectedPeerTargets,
    remoteBackend: federationMock.remoteBackend,
  })),
  setFederationMessagingBindingRevoker: federationMock.setBindingRevoker,
  setFederationMessagingPlatformStatusReader: federationMock.setStatusReader,
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: vi.fn(() => settingsServiceMock),
}));

vi.mock("../messaging/messaging-config", () => ({
  loadDesktopMessagingConfigFromSettings:
    messagingConfigMocks.loadDesktopMessagingConfigFromSettings,
}));

vi.mock("../runtime-messaging-lease", () => ({
  getRuntimeMessagingLeaseCoordinator: vi.fn(() => leaseCoordinatorMock),
}));

vi.mock("../messaging/desktop-messaging-pairing-store", () => ({
  getDesktopMessagingPairingStore: vi.fn(() => pairingStoreMock),
}));

vi.mock("../messaging/desktop-messaging-activity-log", () => ({
  getDesktopMessagingActivityLog: vi.fn(() => activityLogMock),
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  })),
}));

vi.mock("../shell/window-channels", () => ({
  federationTargetForChannelSubscriber: windowChannelsMock.federationTargetForChannelSubscriber,
  subscribersForChannel: vi.fn(() => []),
}));

vi.mock("../shell/messaging-activity-window", () => ({
  showMessagingActivityWindow: vi.fn(),
}));

vi.mock("@pwragent/messaging-provider-slack", () => slackProviderMock);

vi.mock("../messaging/messaging-routes-service", () =>
  messagingRoutesServiceMock,
);

// Loading the owner composition root cold exceeded the 10s hook timeout on a
// loaded CI lane. Fail fast if this suite's graph reaches it again.
vi.mock("../owner-services", () => {
  throw new Error("messaging status IPC tests must not load owner-services; import owner-messaging-wiring or another narrow module instead");
});

describe("messaging status ipc", () => {
  type MessagingStatusIpcModule = typeof import("../shell/ipc/messaging-status");
  let registerMessagingStatusIpcHandlers:
    MessagingStatusIpcModule["registerMessagingStatusIpcHandlers"];

  beforeAll(async () => {
    // Import after the hoisted mocks exist. Import the narrow wiring module,
    // not owner-services: evaluating the whole owner composition root cold
    // took 4-6.5s locally and exceeded the 10s hook timeout on a loaded CI lane.
    const messagingStatusIpc = await import("../shell/ipc/messaging-status");
    const { wireOwnerMessagingServices } = await import("../owner-messaging-wiring");
    const { getOwnerHostServices } = await import("../owner-host");
    registerMessagingStatusIpcHandlers = () => {
      getOwnerHostServices().renderer.inboundPreview = messagingStatusIpc.broadcastInboundPreview;
      wireOwnerMessagingServices(runtimeMock);
      messagingStatusIpc.registerMessagingStatusIpcHandlers();
    };
  });

  beforeEach(() => {
    handlers.clear();
    runtimeMock.applyConfig.mockClear();
    runtimeMock.deliverPairingOutcome.mockClear();
    runtimeMock.getConnectionPairingStore.mockClear();
    runtimeMock.getPlatformStatuses.mockClear();
    runtimeMock.isEnabled.mockClear();
    runtimeMock.isEnabled.mockReturnValue(true);
    runtimeMock.getPairingAccountStatus.mockReturnValue("current");
    runtimeMock.listPairingRequests.mockClear();
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [] });
    runtimeMock.notifyBindingsChanged.mockClear();
    runtimeMock.onBindingsChanged.mockClear();
    runtimeMock.onPairingChanged.mockClear();
    runtimeMock.onPlatformStatus.mockClear();
    runtimeMock.stop.mockClear();
    settingsServiceMock.readMessagingSettings.mockReset();
    settingsServiceMock.resolveSlackBotTokenSync.mockReset();
    settingsServiceMock.writeConfigPatchTargeted.mockClear();
    settingsServiceMock.writeConfigPatchTargeted.mockResolvedValue({
      configPath: "/tmp/pwragent-config.toml",
    });
    pairingStoreMock.markStatus.mockReset();
    pairingStoreMock.recordApproval.mockReset();
    activityLogMock.getPlatformActivitySummary.mockClear();
    activityLogMock.getPlatformActivitySummary.mockReturnValue({ summaries: [] });
    activityLogMock.record.mockClear();
    messagingConfigMocks.loadDesktopMessagingConfigFromSettings.mockClear();
    leaseCoordinatorMock.applyLatestConfig.mockClear();
    leaseCoordinatorMock.disableForSession.mockClear();
    leaseCoordinatorMock.shutdown.mockClear();
    slackProviderMock.resolveContact.mockReset();
    messagingRoutesServiceMock.clearDesktopMessagingDefaultAgent.mockReset();
    messagingRoutesServiceMock.listDesktopMessagingRoutes.mockReset();
    messagingRoutesServiceMock.resetDesktopMessagingToolUpdateBindings.mockReset();
    messagingRoutesServiceMock.setDesktopMessagingDefaultAgent.mockReset();
    federationMock.readMessagingPlatformStatuses.mockReset();
    federationMock.readMessagingPlatformStatuses.mockResolvedValue([]);
    federationMock.remoteBackend.mockClear();
    federationMock.setStatusReader.mockClear();
    federationMock.setBindingRevoker.mockClear();
    federationMock.connectedPeerTargets.mockReset();
    federationMock.connectedPeerTargets.mockReturnValue([]);
    federationMock.revokeThreadMessagingBindingV1.mockReset();
    federationMock.revokeThreadMessagingBindingV1.mockResolvedValue({ outcome: "revoked", notifiedPlatform: true });
    runtimeMock.requestBindingRevoke.mockReset();
    runtimeMock.requestBindingRevoke.mockResolvedValue({ revoked: true, notifiedPlatform: true });
    windowChannelsMock.federationTargetForChannelSubscriber.mockReset();
    windowChannelsMock.federationTargetForChannelSubscriber.mockReturnValue(undefined);
  });

  it("serves the last remote platform status during an expected disconnect", async () => {
    const { FederationPeerUnavailableError } = await import(
      "../federation/federation-peer-unavailable-error"
    );
    const { MESSAGING_GET_PLATFORM_STATUSES_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "peer_stale",
    };
    const fresh = [{
      changedAt: 1_000,
      health: "enabled",
      platform: "telegram",
    }];
    federationMock.readMessagingPlatformStatuses
      .mockResolvedValueOnce(fresh)
      .mockRejectedValueOnce(
        new FederationPeerUnavailableError("peer_stale"),
      );

    registerMessagingStatusIpcHandlers();
    const handler = handlers.get(MESSAGING_GET_PLATFORM_STATUSES_CHANNEL);

    await expect(handler?.({}, { federationTarget })).resolves.toBe(fresh);
    await expect(handler?.({}, { federationTarget })).resolves.toBe(fresh);
  });

  it("keeps unexpected remote platform-status failures actionable", async () => {
    const { MESSAGING_GET_PLATFORM_STATUSES_CHANNEL } = await import(
      "../../shared/ipc"
    );
    federationMock.readMessagingPlatformStatuses.mockRejectedValueOnce(
      new Error("invalid remote messaging payload"),
    );

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_GET_PLATFORM_STATUSES_CHANNEL)?.({}, {
        federationTarget: {
          scope: "remote",
          instanceId: "peer_broken",
        },
      }),
    ).rejects.toThrow("invalid remote messaging payload");
  });

  it("lists and mutates default Agent routes through IPC", async () => {
    const routes = {
      defaultAgents: [],
      bindings: [],
      eligibleAgents: [],
      observedSurfaces: [],
    };
    messagingRoutesServiceMock.listDesktopMessagingRoutes.mockResolvedValue(routes);
    messagingRoutesServiceMock.setDesktopMessagingDefaultAgent.mockResolvedValue({
      assignmentId: "assignment-1",
    });
    messagingRoutesServiceMock.clearDesktopMessagingDefaultAgent
      .mockResolvedValueOnce({ assignmentId: "assignment-1", cleared: true })
      .mockResolvedValueOnce({ assignmentId: "missing", cleared: false });
    const {
      MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL,
      MESSAGING_LIST_ROUTES_CHANNEL,
      MESSAGING_SET_DEFAULT_AGENT_CHANNEL,
    } = await import("../../shared/ipc");
    const setRequest = {
      scope: { kind: "provider" as const, platform: "slack" as const },
      target: { backend: "codex" as const, threadId: "agent-1" },
    };

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_LIST_ROUTES_CHANNEL)?.({}),
    ).resolves.toBe(routes);
    await expect(
      handlers.get(MESSAGING_SET_DEFAULT_AGENT_CHANNEL)?.({}, setRequest),
    ).resolves.toEqual({ assignmentId: "assignment-1" });
    await expect(
      handlers.get(MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL)?.(
        {},
        { assignmentId: "assignment-1" },
      ),
    ).resolves.toEqual({ assignmentId: "assignment-1", cleared: true });
    await expect(
      handlers.get(MESSAGING_CLEAR_DEFAULT_AGENT_CHANNEL)?.(
        {},
        { assignmentId: "missing" },
      ),
    ).resolves.toEqual({ assignmentId: "missing", cleared: false });

    expect(
      messagingRoutesServiceMock.setDesktopMessagingDefaultAgent,
    ).toHaveBeenCalledWith(setRequest);
    expect(runtimeMock.notifyBindingsChanged).toHaveBeenCalledTimes(2);
  });

  it("resets selected bound Working Updates through IPC", async () => {
    const { MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL } = await import(
      "../../shared/ipc"
    );
    messagingRoutesServiceMock.resetDesktopMessagingToolUpdateBindings
      .mockResolvedValueOnce({ bindingCount: 2 })
      .mockResolvedValueOnce({ bindingCount: 0 });

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL)?.(
        {},
        { targetKind: "thread" },
      ),
    ).resolves.toEqual({ bindingCount: 2 });
    await expect(
      handlers.get(MESSAGING_RESET_TOOL_UPDATE_BINDINGS_CHANNEL)?.(
        {},
        { targetKind: "agent_thread" },
      ),
    ).resolves.toEqual({ bindingCount: 0 });

    expect(
      messagingRoutesServiceMock.resetDesktopMessagingToolUpdateBindings,
    ).toHaveBeenNthCalledWith(1, { targetKind: "thread" });
    expect(runtimeMock.notifyBindingsChanged).toHaveBeenCalledTimes(1);
  });

  it("loads startup eligibility diagnostics when enabling messaging at runtime", async () => {
    const { MESSAGING_SET_ENABLED_CHANNEL } = await import("../../shared/ipc");

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_SET_ENABLED_CHANNEL)?.({}, { enabled: true }),
    ).resolves.toMatchObject({ enabled: true });

    expect(
      messagingConfigMocks.loadDesktopMessagingConfigFromSettings,
    ).toHaveBeenCalledWith(settingsServiceMock, process.env, {
      logStartupEligibility: true,
      messagingEnabledOverride: true,
    });
    expect(leaseCoordinatorMock.applyLatestConfig).toHaveBeenCalledWith(
      runtimeMock,
      expect.any(Function),
      {
        logStartupEligibility: true,
        messagingEnabledOverride: true,
      },
    );
    expect(runtimeMock.applyConfig).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
      { allowStart: true },
    );
  });

  it("directs pairing approval to the instance that holds the messaging lease", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [{
      id: "fixture-pairing", platform: "telegram", instanceId: "account:123456", status: "observed",
    }] });
    runtimeMock.getPairingAccountStatus.mockReturnValueOnce("unavailable");
    registerMessagingStatusIpcHandlers();

    await expect(handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.({}, { entryId: "fixture-pairing" }))
      .rejects.toThrow("Approve this pairing in the PwrAgent instance running Messaging for this profile.");
    expect(settingsServiceMock.writeConfigPatchTargeted).not.toHaveBeenCalled();
    expect(pairingStoreMock.markStatus).not.toHaveBeenCalled();
  });

  it("persists connection removals without starting session-disabled messaging", async () => {
    const { MESSAGING_SAVE_TELEGRAM_CONNECTION_CHANNEL } = await import("../../shared/ipc");
    registerMessagingStatusIpcHandlers();
    vi.stubEnv("PWRAGENT_DISABLE_MESSAGING", "1");
    runtimeMock.isEnabled.mockReturnValue(false);
    leaseCoordinatorMock.snapshot.mockReturnValueOnce({ leaseHeld: true, leaseHolder: { instanceId: "fixture" } });
    try {
      const request = { kind: "remove", id: "fixture-connection" };
      await expect(handlers.get(MESSAGING_SAVE_TELEGRAM_CONNECTION_CHANNEL)?.({}, request)).resolves.toEqual([]);
      expect(settingsServiceMock.saveTelegramConnection).toHaveBeenCalledWith(request);
      expect(leaseCoordinatorMock.applyLatestConfig).toHaveBeenCalledWith(
        runtimeMock, expect.any(Function), { logStartupEligibility: true, allowStart: false },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses an observed Telegram request when the saved token changed before the old adapter stopped", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [{
      id: "fixture-old-bot", platform: "telegram", instanceId: "account:123456",
      scope: "user_dm", status: "observed", observedActor: { id: "42" },
      observedChat: { id: "42", kind: "dm" },
    }] });
    settingsServiceMock.readMessagingSettings.mockReturnValue({
      telegram: { authorizedUserIds: { value: [] } },
    });
    pairingStoreMock.approveTelegramPairing.mockImplementationOnce(({ resolveCurrentAccountId }) => {
      expect(resolveCurrentAccountId()).toBe("654321");
      return "different-bot";
    });
    registerMessagingStatusIpcHandlers();

    await expect(handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.({}, { entryId: "fixture-old-bot" }))
      .rejects.toThrow("This pairing request belongs to a different bot.");
    expect(runtimeMock.getConnectionPairingStore).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(settingsServiceMock.writeConfigPatchTargeted).not.toHaveBeenCalled();
    expect(pairingStoreMock.markStatus).not.toHaveBeenCalled();
  });

  it("reads only the grants for the saved Telegram credential on the dedicated request", async () => {
    const { MESSAGING_READ_TELEGRAM_PAIRING_GRANTS_CHANNEL } = await import("../../shared/ipc");
    const grants = { accountId: "654321", users: [{ id: "42", displayName: "Fixture contact" }], supergroups: [] };
    settingsServiceMock.readTelegramPairingGrants.mockReturnValueOnce(grants);
    registerMessagingStatusIpcHandlers();

    expect(await handlers.get(MESSAGING_READ_TELEGRAM_PAIRING_GRANTS_CHANNEL)?.({})).toEqual(grants);
    expect(settingsServiceMock.readTelegramPairingGrants).toHaveBeenCalledWith("654321:replacement-bot");
  });

  it("approves LINE user pairing into authorized users", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-line-user",
      platform: "line",
      instanceId: "default",
      scope: "user_dm",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U0123456789abcdef0123456789abcdef", displayName: "Harold" },
      observedChat: { id: "U0123456789abcdef0123456789abcdef", kind: "dm" },
    };
    const consumed = { ...entry, status: "consumed" };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(lineSettingsSnapshot());
    pairingStoreMock.markStatus.mockReturnValue(consumed);

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.({}, { entryId: entry.id }),
    ).resolves.toMatchObject({ added: true, entry: consumed });

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        line: {
          authorizedUserIds: [
            { id: "U0123456789abcdef0123456789abcdef", displayName: "Harold" },
          ],
        },
      },
    });
    expect(runtimeMock.deliverPairingOutcome).toHaveBeenCalledWith(consumed, "approved");
    expect(leaseCoordinatorMock.applyLatestConfig).toHaveBeenCalledWith(
      runtimeMock,
      expect.any(Function),
      { logStartupEligibility: true },
    );
  });

  it("approves LINE group and room pairing into separate bucket lists", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const approve = async (entry: Record<string, unknown>) => {
      runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
      pairingStoreMock.markStatus.mockReturnValue({ ...entry, status: "consumed" });
      registerMessagingStatusIpcHandlers();
      await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.({}, { entryId: entry.id });
    };

    settingsServiceMock.readMessagingSettings.mockReturnValue(lineSettingsSnapshot());

    await approve({
      id: "pairing-line-group",
      platform: "line",
      instanceId: "default",
      scope: "bucket",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U0123456789abcdef0123456789abcdef" },
      observedChat: {
        id: "C0123456789abcdef0123456789abcdef",
        kind: "channel",
        title: "LINE group",
      },
    });
    await approve({
      id: "pairing-line-room",
      platform: "line",
      instanceId: "default",
      scope: "bucket",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U0123456789abcdef0123456789abcdef" },
      observedChat: {
        id: "R0123456789abcdef0123456789abcdef",
        kind: "channel",
        title: "LINE room",
      },
    });

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenNthCalledWith(1, {
      messaging: {
        line: {
          authorizedGroups: [
            { id: "C0123456789abcdef0123456789abcdef", displayName: "LINE group" },
          ],
        },
      },
    });
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenNthCalledWith(2, {
      messaging: {
        line: {
          authorizedRooms: [
            { id: "R0123456789abcdef0123456789abcdef", displayName: "LINE room" },
          ],
        },
      },
    });
  });

  it("approves Slack observed pairing into the requested allowlist", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-channel",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: {
        id: "U012ABCDEF0",
        displayName: "Harold",
        username: "hhunt",
      },
      observedChat: {
        id: "C012ABCDEF0",
        kind: "channel",
        title: "hi",
        bucketId: "T025C2NKT",
      },
    };
    const consumed = { ...entry, status: "consumed" };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    pairingStoreMock.markStatus.mockReturnValue(consumed);

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
        {},
        { entryId: entry.id, target: "conversation" },
      ),
    ).resolves.toMatchObject({ added: true, entry: consumed });

    expect(slackProviderMock.resolveContact).not.toHaveBeenCalled();
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedChannels: [
            { id: "C012ABCDEF0", displayName: "hi" },
          ],
        },
      },
    });

    settingsServiceMock.writeConfigPatchTargeted.mockClear();
    pairingStoreMock.markStatus.mockReturnValue(consumed);

    await expect(
      handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
        {},
        { entryId: entry.id, target: "actor" },
      ),
    ).resolves.toMatchObject({ added: true, entry: consumed });

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedUserIds: [
            { id: "U012ABCDEF0", displayName: "Harold", username: "hhunt" },
          ],
        },
      },
    });
  });

  it("keeps a Slack request observed and records the target when consume is false", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-stay",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U012ABCDEF0", displayName: "Harold" },
      observedChat: {
        id: "C012ABCDEF0",
        kind: "channel",
        title: "team-alerts",
        bucketId: "T025C2NKT",
      },
    };
    const observedWithTarget = { ...entry, approvedTargets: ["team"] };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    pairingStoreMock.recordApproval.mockReturnValue(observedWithTarget);

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
        {},
        { entryId: entry.id, target: "team", consume: false },
      ),
    ).resolves.toMatchObject({ added: true, entry: observedWithTarget });

    // Team approval writes the workspace allowlist using the observed team ID.
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedWorkspaces: [
            { id: "T025C2NKT", displayName: "" },
          ],
        },
      },
    });
    // Stays observed: recorded, never consumed, no outcome delivered.
    expect(pairingStoreMock.recordApproval).toHaveBeenCalledWith({
      entryId: entry.id,
      target: "team",
    });
    expect(pairingStoreMock.markStatus).not.toHaveBeenCalled();
    // Stays observed, but the user gets a note confirming what was granted.
    expect(runtimeMock.deliverPairingOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ id: entry.id }),
      "approved",
      expect.objectContaining({ text: expect.stringContaining("workspace") }),
    );
  });

  it.each(["observed", "expired"] as const)(
    "dismisses a %s partially approved Slack pairing without reporting rejection",
    async (status) => {
      const { MESSAGING_REJECT_PAIRING_CHANNEL } = await import("../../shared/ipc");
      const entry = {
        id: "pairing-slack-partial",
        platform: "slack",
        instanceId: "default",
        scope: "observed",
        status,
        generatedAt: 1_000,
        expiresAt: 2_000,
        observedActor: { id: "U012ABCDEF0", displayName: "Harold" },
        observedChat: {
          id: "C012ABCDEF0",
          kind: "channel",
          title: "p-search-signals-projects",
          bucketId: "T025C2NKT",
        },
        approvedTargets: ["conversation"],
      };
      const consumed = { ...entry, status: "consumed" };
      runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
      pairingStoreMock.markStatus.mockReturnValue(consumed);

      registerMessagingStatusIpcHandlers();

      await expect(
        handlers.get(MESSAGING_REJECT_PAIRING_CHANNEL)?.(
          {},
          { entryId: entry.id },
        ),
      ).resolves.toEqual({ entry: consumed });

      expect(pairingStoreMock.markStatus).toHaveBeenCalledWith({
        entryId: entry.id,
        status: "consumed",
      });
      expect(runtimeMock.deliverPairingOutcome).not.toHaveBeenCalled();
    },
  );

  it("reports rejection when dismissing a Slack pairing with no approvals", async () => {
    const { MESSAGING_REJECT_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-unapproved",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U012ABCDEF0", displayName: "Harold" },
      observedChat: {
        id: "C012ABCDEF0",
        kind: "channel",
        title: "p-search-signals-projects",
        bucketId: "T025C2NKT",
      },
    };
    const rejected = { ...entry, status: "rejected" };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    pairingStoreMock.markStatus.mockReturnValue(rejected);

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_REJECT_PAIRING_CHANNEL)?.(
        {},
        { entryId: entry.id },
      ),
    ).resolves.toEqual({ entry: rejected });

    expect(pairingStoreMock.markStatus).toHaveBeenCalledWith({
      entryId: entry.id,
      status: "rejected",
    });
    expect(runtimeMock.deliverPairingOutcome).toHaveBeenCalledWith(
      rejected,
      "rejected",
    );
  });

  it("confirms a user-only approval and notes the channel is still gated", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-actor-note",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U079K80HTGS", displayName: "Harold" },
      observedChat: {
        id: "C012ABCDEF0",
        kind: "channel",
        title: "signals-chat",
        bucketId: "T025C2NKT",
      },
    };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    pairingStoreMock.recordApproval.mockReturnValue(entry);

    registerMessagingStatusIpcHandlers();

    await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
      {},
      { entryId: entry.id, target: "actor", consume: false },
    );

    expect(runtimeMock.deliverPairingOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ id: entry.id }),
      "approved",
      expect.objectContaining({
        text: expect.stringContaining("channel isn't authorized yet"),
      }),
    );
  });

  it("maps a Slack thread pairing to the channel name and team ID, not the thread text", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    // Pairing sent as a thread reply in #signals-chat: title is the thread's
    // root message ("hi"), parentTitle is the channel name, bucketId the team.
    const entry = {
      id: "pairing-slack-thread",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U079K80HTGS", displayName: "Harold" },
      observedChat: {
        id: "G01N9LZU287",
        kind: "thread",
        title: "hi",
        parentId: "1712023032.000100",
        parentTitle: "signals-chat",
        bucketId: "T025C2NKT",
      },
    };
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    pairingStoreMock.recordApproval.mockReturnValue(entry);

    const approve = async (target: string) => {
      settingsServiceMock.writeConfigPatchTargeted.mockClear();
      runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
      registerMessagingStatusIpcHandlers();
      await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
        {},
        { entryId: entry.id, target, consume: false },
      );
    };

    // Channel approval uses the channel name (parentTitle), never "hi".
    await approve("conversation");
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedChannels: [{ id: "G01N9LZU287", displayName: "signals-chat" }],
        },
      },
    });

    // Team approval uses the workspace ID with a blank name (never the
    // channel name), so a Lookup can fill it in.
    await approve("team");
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedWorkspaces: [{ id: "T025C2NKT", displayName: "" }],
        },
      },
    });
  });

  it("labels an approved Discord guild with the server name, not the channel", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-discord-guild",
      platform: "discord",
      instanceId: "default",
      scope: "bucket",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "1480556454498009351", displayName: "Harold" },
      observedChat: {
        id: "1480556454498009352",
        kind: "channel",
        title: "general",
        parentTitle: "Text Channels",
        ancestorTitle: "huntharo-claw",
        bucketId: "1480556454498009353",
      },
    };
    const consumed = { ...entry, status: "consumed" };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(discordSettingsSnapshot());
    pairingStoreMock.markStatus.mockReturnValue(consumed);

    registerMessagingStatusIpcHandlers();

    await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
      {},
      { entryId: entry.id },
    );

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        discord: {
          authorizedGuilds: [
            { id: "1480556454498009353", displayName: "huntharo-claw" },
          ],
        },
      },
    });
  });

  it("maps a Slack channel-level pairing (no thread) to the channel name", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    // Pairing sent directly in #signals-chat (not a thread): the channel name
    // is the chat title, there is no parentTitle, bucketId is the team.
    const entry = {
      id: "pairing-slack-channel-level",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U079K80HTGS", displayName: "Harold" },
      observedChat: {
        id: "G01N9LZU287",
        kind: "channel",
        title: "signals-chat",
        bucketId: "T025C2NKT",
      },
    };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    pairingStoreMock.recordApproval.mockReturnValue(entry);

    registerMessagingStatusIpcHandlers();

    await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
      {},
      { entryId: entry.id, target: "conversation", consume: false },
    );

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedChannels: [{ id: "G01N9LZU287", displayName: "signals-chat" }],
        },
      },
    });
  });

  it("resolves the Slack workspace name for a team approval when available", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-teamname",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U079K80HTGS", displayName: "Harold" },
      observedChat: {
        id: "G01N9LZU287",
        kind: "thread",
        title: "hi",
        parentTitle: "signals-chat",
        bucketId: "T025C2NKT",
      },
    };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    settingsServiceMock.resolveSlackBotTokenSync.mockReturnValue("xoxb-token");
    slackProviderMock.resolveContact.mockResolvedValue({
      status: "ok",
      id: "T025C2NKT",
      displayName: "PwrDrvr",
    });
    pairingStoreMock.recordApproval.mockReturnValue(entry);

    registerMessagingStatusIpcHandlers();

    await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
      {},
      { entryId: entry.id, target: "team", consume: false },
    );

    expect(slackProviderMock.resolveContact).toHaveBeenCalledWith(
      { botToken: "xoxb-token" },
      { id: "T025C2NKT", kind: "workspace" },
    );
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedWorkspaces: [{ id: "T025C2NKT", displayName: "PwrDrvr" }],
        },
      },
    });
  });

  it("falls back to a blank Slack workspace name when the lookup fails", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const entry = {
      id: "pairing-slack-teamname-fail",
      platform: "slack",
      instanceId: "default",
      scope: "observed",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "U079K80HTGS", displayName: "Harold" },
      observedChat: {
        id: "G01N9LZU287",
        kind: "channel",
        title: "signals-chat",
        bucketId: "T025C2NKT",
      },
    };
    runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
    settingsServiceMock.readMessagingSettings.mockReturnValue(slackSettingsSnapshot());
    settingsServiceMock.resolveSlackBotTokenSync.mockReturnValue("xoxb-token");
    slackProviderMock.resolveContact.mockRejectedValue(new Error("network down"));
    pairingStoreMock.recordApproval.mockReturnValue(entry);

    registerMessagingStatusIpcHandlers();

    await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.(
      {},
      { entryId: entry.id, target: "team", consume: false },
    );

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenCalledWith({
      messaging: {
        slack: {
          authorizedWorkspaces: [{ id: "T025C2NKT", displayName: "" }],
        },
      },
    });
  });

  it("approves Feishu user and group pairing into the Feishu allowlists", async () => {
    const { MESSAGING_APPROVE_PAIRING_CHANNEL } = await import("../../shared/ipc");
    const approve = async (entry: Record<string, unknown>) => {
      runtimeMock.listPairingRequests.mockReturnValue({ entries: [entry] });
      pairingStoreMock.markStatus.mockReturnValue({ ...entry, status: "consumed" });
      registerMessagingStatusIpcHandlers();
      await handlers.get(MESSAGING_APPROVE_PAIRING_CHANNEL)?.({}, { entryId: entry.id });
    };

    settingsServiceMock.readMessagingSettings.mockReturnValue(feishuSettingsSnapshot());

    await approve({
      id: "pairing-feishu-user",
      platform: "feishu",
      instanceId: "default",
      scope: "user_in_group",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: {
        id: "ou_fa23371f44e1e45ef8eb1848c3797042",
        displayName: "Harold",
      },
      observedChat: {
        id: "oc_071623e2edfe83f4783761cf7fab1601",
        kind: "channel",
        title: "Development",
        parentId: "19671ef596db072d",
      },
    });
    await approve({
      id: "pairing-feishu-group",
      platform: "feishu",
      instanceId: "default",
      scope: "bucket",
      status: "observed",
      generatedAt: 1_000,
      expiresAt: 2_000,
      observedActor: { id: "ou_fa23371f44e1e45ef8eb1848c3797042" },
      observedChat: {
        id: "oc_071623e2edfe83f4783761cf7fab1601",
        kind: "channel",
        title: "Development",
        parentId: "19671ef596db072d",
      },
    });

    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenNthCalledWith(1, {
      messaging: {
        feishu: {
          authorizedChats: [
            { id: "oc_071623e2edfe83f4783761cf7fab1601", displayName: "Development" },
          ],
          authorizedUserIds: [
            { id: "ou_fa23371f44e1e45ef8eb1848c3797042", displayName: "Harold" },
          ],
        },
      },
    });
    expect(settingsServiceMock.writeConfigPatchTargeted).toHaveBeenNthCalledWith(2, {
      messaging: {
        feishu: {
          authorizedChats: [
            { id: "oc_071623e2edfe83f4783761cf7fab1601", displayName: "Development" },
          ],
        },
      },
    });
  });

  it("shuts the messaging runtime down on graduation request", async () => {
    // The wizard's graduation path calls this IPC right before it
    // spawns the operator's chosen profile in a child Electron — the
    // child's own adapters can't start cleanly if the bootstrap is
    // still polling. Asserting the IPC routes through to the lease
    // coordinator's `shutdown` (which both stops the runtime AND
    // releases its lease, mirroring the SIGTERM cleanup).
    const { MESSAGING_SHUTDOWN_RUNTIME_CHANNEL } = await import("../../shared/ipc");

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_SHUTDOWN_RUNTIME_CHANNEL)?.(),
    ).resolves.toBeUndefined();

    expect(leaseCoordinatorMock.shutdown).toHaveBeenCalledWith(runtimeMock);
    expect(runtimeMock.stop).toHaveBeenCalled();
  });

  it("returns persisted per-provider request and response activity summaries", async () => {
    const summary = {
      summaries: [
        {
          platform: "telegram",
          lastRequestAt: 1_000,
          lastResponseAt: 2_000,
        },
      ],
    };
    activityLogMock.getPlatformActivitySummary.mockReturnValue(summary);
    const { MESSAGING_GET_ACTIVITY_SUMMARY_CHANNEL } = await import(
      "../../shared/ipc"
    );

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_GET_ACTIVITY_SUMMARY_CHANNEL)?.(),
    ).resolves.toEqual(summary);
    expect(activityLogMock.getPlatformActivitySummary).toHaveBeenCalled();
  });

  it("swallows shutdown errors so a failing teardown can't block the spawn", async () => {
    // The wizard cannot recover if `shutdownMessagingRuntime`
    // throws — it still needs to spawn the new profile. The IPC
    // must catch internally and return success; the failure is
    // logged but the spawn proceeds. Otherwise a stuck adapter
    // teardown would strand the operator with no main window.
    leaseCoordinatorMock.shutdown.mockRejectedValueOnce(new Error("boom"));
    const { MESSAGING_SHUTDOWN_RUNTIME_CHANNEL } = await import("../../shared/ipc");

    registerMessagingStatusIpcHandlers();

    await expect(
      handlers.get(MESSAGING_SHUTDOWN_RUNTIME_CHANNEL)?.(),
    ).resolves.toBeUndefined();
  });

  describe("Unbind", () => {
    const owner = { scope: "remote" as const, instanceId: "peer_owner" };
    const chip = { bindingId: "binding-1", connectionId: `mc_${"a".repeat(32)}`, backend: "codex" as const, threadId: "thread-1" };
    const takesUnbind = ["turn_control", "messaging_binding_revoke_v1"];
    const unbind = async (request: unknown, sender: unknown = {}) => {
      const { MESSAGING_UNBIND_THREAD_CHANNEL } = await import("../../shared/ipc");
      registerMessagingStatusIpcHandlers();
      return await handlers.get(MESSAGING_UNBIND_THREAD_CHANNEL)!({ sender }, request);
    };

    it("revokes this instance's binding through its runtime, scoped to the chip's thread", async () => {
      await expect(unbind(chip)).resolves.toEqual({ revoked: true, bindingId: "binding-1" });
      expect(runtimeMock.requestBindingRevoke).toHaveBeenCalledExactlyOnceWith({
        bindingId: "binding-1",
        connectionId: chip.connectionId,
        thread: { backend: "codex", threadId: "thread-1" },
        origin: "ui",
      });
      expect(federationMock.revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
    });

    it.each([
      ["a peer's row in this instance's window", { ...chip, federationTarget: owner }, undefined],
      ["any row in the peer's own window", chip, owner],
    ])("sends %s to its owner with only the forwarded fields", async (_name, request, windowTarget) => {
      windowChannelsMock.federationTargetForChannelSubscriber.mockReturnValue(windowTarget);
      federationMock.connectedPeerTargets.mockReturnValue([{ target: owner, capabilities: takesUnbind }]);

      await expect(unbind(request)).resolves.toEqual({ revoked: true, bindingId: "binding-1" });
      expect(federationMock.remoteBackend).toHaveBeenCalledExactlyOnceWith(owner);
      // Only the binding and its thread cross; the target stays here.
      expect(federationMock.revokeThreadMessagingBindingV1).toHaveBeenCalledExactlyOnceWith(chip);
      expect(runtimeMock.requestBindingRevoke).not.toHaveBeenCalled();
    });

    // Settings' route list shows this instance's routes in every window, and
    // its Unbind names no thread. Routed by the window, a peer's window sent
    // it to the peer, which refused it for lacking a thread.
    it("keeps a route's Unbind from Settings on this instance in a peer's window", async () => {
      windowChannelsMock.federationTargetForChannelSubscriber.mockReturnValue(owner);
      federationMock.connectedPeerTargets.mockReturnValue([{ target: owner, capabilities: takesUnbind }]);

      await expect(unbind({ bindingId: "binding-1", connectionId: chip.connectionId }))
        .resolves.toEqual({ revoked: true, bindingId: "binding-1" });
      expect(runtimeMock.requestBindingRevoke).toHaveBeenCalledExactlyOnceWith({
        bindingId: "binding-1",
        connectionId: chip.connectionId,
        origin: "ui",
      });
      expect(federationMock.revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
    });

    it("reports a binding the owner no longer has as not revoked", async () => {
      federationMock.connectedPeerTargets.mockReturnValue([{ target: owner, capabilities: takesUnbind }]);
      federationMock.revokeThreadMessagingBindingV1.mockResolvedValueOnce({ outcome: "not_found", notifiedPlatform: false });

      await expect(unbind({ ...chip, federationTarget: owner })).resolves.toEqual({ revoked: false, bindingId: "binding-1" });
    });

    it.each([
      ["is offline", [], "The owning instance is offline."],
      ["predates the request", [{ target: owner, capabilities: ["turn_control"] }], "Update PwrAgent on the owning instance"],
      ["withholds turn control", [{ target: owner, capabilities: ["messaging_binding_revoke_v1"] }], "does not let this one unbind"],
    ])("refuses before sending when the owner %s", async (_name, peers, message) => {
      federationMock.connectedPeerTargets.mockReturnValue(peers);

      await expect(unbind({ ...chip, federationTarget: owner })).rejects.toThrow(message);
      expect(federationMock.revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
      expect(runtimeMock.requestBindingRevoke).not.toHaveBeenCalled();
    });

    it.each([
      ["drops its route", async () => {
        const { FederationPeerUnavailableError } = await import("../federation/federation-peer-unavailable-error");
        return new FederationPeerUnavailableError("peer_owner");
      }],
      ["is refused by the gateway", async () => Object.assign(new Error("Target federation peer is not connected."), {
        code: "target_unavailable",
      })],
    ])("says the owner is offline when it %s mid-request", async (_name, failure) => {
      federationMock.connectedPeerTargets.mockReturnValue([{ target: owner, capabilities: takesUnbind }]);
      federationMock.revokeThreadMessagingBindingV1.mockRejectedValueOnce(await failure());

      await expect(unbind({ ...chip, federationTarget: owner })).rejects.toThrow("The owning instance is offline.");
    });

    it("never sends a peer's Unbind without its thread", async () => {
      federationMock.connectedPeerTargets.mockReturnValue([{ target: owner, capabilities: takesUnbind }]);

      await expect(unbind({ bindingId: "binding-1", federationTarget: owner })).rejects.toThrow("backend, threadId and bindingId");
      expect(federationMock.revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
    });
  });
});

function lineSettingsSnapshot() {
  return {
    line: {
      authorizedUserIds: { value: [], source: "default" },
      authorizedGroups: { value: [], source: "default" },
      authorizedRooms: { value: [], source: "default" },
    },
  };
}

function feishuSettingsSnapshot() {
  return {
    feishu: {
      authorizedUserIds: { value: [], source: "default" },
      authorizedChats: { value: [], source: "default" },
      authorizedTenants: { value: [], source: "default" },
    },
  };
}

function discordSettingsSnapshot() {
  return {
    discord: {
      authorizedUserIds: { value: [], source: "default" },
      authorizedGuilds: { value: [], source: "default" },
    },
  };
}

function slackSettingsSnapshot() {
  return {
    slack: {
      authorizedUserIds: { value: [], source: "default" },
      authorizedWorkspaces: { value: [], source: "default" },
      authorizedChannels: { value: [], source: "default" },
    },
  };
}
