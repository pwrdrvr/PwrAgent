import { SqliteTokenMiserStorage } from "../storage/token-miser-storage-sqlite";
import { bundledGitEnvironment } from "../bundled-git";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AcpAgentSettingsEntry,
  BackendAcpRuntimeCapabilities,
  ProviderCatalogRefreshState,
  ReadProviderCatalogRefreshResponse,
} from "@pwragent/shared/contracts/backend";
import type { ReadDesktopMessagingSettingsResponse } from "@pwragent/shared/contracts/settings";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { TokenMiserStore } from "../token-miser/token-miser-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const portableProbe = vi.hoisted(() => vi.fn(async () => ({ requests: 3 })));
vi.mock("../codex-app-server/portable-provider-probe", () => ({ verifyPortableProvider: portableProbe }));
const tempRoots: string[] = [];
const stateDbs: Array<ReturnType<typeof openInMemoryStateDb>> = [];
const disposeDesktopBackendRegistryMock = vi.fn(async () => undefined);
const listThreadsMock = vi.fn(async () => [] as unknown[]);
const refreshCodexAfterAuthenticationMock = vi.fn(async () => undefined);
const listBackendsMock = vi.fn(async (): Promise<{
  backends: Array<Record<string, unknown>>;
  fetchedAt: number;
}> => ({ backends: [], fetchedAt: 1 }));
const invalidateAcpBackendDiscoveryMock = vi.fn();
const invalidateProviderRuntimeSelectionsMock = vi.fn();
const refreshManagedAntigravityCatalogMock = vi.fn();
const getDesktopBackendRegistryMock = vi.fn(() => ({
  invalidateAcpBackendDiscovery: invalidateAcpBackendDiscoveryMock,
  invalidateProviderRuntimeSelections: invalidateProviderRuntimeSelectionsMock,
  refreshManagedAntigravityCatalog: refreshManagedAntigravityCatalogMock,
  listBackends: listBackendsMock,
  refreshCodexAfterAuthentication: refreshCodexAfterAuthenticationMock,
  listThreads: listThreadsMock,
}));
const desktopConfigStoreMock = vi.hoisted(() => ({
  configRevision: vi.fn(() => "config-revision"),
  fileStatus: vi.fn(() => ({ kind: "valid", contentHash: "hash", observedAt: 20 })),
  recordProviderDiscovery: vi.fn(),
  read: vi.fn((domain: string) =>
    domain === "general"
      ? {
          appearance: {
            theme: "system",
            darkTheme: "tangerine-dark",
            lightTheme: "tangerine-light",
            density: "mission-control",
            sidebarTextSize: "md",
            transcriptTextSize: "md",
          },
          settings: { htmlPreviewRunScripts: true, markdown: { mathRendering: false } },
        }
      : {
          completed: true,
          completedSource: "migrated",
        },
  ),
  version: vi.fn(() => 1),
}));
const childProcessMocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));
const localAcpDiscoveryMock = vi.hoisted(() => ({
  discoverLocalAcpAgentRecords: vi.fn(async () => [] as unknown[]),
}));
const acpRuntimeDiscoveryMock = vi.hoisted(() => ({
  discoverAcpRuntimeCapabilities: vi.fn(async () => ({} as unknown)),
}));
const managedAntigravityInstallMock = vi.hoisted(() => vi.fn());
vi.mock("../acp/antigravity-managed-runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../acp/antigravity-managed-runtime")>(),
  installManagedAntigravityRuntime: managedAntigravityInstallMock,
}));
const electronMocks = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string): Promise<void> => undefined),
  // No app claims slack: unless a test says one does.
  getApplicationNameForProtocol: vi.fn((_url: string) => ""),
}));
const providerMocks = vi.hoisted(() => ({
  resolveTelegramContact: vi.fn(),
  resolveDiscordContact: vi.fn(),
  inspectDiscordThreadPermissions: vi.fn(),
  listDiscordThreadPermissionChannels: vi.fn(),
  discoverDiscordApplicationId: vi.fn(
    async () => "1480556454498009351",
  ),
  buildDiscordThreadPermissionRequestUrl: vi.fn(
    () => "https://discord.com/oauth2/authorize?client_id=1480556454498009351",
  ),
  resolveMattermostContact: vi.fn(),
  resolveSlackContact: vi.fn(),
  readSlackTeamId: vi.fn(async (): Promise<string | undefined> => "T0FAKETEAM1"),
  buildSlackCreateAppUrl: vi.fn(() => ({
    url: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
    fullUrl: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
    oversized: false,
    manifestJson: "{}",
  })),
  buildSlackAppSettingsUrl: vi.fn((appToken: string | undefined) => ({
    url: appToken
      ? "https://api.slack.com/apps/A0FAKEAPP01/general"
      : "https://api.slack.com/apps",
    appSpecific: Boolean(appToken),
  })),
}));
const runtimeMock = vi.hoisted(() => ({
  applyConfig: vi.fn(async (_config: unknown, _options?: unknown) => undefined),
  getPlatformCredentialMetadata: vi.fn(),
  isEnabled: vi.fn(() => false),
  requestCredentialValidation: vi.fn(),
}));
const messagingConfigMocks = vi.hoisted(() => ({
  loadDesktopMessagingConfigFromSettings: vi.fn(),
}));
const leaseCoordinatorMock = vi.hoisted(() => ({
  applyLatestConfig: vi.fn(
    async (
      runtime: typeof runtimeMock,
      loadConfig: (options: unknown) => Promise<unknown>,
      options: { allowStart?: boolean },
    ) => {
      const config = await loadConfig({
        logStartupEligibility: true,
      });
      await runtime.applyConfig(config, {
        allowStart: options.allowStart ?? true,
      });
      return { enabled: runtime.isEnabled() };
    },
  ),
  snapshot: vi.fn(() => ({
    instanceId: "test-instance",
    effectiveMessagingEnabled: false,
    leaseHeld: false,
    disabledReason: undefined as string | undefined,
    disabledReasonKind: undefined as "lease_held" | undefined,
    leaseHolder: undefined as { instanceId: string } | undefined,
  })),
}));

type MockSpawnStream = EventEmitter & {
  destroy: ReturnType<typeof vi.fn>;
  setEncoding: ReturnType<typeof vi.fn>;
};

type MockSpawnChild = EventEmitter & {
  kill: ReturnType<typeof vi.fn>;
  pid: number;
  stderr: MockSpawnStream;
  stdout: MockSpawnStream;
};

function createMockSpawnChild(
  schedule: (child: MockSpawnChild) => void,
): MockSpawnChild {
  const child = new EventEmitter() as MockSpawnChild;
  child.pid = 321;
  child.kill = vi.fn();
  child.stdout = new EventEmitter() as MockSpawnStream;
  child.stderr = new EventEmitter() as MockSpawnStream;
  child.stdout.setEncoding = vi.fn();
  child.stdout.destroy = vi.fn();
  child.stderr.setEncoding = vi.fn();
  child.stderr.destroy = vi.fn();
  schedule(child);
  return child;
}

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getApplicationNameForProtocol: electronMocks.getApplicationNameForProtocol,
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
  safeStorage: {
    encryptString: vi.fn(),
    decryptString: vi.fn(),
    isEncryptionAvailable: vi.fn(() => false),
  },
  shell: {
    openExternal: electronMocks.openExternal,
  },
}));

vi.mock("node:child_process", () => ({
  execFile: childProcessMocks.execFile,
  spawn: childProcessMocks.spawn,
}));
// @pwrdrvr/codex-discovery's bundled dist imports the un-prefixed
// "child_process" specifier; mock it too so the kit's CodexLoginManager spawn
// (Codex login now runs through the package) hits the same fake.
vi.mock("child_process", () => ({
  execFile: childProcessMocks.execFile,
  spawn: childProcessMocks.spawn,
}));

vi.mock("../acp/acp-instance-discovery", () => localAcpDiscoveryMock);
vi.mock("../acp/acp-runtime-discovery", () => acpRuntimeDiscoveryMock);

vi.mock("../app-server/backend-registry", () => ({
  disposeDesktopBackendRegistry: disposeDesktopBackendRegistryMock,
  getDesktopBackendRegistry: getDesktopBackendRegistryMock,
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopConfigStore: vi.fn(() => desktopConfigStoreMock),
  getDesktopSettingsService: vi.fn(),
}));

vi.mock("../messaging/messaging-runtime", () => ({
  getDesktopMessagingRuntime: vi.fn(() => runtimeMock),
}));

vi.mock("../messaging/messaging-config", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../messaging/messaging-config")
  >();
  return {
    ...actual,
    loadDesktopMessagingConfigFromSettings:
      messagingConfigMocks.loadDesktopMessagingConfigFromSettings.mockImplementation(
        actual.loadDesktopMessagingConfigFromSettings,
      ),
  };
});

vi.mock("../runtime-messaging-lease", () => ({
  getRuntimeMessagingLeaseCoordinator: vi.fn(() => leaseCoordinatorMock),
}));

vi.mock("@pwragent/messaging-provider-telegram", () => ({
  resolveContact: providerMocks.resolveTelegramContact,
}));

vi.mock("@pwragent/messaging-provider-discord", () => ({
  resolveContact: providerMocks.resolveDiscordContact,
  inspectDiscordThreadPermissions: providerMocks.inspectDiscordThreadPermissions,
  listDiscordThreadPermissionChannels:
    providerMocks.listDiscordThreadPermissionChannels,
  discoverDiscordApplicationId: providerMocks.discoverDiscordApplicationId,
  buildDiscordThreadPermissionRequestUrl:
    providerMocks.buildDiscordThreadPermissionRequestUrl,
}));

vi.mock("@pwragent/messaging-provider-mattermost", () => ({
  resolveContact: providerMocks.resolveMattermostContact,
}));

vi.mock("@pwragent/messaging-provider-slack", async (importOriginal) => {
  // The manifest and its name rule are pure; the real ones are what the
  // handler must feed the create URL.
  const actual = await importOriginal<typeof import("@pwragent/messaging-provider-slack")>();
  return {
    resolveContact: providerMocks.resolveSlackContact,
    buildOfficialSlackAppManifest: actual.buildOfficialSlackAppManifest,
    normalizeSlackAppName: actual.normalizeSlackAppName,
    buildSlackCreateAppUrl: providerMocks.buildSlackCreateAppUrl,
    buildSlackAppSettingsUrl: providerMocks.buildSlackAppSettingsUrl,
    SLACK_APP_MANAGEMENT_URL: actual.SLACK_APP_MANAGEMENT_URL,
    buildSlackAppDeepLink: actual.buildSlackAppDeepLink,
    buildSlackAppMessagesUrl: actual.buildSlackAppMessagesUrl,
    slackAppIdFromAppToken: actual.slackAppIdFromAppToken,
    readSlackTeamId: providerMocks.readSlackTeamId,
  };
});

describe("settings ipc", () => {
  it("persists both directions of explicit Federation recovery and awaits the owner hook", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "protocol-ipc-"));
    tempRoots.push(root);
    const configPath = path.join(root, "config.toml");
    fs.writeFileSync(configPath, '[federation]\nprotocol_mode = "auto"\n');
    const service = new DesktopSettingsService({ configPath, env: {}, secretStore: new MemoryDesktopSecretStore() });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    const modes: string[] = [];
    registerSettingsIpcHandlers(service, { onConfigPatchWritten: async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      modes.push(service.readFederationConfig().protocolMode ?? "legacy");
    } });
    const write = (protocolMode: string) => handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)!({}, { patch: { federation: { protocolMode } } });
    await write("legacy");
    expect(modes).toEqual(["legacy"]);
    expect(fs.readFileSync(configPath, "utf8")).not.toContain("protocol_mode");
    await write("auto");
    expect(modes).toEqual(["legacy", "auto"]);
  });

  afterEach(() => {
    for (const db of stateDbs.splice(0)) db.close();
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    portableProbe.mockClear();
    handlers.clear();
    disposeDesktopBackendRegistryMock.mockClear();
    invalidateAcpBackendDiscoveryMock.mockClear();
    refreshManagedAntigravityCatalogMock.mockReset();
    listBackendsMock.mockClear();
    refreshCodexAfterAuthenticationMock.mockClear();
    listThreadsMock.mockClear();
    listThreadsMock.mockResolvedValue([]);
    getDesktopBackendRegistryMock.mockClear();
    providerMocks.resolveTelegramContact.mockReset();
    providerMocks.resolveDiscordContact.mockReset();
    providerMocks.inspectDiscordThreadPermissions.mockReset();
    providerMocks.listDiscordThreadPermissionChannels.mockReset();
    providerMocks.discoverDiscordApplicationId.mockClear();
    providerMocks.buildDiscordThreadPermissionRequestUrl.mockClear();
    providerMocks.resolveMattermostContact.mockReset();
    providerMocks.resolveSlackContact.mockReset();
    providerMocks.buildSlackCreateAppUrl.mockClear();
    messagingConfigMocks.loadDesktopMessagingConfigFromSettings.mockClear();
    leaseCoordinatorMock.applyLatestConfig.mockClear();
    leaseCoordinatorMock.snapshot.mockClear();
    runtimeMock.applyConfig.mockClear();
    runtimeMock.getPlatformCredentialMetadata.mockReset();
    runtimeMock.isEnabled.mockReset();
    runtimeMock.requestCredentialValidation.mockReset();
    childProcessMocks.execFile.mockReset();
    childProcessMocks.spawn.mockReset();
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockReset();
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([]);
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockReset();
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValue({});
    electronMocks.openExternal.mockClear();
    childProcessMocks.execFile.mockImplementation(
      (
        _command: string,
        _args: string[],
        _options: Record<string, unknown>,
        callback: (error: NodeJS.ErrnoException) => void,
      ) => {
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        callback(error);
      },
    );
    childProcessMocks.spawn.mockImplementation(() => {
      throw new Error("unexpected spawn");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("unexpected network fetch in settings IPC test");
      }),
    );
  });

  it.each([true, false])("runs portable verification through the actual Settings IPC handler with scoped key selection: stored=%s", async (useStoredApiKey) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const stateDb = openInMemoryStateDb(); stateDbs.push(stateDb);
    const service = new DesktopSettingsService({ configPath: path.join(tempRoot, "config.toml"), env: {},
      secretStore: new MemoryDesktopSecretStore(),
      tokenMiserStore: new TokenMiserStore(path.join(tempRoot, "token-miser"), { storage: new SqliteTokenMiserStorage(stateDb) }) });
    const provider = { id: "flint", name: "Flint", baseUrl: "https://fixture.example/v1", models: ["fixture"], toolDiscovery: "portable" as const };
    vi.spyOn(service, "resolveCodexModelProviders").mockReturnValue([provider]);
    vi.spyOn(service, "resolveCodexModelProviderKeys").mockResolvedValue({ flint: "fixture-stored" });
    vi.spyOn(service, "resolveCodexCommand").mockResolvedValue({ command: "fixture-codex", source: "config" });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fixture" }] }));
      const body = JSON.parse(init?.body as string);
      return body.tools[0].type === "tool_search" ? new Response("unsupported native discovery", { status: 404 })
        : new Response(JSON.stringify({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] }));
    }));
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);
    try {
      expect(await handlers.get(SETTINGS_TEST_CODEX_MODEL_PROVIDER_CHANNEL)?.({}, { provider, useStoredApiKey })).toMatchObject({
        discovery: { ok: false }, portableDiscovery: { ok: true, model: "fixture", requests: 3 },
      });
      expect(portableProbe).toHaveBeenCalledWith(expect.objectContaining({ id: "flint", toolDiscovery: "portable" }),
        useStoredApiKey ? "fixture-stored" : undefined, "fixture-codex", {});
    } finally { disposeSettingsIpcHandlers(); }
  });

  it("lists decision models through the Settings IPC handler with the saved key, and refuses an unknown provider", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const stateDb = openInMemoryStateDb(); stateDbs.push(stateDb);
    const service = new DesktopSettingsService({ configPath: path.join(tempRoot, "config.toml"), env: {},
      secretStore: new MemoryDesktopSecretStore(),
      tokenMiserStore: new TokenMiserStore(path.join(tempRoot, "token-miser"), { storage: new SqliteTokenMiserStorage(stateDb) }) });
    vi.spyOn(service, "resolveDecisionModelSettings").mockReturnValue({ local: { endpoint: "http://127.0.0.1:9911" } });
    const resolveKey = vi.spyOn(service, "resolveDecisionApiKey").mockImplementation(async (provider) => provider === "jev" ? "fixture-jev-key" : undefined);
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => new Response(JSON.stringify({ models: [{ name: url.includes("typesafe") ? "jev-latest" : "clef-flash" }] })));
    vi.stubGlobal("fetch", fetch);
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_LIST_DECISION_MODELS_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);
    try {
      const list = (provider: unknown) => handlers.get(SETTINGS_LIST_DECISION_MODELS_CHANNEL)?.({}, { provider });
      await expect(list("jev")).resolves.toEqual({ ok: true, models: [{ id: "jev-latest" }] });
      expect(fetch).toHaveBeenLastCalledWith("https://api.typesafe.ai/v1/models", expect.objectContaining({
        headers: { Authorization: "Bearer fixture-jev-key" },
      }));
      await expect(list("local")).resolves.toEqual({ ok: true, models: [{ id: "clef-flash" }] });
      expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:9911/v1/models", expect.objectContaining({ headers: {} }));
      expect(resolveKey.mock.calls.map(([provider]) => provider)).toEqual(["jev", "local"]);
      await expect(list("openai")).resolves.toEqual({ ok: false, detail: "Unknown decision provider." });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { disposeSettingsIpcHandlers(); }
  });

  it("refreshes provider catalogs through the owner's reader, and says so when Codex is not running", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const stateDb = openInMemoryStateDb();
    stateDbs.push(stateDb);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      tokenMiserStore: new TokenMiserStore(path.join(tempRoot, "token-miser"), { storage: new SqliteTokenMiserStorage(stateDb) }),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);
    try {
      await expect(handlers.get(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL)?.({}))
        .rejects.toThrow("Codex is not running");
      let finishRead: () => void = () => undefined;
      const reread = vi.fn((_providerIds?: readonly string[]) => new Promise<void>((resolve) => { finishRead = resolve; }));
      const stop = service.onCodexModelProviderCatalogRefresh(reread);
      let settled = false;
      const refreshed = Promise.resolve(handlers.get(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL)?.(
        {},
        { providerIds: ["mathos", 7] },
      )).then(() => { settled = true; });
      await Promise.resolve();
      // Settings waits for the owner's read, so its list then shows the result.
      expect(reread).toHaveBeenCalledTimes(1);
      expect(reread).toHaveBeenCalledWith(["mathos"]);
      expect(settled).toBe(false);
      finishRead();
      await refreshed;
      expect(settled).toBe(true);
      stop();
    } finally {
      disposeSettingsIpcHandlers();
    }
  });

  it("registers redacted read and write handlers", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("telegramBotToken", "123456789:secret-token");
    const stateDb = openInMemoryStateDb();
    stateDbs.push(stateDb);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      tokenMiserStore: new TokenMiserStore(path.join(tempRoot, "token-miser"), { storage: new SqliteTokenMiserStorage(stateDb) }),
      env: {},
      secretStore,
      now: () => 20,
    });
    const {
      registerSettingsIpcHandlers,
      disposeSettingsIpcHandlers,
    } = await import("../shell/ipc/settings");
    const {
      SETTINGS_READ_BOOTSTRAP_CHANNEL,
      SETTINGS_READ_CHANNEL,
      TOKEN_MISER_READ_USAGE_CHANNEL,
      SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
      SETTINGS_REPLACE_SECRET_CHANNEL,
      SETTINGS_WRITE_CONFIG_CHANNEL,
    } = await import("../../shared/ipc");
    const refreshCodexDiscovery = vi.spyOn(service, "refreshCodexDiscovery");
    const readSettings = vi.spyOn(service, "readSettingsProjection");
    const readUsage = vi.spyOn(service, "readTokenMiserUsage");

    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_READ_BOOTSTRAP_CHANNEL)?.({}),
    ).resolves.toMatchObject({
      snapshot: {
        version: 1,
        configRevision: "config-revision",
        onboarding: { completed: true },
        htmlPreviewRunScripts: true,
        markdown: { incrementalRendering: true, mathRendering: false },
      },
    });
    expect(readSettings).not.toHaveBeenCalled();
    expect(readUsage).not.toHaveBeenCalled();
    const general = desktopConfigStoreMock.read("general");
    if (!("settings" in general) || !general.settings) {
      throw new Error("Missing general settings fixture");
    }
    desktopConfigStoreMock.read.mockReturnValueOnce({
      ...general,
      settings: {
        ...general.settings,
        markdown: { ...general.settings.markdown, incrementalRendering: false },
      },
    } as typeof general);
    await expect(handlers.get(SETTINGS_READ_BOOTSTRAP_CHANNEL)?.({}))
      .resolves.toMatchObject({ snapshot: { markdown: { incrementalRendering: false } } });
    await expect(handlers.get(TOKEN_MISER_READ_USAGE_CHANNEL)?.({}))
      .resolves.toMatchObject({ interceptionCount: 0 });
    expect(readUsage).toHaveBeenCalledTimes(1);
    expect(readSettings).not.toHaveBeenCalled();

    await expect(
      handlers.get(SETTINGS_READ_CHANNEL)?.({}),
    ).resolves.toMatchObject({
      snapshot: {
        fetchedAt: 20,
        messaging: {
          telegram: {
            botToken: {
              configured: true,
              source: "keychain",
            },
          },
        },
      },
    });
    expect(desktopConfigStoreMock.recordProviderDiscovery).not.toHaveBeenCalled();
    await expect(
      handlers.get(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL)?.({}, {}),
    ).rejects.toThrow("requires a Settings or setup user-action intent");
    await handlers.get(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL)?.({}, {
      discoveryIntent: "settings-user-action",
    });
    expect(refreshCodexDiscovery).toHaveBeenCalledOnce();
    readSettings.mockClear();

    const writeResponse = await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          experimental: {
            fullAccessRiskWarningDismissed: true,
          },
        },
      },
    );
    expect(writeResponse).toMatchObject({
      update: {
        normalizedPatch: {
          experimental: { fullAccessRiskWarningDismissed: true },
        },
        scheduledProviderRefreshes: [],
      },
      snapshot: {
        experimental: {
          fullAccessRiskWarningDismissed: { value: true, source: "config" },
        },
      },
    });
    expect(disposeDesktopBackendRegistryMock).not.toHaveBeenCalled();
    expect(readSettings).toHaveBeenCalledOnce();
    const replaceDiscordSecret = () => handlers.get(SETTINGS_REPLACE_SECRET_CHANNEL)?.(
      {},
      {
        secret: "discordBotToken",
        value: "discord-secret",
      },
    );
    await expect(replaceDiscordSecret()).rejects.toThrow(
      "Review and acknowledge the messaging safety principles in Settings → Messaging",
    );
    expect(secretStore.getSecretSync("discordBotToken")).toBeUndefined();
    await service.writeConfigPatchTargeted({
      general: {
        messagingAcknowledgment: { acknowledgedAt: "2026-11-22T12:00:00.000Z", providers: [] },
      },
    });
    const secretResponse = await replaceDiscordSecret();
    expect(secretResponse).toEqual({
      secret: "discordBotToken",
      state: {
        configured: true,
        source: "keychain",
        writable: true,
      },
    });
    expect(readSettings).toHaveBeenCalledOnce();

    const readResponse = await handlers.get(SETTINGS_READ_CHANNEL)?.({});
    const encoded = JSON.stringify(readResponse);
    expect(encoded).toContain("fullAccessRiskWarningDismissed");
    expect(encoded).not.toContain("123456789:secret-token");
    expect(encoded).not.toContain("discord-secret");
    expect(readSettings).toHaveBeenCalledTimes(2);

    disposeSettingsIpcHandlers();
    expect(handlers.has(SETTINGS_READ_CHANNEL)).toBe(false);
    expect(handlers.has(TOKEN_MISER_READ_USAGE_CHANNEL)).toBe(false);
    expect(handlers.has(SETTINGS_READ_BOOTSTRAP_CHANNEL)).toBe(false);
  });

  it("scans only the Codex homes main lists for providers to import", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const codexHome = path.join(tempRoot, "codex");
    const elsewhere = path.join(tempRoot, "elsewhere");
    fs.mkdirSync(codexHome);
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      "[model_providers.compatible]\nbase_url = \"http://127.0.0.1:18080/v1\"\nexperimental_bearer_token = \"sk-file-token\"\n",
    );
    fs.writeFileSync(
      path.join(elsewhere, "config.toml"),
      "[model_providers.other]\nbase_url = \"https://other.example/v1\"\n",
    );
    const stateDb = openInMemoryStateDb();
    stateDbs.push(stateDb);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      tokenMiserStore: new TokenMiserStore(path.join(tempRoot, "token-miser"), { storage: new SqliteTokenMiserStorage(stateDb) }),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    vi.spyOn(service, "readCodexProfiles").mockReturnValue({
      profileRoot: path.join(tempRoot, "profiles"),
      effectiveCodexHome: codexHome,
      profiles: [],
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);

    // A renderer cannot point the scan at another directory.
    const scan = await handlers.get(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL)?.(
      {},
      { codexHome: elsewhere, configPath: path.join(elsewhere, "config.toml") },
    );
    expect(scan).toMatchObject({
      candidates: [{ sourceId: "compatible", baseUrl: "http://127.0.0.1:18080/v1", local: true, needsApiKey: true }],
      skipped: [],
    });
    expect(JSON.stringify(scan)).not.toMatch(/other\.example|sk-file-token/u);

    disposeSettingsIpcHandlers();
    expect(handlers.has(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL)).toBe(false);
  });

  it("downloads and selects the PwrAgent Codex build through Settings, then restores local discovery when disabled", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const configPath = path.join(tempRoot, "config.toml");
    const ensureManaged = vi.fn(async () => ({
      appServerCommand: "/managed/codex-app-server",
      codeModeHostCommand: "/managed/codex-code-mode-host",
      command: "/managed/codex",
      metadata: {
        asset: "pwragent-codex-0.200.0-pwragent.1-windows-x86_64.zip",
        checkedAt: 1,
        installedAt: 1,
        repository: "pwrdrvr/codex",
        schemaVersion: 1,
        sha256: "a".repeat(64),
        tag: "pwragent-v0.200.0-pwragent.1",
        version: "0.200.0-pwragent.1",
      },
    }));
    const discover = vi.fn(async () => ({
      candidates: [{
        command: "/local/codex",
        executable: true,
        selected: true,
        source: "path" as const,
        version: "0.157.1",
      }],
      selectedCommand: "/local/codex",
      selectedSource: "path" as const,
    }));
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover,
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);

    await expect(handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, {
      patch: { models: { codex: { managedBuilds: true } } },
    })).resolves.toMatchObject({
      snapshot: { models: { codex: { managedBuilds: { value: true } } } },
    });
    expect(ensureManaged).toHaveBeenCalledExactlyOnceWith({
      channel: "latest",
      checkMode: "force",
    });
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({
      command: "/managed/codex",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain("managed_builds = true");
    expect(service.resolveTokenMiserEnabled()).toBe(false);
    expect(discover).not.toHaveBeenCalled();

    await expect(handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, {
      patch: { models: { codex: { managedBuilds: false } } },
    })).resolves.toMatchObject({
      snapshot: { models: { codex: { managedBuilds: { value: false } } } },
    });
    expect(discover).toHaveBeenCalledOnce();
    expect(ensureManaged).toHaveBeenCalledOnce();
    await expect(service.resolveCodexCommand()).resolves.toMatchObject({
      command: "/local/codex",
    });
    expect(fs.readFileSync(configPath, "utf8")).toContain("managed_builds = false");
  });

  it("installs the PwrAgent Codex track a Settings write switches to", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const configPath = path.join(tempRoot, "config.toml");
    fs.writeFileSync(configPath, "[models.codex]\nmanaged_builds = true\n");
    const ensureManaged = vi.fn(async (options: { channel: string }) => {
      const tag = options.channel === "prerelease"
        ? "pwragent-v0.201.0-pwragent.1"
        : "pwragent-v0.200.0-pwragent.1";
      const version = tag.slice("pwragent-v".length);
      return {
        appServerCommand: `/managed/${tag}/codex-app-server`,
        codeModeHostCommand: `/managed/${tag}/codex-code-mode-host`,
        command: `/managed/${tag}/codex`,
        metadata: {
          asset: `pwragent-codex-${version}-windows-x86_64.zip`,
          checkedAt: 1,
          installedAt: 1,
          repository: "pwrdrvr/codex",
          schemaVersion: 1,
          sha256: "a".repeat(64),
          tag,
          version,
        },
      };
    });
    const service = new DesktopSettingsService({
      codexDiscoveryCoordinator: {
        discover: vi.fn(async () => ({ candidates: [] })),
        invalidate: vi.fn(),
        resolve: vi.fn(),
      },
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);

    // The release check is an admitted discovery: the handler has to issue
    // the permit for a track change, or the write would persist the track and
    // leave the other track's build running until the next day's check.
    await expect(handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, {
      patch: { models: { codex: { managedBuildChannel: "prerelease" } } },
    })).resolves.toMatchObject({
      snapshot: {
        models: {
          codex: { managedBuildChannel: { value: "prerelease" } },
        },
        runtime: {
          tokenMiser: { managedCodex: { version: "0.201.0-pwragent.1" } },
        },
      },
    });
    expect(ensureManaged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel: "prerelease", checkMode: "force" }),
    );
    expect(fs.readFileSync(configPath, "utf8")).toContain(
      'managed_build_channel = "prerelease"',
    );
  });

  it("leaves the PwrAgent Codex build disabled when its Settings install fails", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const configPath = path.join(tempRoot, "config.toml");
    const ensureManaged = vi.fn(async () => {
      throw new Error("managed Codex download failed");
    });
    const service = new DesktopSettingsService({
      configPath,
      ensureManagedCodexRuntime: ensureManaged,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);

    await expect(handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, {
      patch: { models: { codex: { managedBuilds: true } } },
    })).rejects.toThrow("managed Codex download failed");
    expect(ensureManaged).toHaveBeenCalledExactlyOnceWith({
      channel: "latest",
      checkMode: "force",
    });
    expect(service.resolveManagedCodexEnabled()).toBe(false);
    expect(fs.existsSync(configPath)).toBe(false);
  });

  it.each([true, false])("replies to a held messaging projection using the admitting owner (still running: %s)", async (stillRunning) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    await service.writeConfigPatchTargeted({
      messaging: { enabled: true },
    });
    runtimeMock.isEnabled.mockReturnValue(false);
    leaseCoordinatorMock.snapshot.mockReturnValueOnce({
      instanceId: "test-instance",
      effectiveMessagingEnabled: false,
      leaseHeld: true,
      disabledReason: "Messaging is active in another PwrAgent instance.",
      disabledReasonKind: "lease_held",
      leaseHolder: { instanceId: "other-instance" },
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_READ_MESSAGING_CHANNEL } = await import("../../shared/ipc");

    let running = true;
    const release = Promise.withResolvers<void>();
    const readProjection = service.readMessagingProjection.bind(service);
    vi.spyOn(service, "readMessagingProjection").mockImplementationOnce(async () => {
      await release.promise;
      return await readProjection();
    });
    registerSettingsIpcHandlers(service, { isOwnerRunning: () => running });
    const reply = handlers.get(SETTINGS_READ_MESSAGING_CHANNEL)!({});
    running = stillRunning;
    runtimeMock.isEnabled.mockReturnValue(true);
    release.resolve();
    const { snapshot } = (await reply) as ReadDesktopMessagingSettingsResponse;
    expect(snapshot.messaging.enabled.value).toBe(true);
    expect(snapshot.runtime.disabled).toBe(!stillRunning);
    expect(snapshot.runtime.leaseHolder?.instanceId).toBe(stillRunning ? undefined : "other-instance");
  });

  it.each(["replace", "clear"])("finishes an admitted secret %s without applying it to a replacement runtime", async (action) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const secretStore = new MemoryDesktopSecretStore();
    const service = new DesktopSettingsService({ configPath: path.join(tempRoot, "config.toml"), env: {}, secretStore });
    await service.writeConfigPatchTargeted({
      general: { messagingAcknowledgment: { acknowledgedAt: "2026-11-22T12:00:00.000Z", providers: [] } },
    });
    await service.replaceSecret("discordBotToken", "existing");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_CLEAR_SECRET_CHANNEL, SETTINGS_REPLACE_SECRET_CHANNEL } = await import("../../shared/ipc");
    let running = true;
    registerSettingsIpcHandlers(service, { isOwnerRunning: () => running });
    const channel = action === "clear" ? SETTINGS_CLEAR_SECRET_CHANNEL : SETTINGS_REPLACE_SECRET_CHANNEL;
    const write = handlers.get(channel)!({}, { secret: "discordBotToken", value: "updated" });
    running = false;
    await write;
    expect(secretStore.getSecretSync("discordBotToken")).toBe(action === "clear" ? undefined : "updated");
    expect(leaseCoordinatorMock.applyLatestConfig).not.toHaveBeenCalled();
  });

  it("uses startup messaging identity as the last credential result when no manual test ran", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    runtimeMock.getPlatformCredentialMetadata.mockReturnValue({
      account: "@pwragent_bot",
      detail: "api.telegram.org",
      observedAt: 1234,
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL } = await import("../../shared/ipc");

    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_LAST_CREDENTIAL_TEST_CHANNEL)?.(
        {},
        { kind: "telegram" },
      ),
    ).resolves.toMatchObject({
      account: "@pwragent_bot",
      detail: "api.telegram.org",
      kind: "telegram",
      status: "ok",
      testedAt: 1234,
    });
  });

  it("awaits launchpad updates when a profile model default is saved", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-model-default-ipc-"));
    tempRoots.push(tempRoot);
    const db = openInMemoryStateDb();
    stateDbs.push(db);
    const store = new SqliteOverlayStore(db);
    const configPath = path.join(tempRoot, "config.toml");
    const service = new DesktopSettingsService({
      configPath, env: {}, secretStore: new MemoryDesktopSecretStore(),
      configStore: new DesktopConfigStore({
        configPath,
        applyProviderModelDefaults: (previous, next) => store.applyProviderModelDefaults(previous, next),
      }),
    });
    const before = { codex: { model: "gpt-6-sol", reasoningEffortsByModel: { "gpt-6-sol": "high" } } };
    const after = { codex: { model: "gpt-6.1-sol", reasoningEffortsByModel: { "gpt-6.1-sol": "low" } } };
    await service.writeConfigPatchTargeted({ models: { providerDefaults: before } });
    await store.setLaunchpadDefaults({ backend: "codex", model: "gpt-6-sol", reasoningEffort: "high" });
    await store.upsertDirectoryLaunchpad({
      directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "Repo",
      backend: "codex", executionMode: "default", workMode: "local", prompt: "draft",
      model: "gpt-6-sol", reasoningEffort: "high", createdAt: 1, updatedAt: 1,
    });
    const onConfigPatchWritten = vi.fn();
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service, { onConfigPatchWritten });
    const patch = { models: { providerDefaults: after } };
    await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, { patch });
    expect(onConfigPatchWritten).toHaveBeenCalledWith(patch);
    expect(await store.getLaunchpadDefaults()).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low" });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/repo" })).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low", prompt: "draft" });
    expect(disposeDesktopBackendRegistryMock).not.toHaveBeenCalled();
  });

  it("does not rebuild backend clients after targeted model settings changes", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");
    const refreshCodexDiscovery = vi.spyOn(service, "refreshCodexDiscovery");

    registerSettingsIpcHandlers(service);

    await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          models: {
            codex: {
              profile: "work",
            },
          },
        },
      },
    );
    expect(disposeDesktopBackendRegistryMock).not.toHaveBeenCalled();
    expect(refreshCodexDiscovery).not.toHaveBeenCalled();

    await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          models: {
            codex: {
              path: "codex-next",
            },
          },
        },
      },
    );
    expect(refreshCodexDiscovery).toHaveBeenCalledOnce();
    await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          acpAgents: {
            gemini: {
              enabled: false,
            },
          },
        },
      },
    );
    await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          acpAgents: {
            grok: {
              cliPath: "/tmp/pwragent-grok-arm64/grok",
            },
          },
        },
      },
    );

    expect(disposeDesktopBackendRegistryMock).not.toHaveBeenCalled();
    expect(invalidateAcpBackendDiscoveryMock).not.toHaveBeenCalled();
  });

  it("does not run the saved Codex path when discovery rejected it", async () => {
    const service = {
      resolveCodexCommand: vi.fn(async () => {
        throw new Error("Codex CLI is older than the minimum supported version");
      }),
      readSettings: vi.fn(async () => ({
        models: {
          codex: {
            discovery: {
              selectedCommand: undefined,
              candidates: [
                {
                  command: "/opt/homebrew/bin/codex",
                  executable: false,
                  failureReason: "codex_too_old",
                  selected: false,
                  source: "path",
                  version: "0.94.0",
                },
              ],
            },
            path: {
              value: "/opt/homebrew/bin/codex",
            },
          },
        },
      })),
      resolveTelegramBotTokenSync: vi.fn(),
      resolveDiscordBotTokenSync: vi.fn(),
      resolveMattermostBotTokenSync: vi.fn(),
      resolveMattermostServerUrlSync: vi.fn(),
      resolveSlackBotTokenSync: vi.fn(),
      resolveSlackAppTokenSync: vi.fn(),
      resolveLineChannelAccessTokenSync: vi.fn(),
      resolveGrokApiKey: vi.fn(),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_TEST_CREDENTIALS_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_TEST_CREDENTIALS_CHANNEL)?.(
        {},
        { kind: "codex" },
      ),
    ).resolves.toMatchObject({
      kind: "codex",
      status: "unset",
    });
    expect(childProcessMocks.execFile).not.toHaveBeenCalled();

    disposeSettingsIpcHandlers();
  });

  it("opens the official Slack create-from-manifest URL in the system browser", async () => {
    const service = {
      readSettings: vi.fn(),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL)?.({}, { open: true }),
    ).resolves.toMatchObject({
      opened: true,
      oversized: false,
      url: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
      manifestJson: "{}",
    });
    expect(providerMocks.buildSlackCreateAppUrl).toHaveBeenCalledTimes(1);
    expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
    );

    disposeSettingsIpcHandlers();
  });

  it("names the Slack app, and its bot, what the operator chose", async () => {
    const service = {
      readSettings: vi.fn(),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await handlers.get(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL)?.(
      {},
      { open: false, appName: "  PwrAgent - fixture-user " },
    );
    const [options] = providerMocks.buildSlackCreateAppUrl.mock.calls[0] as unknown as [
      { manifest: { display_information: { name: string }; features: { bot_user: { display_name: string } } } },
    ];
    expect(options.manifest.display_information.name).toBe("PwrAgent - fixture-user");
    // The @ name is the bot's display name, not the app name.
    expect(options.manifest.features.bot_user.display_name).toBe("PwrAgent - fixture-user");

    providerMocks.buildSlackCreateAppUrl.mockClear();
    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL)?.(
        {},
        { open: true, appName: "PwrAgent - a name far too long for Slack" },
      ),
    ).rejects.toThrow("Slack app names are at most 35 characters.");
    expect(providerMocks.buildSlackCreateAppUrl).not.toHaveBeenCalled();
    expect(electronMocks.openExternal).not.toHaveBeenCalled();

    disposeSettingsIpcHandlers();
  });

  it("opens Slack Apps and returns the manifest for an existing app update", async () => {
    const service = {
      readSettings: vi.fn(),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_CREATE_APP_CHANNEL)?.(
        {},
        { mode: "update", open: true },
      ),
    ).resolves.toMatchObject({
      opened: true,
      oversized: false,
      url: "https://api.slack.com/apps",
      manifestJson: "{}",
    });
    expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://api.slack.com/apps",
    );

    disposeSettingsIpcHandlers();
  });

  it("opens the connected Slack app's Basic Information page from its app token", async () => {
    const resolveSlackAppTokenSync = vi.fn(
      () => "xapp-1-A0FAKEAPP01-1234567890123-0123456789abcdef",
    );
    const service = {
      readSettings: vi.fn(),
      resolveSlackAppTokenSync,
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_APP_SETTINGS_CHANNEL)?.({}),
    ).resolves.toEqual({
      url: "https://api.slack.com/apps/A0FAKEAPP01/general",
      appSpecific: true,
    });
    expect(providerMocks.buildSlackAppSettingsUrl).toHaveBeenCalledWith(
      "xapp-1-A0FAKEAPP01-1234567890123-0123456789abcdef",
    );
    expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://api.slack.com/apps/A0FAKEAPP01/general",
    );

    disposeSettingsIpcHandlers();
  });

  it("opens a direct message with the Slack app in the bot's workspace", async () => {
    const service = {
      readSettings: vi.fn(),
      resolveSlackAppTokenSync: vi.fn(
        () => "xapp-1-A0FAKEAPP01-1234567890123-0123456789abcdef",
      ),
      resolveSlackBotTokenSync: vi.fn(() => "xoxb-fake-bot-token"),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
    ).resolves.toEqual({
      url: "https://slack.com/app_redirect?app=A0FAKEAPP01&team=T0FAKETEAM1",
      workspaceKnown: true,
      desktopApp: false,
    });
    expect(providerMocks.readSlackTeamId).toHaveBeenCalledExactlyOnceWith(
      "xoxb-fake-bot-token",
    );
    expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      "https://slack.com/app_redirect?app=A0FAKEAPP01&team=T0FAKETEAM1",
    );

    // Slack not naming the workspace still opens the app; Slack asks which.
    providerMocks.readSlackTeamId.mockResolvedValueOnce(undefined);
    electronMocks.openExternal.mockClear();
    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
    ).resolves.toEqual({
      url: "https://slack.com/app_redirect?app=A0FAKEAPP01",
      workspaceKnown: false,
      desktopApp: false,
    });

    disposeSettingsIpcHandlers();
  });

  it("opens the Slack desktop app on the Messages tab when it is installed", async () => {
    const service = {
      readSettings: vi.fn(),
      resolveSlackAppTokenSync: vi.fn(
        () => "xapp-1-A0FAKEAPP01-1234567890123-0123456789abcdef",
      ),
      resolveSlackBotTokenSync: vi.fn(() => "xoxb-fake-bot-token"),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL } = await import("../../shared/ipc");
    const appLink = "slack://app?team=T0FAKETEAM1&id=A0FAKEAPP01&tab=messages";

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);
    electronMocks.getApplicationNameForProtocol.mockReturnValue("Slack");
    try {
      await expect(
        handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
      ).resolves.toEqual({ url: appLink, workspaceKnown: true, desktopApp: true });
      expect(electronMocks.getApplicationNameForProtocol).toHaveBeenCalledWith(appLink);
      expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(appLink);

      // The app claimed the scheme but would not open it: the browser still can.
      electronMocks.openExternal.mockClear();
      electronMocks.openExternal.mockImplementation(async (url: string) => {
        if (url.startsWith("slack:")) throw new Error("no handler");
      });
      await expect(
        handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
      ).resolves.toMatchObject({ desktopApp: false });
      expect(electronMocks.openExternal.mock.calls.map(([url]) => url)).toEqual([
        appLink,
        "https://slack.com/app_redirect?app=A0FAKEAPP01&team=T0FAKETEAM1",
      ]);

      // Without a workspace there is no desktop link to try.
      electronMocks.openExternal.mockClear();
      providerMocks.readSlackTeamId.mockResolvedValueOnce(undefined);
      await expect(
        handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
      ).resolves.toMatchObject({ desktopApp: false, workspaceKnown: false });
      expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(
        "https://slack.com/app_redirect?app=A0FAKEAPP01",
      );
    } finally {
      electronMocks.getApplicationNameForProtocol.mockReturnValue("");
      electronMocks.openExternal.mockImplementation(async () => undefined);
      disposeSettingsIpcHandlers();
    }
  });

  it("refuses to open a Slack DM before an app-level token names the app", async () => {
    const service = {
      readSettings: vi.fn(),
      resolveSlackAppTokenSync: vi.fn(() => undefined),
      resolveSlackBotTokenSync: vi.fn(() => "xoxb-fake-bot-token"),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);
    electronMocks.openExternal.mockClear();

    await expect(
      handlers.get(SETTINGS_OPEN_SLACK_APP_MESSAGES_CHANNEL)?.({}),
    ).rejects.toThrow("Save the App-Level Token first.");
    expect(electronMocks.openExternal).not.toHaveBeenCalled();

    disposeSettingsIpcHandlers();
  });

  it("checks and opens Discord's suggested thread-reply permission request", async () => {
    const service = {
      readSettings: vi.fn(),
    } as unknown as DesktopSettingsService;
    const discordConfig = {
      discord: {
        applicationId: "1480556454498009351",
        botToken: "discord-token",
      },
    };
    messagingConfigMocks.loadDesktopMessagingConfigFromSettings
      .mockResolvedValueOnce(discordConfig)
      .mockResolvedValueOnce(discordConfig)
      .mockResolvedValueOnce(discordConfig)
      .mockResolvedValueOnce({
        discord: {
          botToken: "discord-token",
        },
      });
    providerMocks.listDiscordThreadPermissionChannels.mockResolvedValue({
      channels: [
        {
          id: "1480556454498009352",
          kind: "text",
          name: "general",
        },
      ],
      guildId: "1480556454498009353",
      guildName: "PwrAgent test guild",
      status: "ok",
    });
    providerMocks.inspectDiscordThreadPermissions.mockResolvedValue({
      channelId: "1480556454498009352",
      checkedAt: 1,
      durationMs: 1,
      guildId: "1480556454498009353",
      permissions: [],
      status: "ok",
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL,
      SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL,
      SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_LIST_DISCORD_THREAD_PERMISSION_CHANNELS_CHANNEL)?.(
        {},
        { guildId: "1480556454498009353" },
      ),
    ).resolves.toMatchObject({
      channels: [expect.objectContaining({ name: "general" })],
      status: "ok",
    });
    expect(providerMocks.listDiscordThreadPermissionChannels).toHaveBeenCalledWith({
      botToken: "discord-token",
      guildId: "1480556454498009353",
    });

    await expect(
      handlers.get(SETTINGS_INSPECT_DISCORD_THREAD_PERMISSIONS_CHANNEL)?.(
        {},
        {
          channelId: "1480556454498009352",
          guildId: "1480556454498009353",
        },
      ),
    ).resolves.toMatchObject({ status: "ok" });
    expect(providerMocks.inspectDiscordThreadPermissions).toHaveBeenCalledWith({
      botToken: "discord-token",
      channelId: "1480556454498009352",
      guildId: "1480556454498009353",
    });

    await expect(
      handlers.get(SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL)?.(
        {},
        { guildId: "1480556454498009353", open: true },
      ),
    ).resolves.toMatchObject({ opened: true });
    expect(providerMocks.buildDiscordThreadPermissionRequestUrl).toHaveBeenCalledWith({
      applicationId: "1480556454498009351",
      guildId: "1480556454498009353",
    });
    expect(electronMocks.openExternal).toHaveBeenCalledWith(
      "https://discord.com/oauth2/authorize?client_id=1480556454498009351",
    );
    expect(providerMocks.discoverDiscordApplicationId).not.toHaveBeenCalled();

    await expect(
      handlers.get(SETTINGS_OPEN_DISCORD_THREAD_PERMISSION_CHANNEL)?.(
        {},
        { guildId: "1480556454498009353", open: false },
      ),
    ).resolves.toMatchObject({ opened: false });
    expect(providerMocks.discoverDiscordApplicationId).toHaveBeenCalledWith({
      botToken: "discord-token",
    });
    expect(
      providerMocks.buildDiscordThreadPermissionRequestUrl,
    ).toHaveBeenLastCalledWith({
      applicationId: "1480556454498009351",
      guildId: "1480556454498009353",
    });

    disposeSettingsIpcHandlers();
  });

  it.each(["native", "windows"])("recovers a rejected profile and refreshes its backend with %s paths", async (pathStyle) => {
    const { codexAuthState } = await import("../codex-auth-state");
    const { CodexAppServerClient } = await import("../codex-app-server/desktop-client");
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-auth-recovery-"));
    tempRoots.push(tempRoot);
    const root = pathStyle === "windows" ? String.raw`C:\Users\fixture\.codex` : tempRoot;
    const discovery = await import("@pwrdrvr/codex-discovery");
    const resolveHome = vi.spyOn(discovery, "resolveDefaultCodexHome").mockReturnValue(root);
    vi.stubEnv("CODEX_HOME", root);
    codexAuthState.reject(root);
    childProcessMocks.spawn.mockImplementation(() => createMockSpawnChild((child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", "Logged in using ChatGPT");
        child.emit("close", 0);
      });
    }));
    const probe = vi.spyOn(CodexAppServerClient.prototype, "readRateLimits")
      .mockRejectedValueOnce(new Error("401 Unauthorized"))
      .mockResolvedValueOnce([]);
    const close = vi.spyOn(CodexAppServerClient.prototype, "close").mockResolvedValue();
    const service = {
      resolveCodexCommand: vi.fn(async () => ({ command: "codex", source: "config" })),
      readCodexProfiles: vi.fn(() => ({ effectiveCodexHome: root.replace(/\\/g, "/") })),
    } as unknown as DesktopSettingsService;
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL } = await import("../../shared/ipc");
    registerSettingsIpcHandlers(service);
    refreshCodexAfterAuthenticationMock.mockRejectedValueOnce(new Error("Thread refresh failed"));
    try {
      const check = handlers.get(SETTINGS_CHECK_CODEX_AUTH_PROFILE_STATUS_CHANNEL)!;
      await expect(check({}, { profile: "" })).resolves.toMatchObject({ authenticated: false });
      expect(codexAuthState.isBlocked(root)).toBe(true);
      await expect(check({}, { profile: "" })).rejects.toThrow("Thread refresh failed");
      expect(codexAuthState.isBlocked(root)).toBe(false);
      await expect(check({}, { profile: "" })).resolves.toMatchObject({ authenticated: true });
      expect(refreshCodexAfterAuthenticationMock).toHaveBeenCalledTimes(2);
      await expect(check({}, { profile: "" })).resolves.toMatchObject({ authenticated: true });
      expect(refreshCodexAfterAuthenticationMock).toHaveBeenCalledTimes(2);
      expect(refreshCodexAfterAuthenticationMock).toHaveBeenCalledWith(
        expect.objectContaining({ intent: "settings-user-action" }),
      );
      expect(probe).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      resolveHome.mockRestore();
      probe.mockRestore();
      close.mockRestore();
      codexAuthState.verified(root);
      disposeSettingsIpcHandlers();
    }
  });

  it("starts named Codex auth profile login with the browser OAuth flow", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const codexHome = path.join(tempRoot, "codex");
    vi.stubEnv("CODEX_HOME", codexHome);
    const service = {
      resolveCodexCommand: vi.fn(async () => ({
        command: "/Applications/Codex.app/Contents/Resources/codex",
        source: "config" as const,
      })),
    } as unknown as DesktopSettingsService;
    const loginUrl =
      "https://auth.openai.com/oauth/authorize?client_id=codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
    childProcessMocks.spawn.mockImplementation(() => {
      return createMockSpawnChild((child) => {
        queueMicrotask(() => {
          child.stdout.emit("data", `If your browser did not open, navigate to:\n${loginUrl}\n`);
        });
      });
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.(
        {},
        { profile: "work" },
      ),
    ).resolves.toMatchObject({
      codexHome: path.join(codexHome, "profiles", "work"),
      loginUrl,
      profile: "work",
      started: true,
    });
    expect(childProcessMocks.spawn).toHaveBeenCalledExactlyOnceWith(
      "/Applications/Codex.app/Contents/Resources/codex",
      ["login"],
      expect.objectContaining({
        env: expect.objectContaining({
          CODEX_HOME: path.join(codexHome, "profiles", "work"),
        }),
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    expect(electronMocks.openExternal).toHaveBeenCalledExactlyOnceWith(loginUrl);

    disposeSettingsIpcHandlers();
  });

  it("keeps the newest Codex login process tracked when restarting login", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const codexHome = path.join(tempRoot, "codex");
    vi.stubEnv("CODEX_HOME", codexHome);
    const service = {
      resolveCodexCommand: vi.fn(async () => ({
        command: "/Applications/Codex.app/Contents/Resources/codex",
        source: "config" as const,
      })),
    } as unknown as DesktopSettingsService;
    const loginUrl =
      "https://auth.openai.com/oauth/authorize?client_id=codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
    const children: Array<ReturnType<typeof createMockSpawnChild>> = [];
    childProcessMocks.spawn.mockImplementation(() => {
      const child = createMockSpawnChild((spawnedChild) => {
        queueMicrotask(() => {
          spawnedChild.stdout.emit("data", `If your browser did not open:\n${loginUrl}\n`);
        });
      });
      child.pid = 321 + children.length;
      children.push(child);
      return child;
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.(
      {},
      { profile: "work" },
    );
    await handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.(
      {},
      { profile: "work" },
    );
    expect(children[0]?.kill).toHaveBeenCalledOnce();

    children[0]?.emit("close", 0);
    disposeSettingsIpcHandlers();

    expect(children[1]?.kill).toHaveBeenCalledOnce();
  });

  it("cancels only the requested profile's active Codex login process", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const codexHome = path.join(tempRoot, "codex");
    vi.stubEnv("CODEX_HOME", codexHome);
    const service = {
      resolveCodexCommand: vi.fn(async () => ({
        command: "/Applications/Codex.app/Contents/Resources/codex",
        source: "config" as const,
      })),
    } as unknown as DesktopSettingsService;
    const loginUrl =
      "https://auth.openai.com/oauth/authorize?client_id=codex&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
    const children: Array<ReturnType<typeof createMockSpawnChild>> = [];
    childProcessMocks.spawn.mockImplementation(() => {
      const child = createMockSpawnChild((spawnedChild) => {
        queueMicrotask(() => {
          spawnedChild.stdout.emit("data", `If your browser did not open:\n${loginUrl}\n`);
        });
      });
      child.pid = 700 + children.length;
      children.push(child);
      return child;
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
      SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile: "work" });
    await handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile: "personal" });

    expect(
      await handlers.get(SETTINGS_CANCEL_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.({}, { profile: "work" }),
    ).toEqual({ cancelled: true, profile: "work" });
    expect(children[0]?.kill).toHaveBeenCalledOnce();
    expect(children[1]?.kill).not.toHaveBeenCalled();

    disposeSettingsIpcHandlers();
    expect(children[1]?.kill).toHaveBeenCalledOnce();
  });

  it("treats Codex login exit without a link as authenticated when status passes", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const codexHome = path.join(tempRoot, "codex");
    vi.stubEnv("CODEX_HOME", codexHome);
    const service = {
      resolveCodexCommand: vi.fn(async () => ({
        command: "/Applications/Codex.app/Contents/Resources/codex",
        source: "config" as const,
      })),
    } as unknown as DesktopSettingsService;
    childProcessMocks.spawn.mockImplementation((_command: string, args: string[]) => {
      if (args.join(" ") === "login status") {
        return createMockSpawnChild((child) => {
          queueMicrotask(() => {
            child.stdout.emit("data", "Logged in as user@example.com");
            child.emit("close", 0);
          });
        });
      }
      return createMockSpawnChild((child) => {
        queueMicrotask(() => {
          child.emit("close", 0);
        });
      });
    });
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL,
    } = await import("../../shared/ipc");

    disposeSettingsIpcHandlers();
    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_START_CODEX_AUTH_PROFILE_LOGIN_CHANNEL)?.(
        {},
        { profile: "work" },
      ),
    ).resolves.toMatchObject({
      authenticated: true,
      codexHome: path.join(codexHome, "profiles", "work"),
      profile: "work",
      started: false,
    });
    expect(childProcessMocks.spawn).toHaveBeenNthCalledWith(
      1,
      "/Applications/Codex.app/Contents/Resources/codex",
      ["login"],
      expect.objectContaining({
        env: expect.objectContaining({
          CODEX_HOME: path.join(codexHome, "profiles", "work"),
        }),
      }),
    );
    expect(childProcessMocks.spawn).toHaveBeenNthCalledWith(
      2,
      "/Applications/Codex.app/Contents/Resources/codex",
      ["login", "status"],
      expect.objectContaining({
        env: expect.objectContaining({
          CODEX_HOME: path.join(codexHome, "profiles", "work"),
        }),
      }),
    );

    disposeSettingsIpcHandlers();
  });

  it("hot-applies messaging config writes without defeating a launch disable override", async () => {
    vi.stubEnv("PWRAGENT_DISABLE_MESSAGING", "1");
    runtimeMock.isEnabled.mockReturnValue(false);
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("telegramBotToken", "settings-telegram-token");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore,
      now: () => 20,
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { SETTINGS_WRITE_CONFIG_CHANNEL } = await import("../../shared/ipc");

    registerSettingsIpcHandlers(service);

    await expect(handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.({}, {
      patch: { messaging: { telegram: { enabled: true } } },
    })).rejects.toThrow("Review and acknowledge the messaging safety principles in Settings → Messaging");
    expect(runtimeMock.applyConfig).not.toHaveBeenCalled();

    // The competing lease can clear while the write applies its messaging config.
    leaseCoordinatorMock.snapshot.mockReturnValueOnce({
      ...leaseCoordinatorMock.snapshot(),
      disabledReasonKind: "lease_held",
      leaseHolder: { instanceId: "former-owner" },
    });
    const reply = await handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)?.(
      {},
      {
        patch: {
          general: {
            messagingAcknowledgment: { acknowledgedAt: "2026-11-22T12:00:00.000Z", providers: [] },
          },
          messaging: {
            telegram: {
              enabled: true,
            },
          },
        },
      },
    );

    expect(reply).toHaveProperty("snapshot.runtime.messaging");
    expect(reply).not.toHaveProperty("snapshot.runtime.messaging.leaseHolder");
    expect(runtimeMock.applyConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: true,
        telegram: expect.objectContaining({
          botToken: "settings-telegram-token",
          authorizedActorIds: [],
        }),
      }),
      { allowStart: false },
    );
    expect(
      messagingConfigMocks.loadDesktopMessagingConfigFromSettings,
    ).toHaveBeenCalledWith(service, process.env, {
      logStartupEligibility: true,
    });
  });

  it("resolves messaging contacts through provider packages", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    const secretStore = new MemoryDesktopSecretStore();
    await secretStore.setSecret("telegramBotToken", "telegram-token");
    await secretStore.setSecret("slackBotToken", "slack-token");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore,
      now: () => 20,
    });
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const {
      SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL,
    } = await import("../../shared/ipc");
    providerMocks.resolveTelegramContact.mockResolvedValue({
      status: "ok",
      id: "8460800771",
      displayName: "<script>alert(1)</script>Harold\u202e",
      handle: "@hunt<haro>",
    });

    registerSettingsIpcHandlers(service);

    await expect(
      handlers.get(SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL)?.(
        {},
        {
          platform: "telegram",
          kind: "user",
          id: "8460800771",
        },
      ),
    ).resolves.toMatchObject({
      status: "ok",
      displayName: "Harold",
      handle: "@hunt",
    });
    expect(providerMocks.resolveTelegramContact).toHaveBeenCalledExactlyOnceWith(
      { botToken: "telegram-token" },
      { id: "8460800771", kind: "user" },
    );

    providerMocks.resolveSlackContact.mockResolvedValue({
      status: "ok",
      id: "U079K80HTGS",
      displayName: "Harold Hunt",
      handle: "@hhunt",
    });
    await expect(
      handlers.get(SETTINGS_RESOLVE_MESSAGING_CONTACT_CHANNEL)?.(
        {},
        {
          platform: "slack",
          kind: "user",
          id: "U079K80HTGS",
        },
      ),
    ).resolves.toMatchObject({
      status: "ok",
      displayName: "Harold Hunt",
      handle: "@hhunt",
    });
    expect(providerMocks.resolveSlackContact).toHaveBeenCalledExactlyOnceWith(
      { botToken: "slack-token" },
      { id: "U079K80HTGS", kind: "user" },
    );
  });

  it("lists locally discovered ACP agents without a registry install", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      {
        backendId: "acp:gemini",
        registryId: "gemini",
        name: "Gemini CLI",
        version: "0.42.0",
        distributionKind: "local",
        distributionSource: "gemini --acp --skip-trust",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1234,
        updatedAt: 1234,
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--acp", "--skip-trust"],
          env: {},
        },
      },
    ]);
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValue({
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 2222,
        checkedAt: 2222,
        source: "session-new",
        configOptions: [
          {
            id: "permission-mode",
            label: "Permission mode",
            type: "select",
            category: "mode",
            currentValue: "default",
            values: [{ value: "default", label: "Default" }],
          },
        ],
      },
    });
    const { initializeAppState, disposeAppState } = await import("../state/app-state");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState("bootstrap");
    try {
      registerSettingsIpcHandlers(service);
      // Even before any discovery (cache-only read), all four supported
      // providers render as their own not-installed placeholder entries —
      // known providers never vanish just because they're undiscovered.
      const cached = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: false },
      )) as
        | {
            entries?: Array<{
              registryId: string;
              installed: boolean;
              installStatus: string;
            }>;
          }
        | undefined;
      expect(cached?.entries?.map((entry) => entry.registryId)).toEqual([
        "gemini",
        "kimi",
        "grok",
        "qwen",
        "antigravity",
        "opencode",
      ]);
      for (const enabled of [true, false]) {
        await service.writeConfigPatchTargeted({ acpAgents: { grok: { enabled } } });
        const response = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          { refresh: false },
        )) as { entries?: unknown[] } | undefined;
        expect(response?.entries).toContainEqual(expect.objectContaining({
          registryId: "grok",
          enabled,
        }));
      }
      expect(
        cached?.entries?.every(
          (entry) =>
            entry.installed === false && entry.installStatus === "not-installed",
        ),
      ).toBe(true);
      const discoveredOnly = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", probeCapabilities: false },
      )) as { entries?: unknown[] } | undefined;
      expect(discoveredOnly?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            backendId: "acp:gemini",
            installed: true,
          }),
        ]),
      );
      expect(
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities,
      ).not.toHaveBeenCalled();

      const { applyDesktopSettingsPatch } = await import(
        "../settings/desktop-config"
      );
      applyDesktopSettingsPatch(
        path.join(tempRoot, ".bootstrap", "config.toml"),
        { acpAgents: { gemini: { enabled: true } } },
      );
      const refreshed = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", force: true, registryIds: ["gemini"] },
      )) as { entries?: unknown[] } | undefined;
      expect(refreshed?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            backendId: "acp:gemini",
            registryId: "gemini",
            name: "Gemini CLI",
            distributionKind: "local",
            distributionSource: "gemini --acp --skip-trust",
            installed: true,
            installStatus: "installed",
            installable: false,
            allowlistRuleId: "local-gemini-cli",
            lastDiscoveredAt: 2222,
            runtime: expect.objectContaining({
              discoveredAt: 2222,
            }),
          }),
        ]),
      );
      expect(
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ backendId: "acp:gemini" }),
        expect.objectContaining({
          cwd: path.join(
            tempRoot,
            ".bootstrap",
            "state",
            "acp-discovery-workspace",
          ),
          requestTimeoutMs: 10 * 60_000,
        }),
      );
      expect(
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabledRegistryIds: ["gemini"] }),
      );
      expect(
        fs.existsSync(path.join(tempRoot, "profiles", "default")),
      ).toBe(false);
    } finally {
      disposeAppState();
    }
  });

  // A Settings model refresh launches the agent itself. It must reach the
  // endpoint and account the agent's turns use, and like any launch outside
  // a turn it applies every row or none.
  it.each([true, false])(
    "gives a Settings probe the agent's environment rows, all or none (vault key usable: %s)",
    async (usable) => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
      tempRoots.push(tempRoot);
      vi.stubEnv("PWRAGENT_HOME", tempRoot);
      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
        {
          backendId: "acp:gemini",
          registryId: "gemini",
          name: "Gemini CLI",
          version: "0.42.0",
          distributionKind: "local",
          distributionSource: "gemini --acp --skip-trust",
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
          allowlistRuleId: "local-gemini-cli",
          installedAt: 1234,
          updatedAt: 1234,
          launchDescriptor: {
            backendId: "acp:gemini",
            registryId: "gemini",
            distributionKind: "local",
            command: "gemini",
            args: ["--acp", "--skip-trust"],
            env: {},
          },
        },
      ]);
      const { initializeAppState, disposeAppState } = await import("../state/app-state");
      const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
      const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
      const { applyDesktopSettingsPatch } = await import("../settings/desktop-config");
      const service = new DesktopSettingsService({
        configPath: path.join(tempRoot, "config.toml"),
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
        now: () => 20,
      });
      const secret = "AIza-settings-probe-value";

      initializeAppState("bootstrap");
      try {
        const created = await service.createApiKey({
          provider: "custom",
          name: "Gemini team key",
          value: secret,
          allowedFeatures: ["agent_environment"],
        });
        const keyId = created.key!.id;
        await service.writeConfigPatchTargeted({
          models: {
            providerEnvOverlays: {
              "acp:gemini": {
                env: [
                  { name: "GOOGLE_CLOUD_LOCATION", value: { kind: "literal", value: "us-central1" } },
                  { name: "GEMINI_API_KEY", value: { kind: "secretRef", apiKeyId: keyId } },
                ],
                customModels: [],
              },
            },
          },
        });
        if (!usable) await service.deleteApiKey({ id: keyId });
        registerSettingsIpcHandlers(service);
        applyDesktopSettingsPatch(
          path.join(tempRoot, ".bootstrap", "config.toml"),
          { acpAgents: { gemini: { enabled: true } } },
        );
        await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          { refresh: true, discoveryIntent: "settings-user-action", force: true, registryIds: ["gemini"] },
        );
        const probeOptions = acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mock.calls
          .map((call) => (call as unknown[])[1] as {
            resolveProviderEnvOverlay?: () => Promise<{ applyTo: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv } | undefined>;
          })
          .at(-1);
        expect(probeOptions?.resolveProviderEnvOverlay).toBeTypeOf("function");
        const overlay = await probeOptions!.resolveProviderEnvOverlay!();
        const launched = overlay?.applyTo({ PATH: "/usr/bin" }) ?? { PATH: "/usr/bin" };
        expect({
          location: launched.GOOGLE_CLOUD_LOCATION,
          key: launched.GEMINI_API_KEY,
        }).toEqual(usable
          ? { location: "us-central1", key: secret }
          : { location: undefined, key: undefined });
      } finally {
        disposeAppState();
      }
    },
  );

  // The cached model list must describe the rows the agent runs with now.
  it("re-probes an agent's capabilities after its environment rows change, and only then", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      {
        backendId: "acp:gemini",
        registryId: "gemini",
        name: "Gemini CLI",
        version: "0.42.0",
        distributionKind: "local",
        distributionSource: "gemini --acp --skip-trust",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1234,
        updatedAt: 1234,
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--acp", "--skip-trust"],
          env: {},
        },
      },
    ]);
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValue({
      runtimeCapabilities: { schemaVersion: 1, status: "discovered", discoveredAt: Date.now(), checkedAt: Date.now(), source: "session-new" },
    });
    const { initializeAppState, disposeAppState } = await import("../state/app-state");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const { applyDesktopSettingsPatch } = await import("../settings/desktop-config");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const saveRegion = async (region: string) => {
      await service.writeConfigPatchTargeted({
        models: {
          providerEnvOverlays: {
            "acp:gemini": {
              env: [{ name: "GOOGLE_CLOUD_LOCATION", value: { kind: "literal", value: region } }],
              customModels: [],
            },
          },
        },
      });
    };
    const refresh = async (force: boolean) => {
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", registryIds: ["gemini"], ...(force ? { force: true } : {}) },
      );
      return acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mock.calls.length;
    };

    initializeAppState("bootstrap");
    try {
      await saveRegion("us-central1");
      registerSettingsIpcHandlers(service);
      applyDesktopSettingsPatch(
        path.join(tempRoot, ".bootstrap", "config.toml"),
        { acpAgents: { gemini: { enabled: true } } },
      );
      expect(await refresh(true)).toBe(1);
      // Nothing changed: the cache is fresh.
      expect(await refresh(false)).toBe(1);
      await saveRegion("europe-west4");
      expect(await refresh(false)).toBe(2);
      expect(await refresh(false)).toBe(2);
    } finally {
      disposeAppState();
    }
  });

  it.each(["signed-in", "sign-in-required"] as const)(
    "uses the Claude profile environment during bootstrap when auth status is %s",
    async (authStatus) => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
      tempRoots.push(tempRoot);
      vi.stubEnv("PWRAGENT_HOME", tempRoot);
      const { initializeAppState, disposeAppState } = await import("../state/app-state");
      const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
      const { SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL } = await import("../../shared/ipc");
      const claudeExecutable = await import("../claude/claude-executable");
      const claudeSessionReader = await import("../claude/claude-session-reader");
      const service = new DesktopSettingsService({
        configPath: path.join(tempRoot, "config.toml"),
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const project = fs.realpathSync(tempRoot);
      const env = { CLAUDE_CONFIG_DIR: path.join(tempRoot, "claude-fixture") };
      const resolveEnv = vi.spyOn(service, "resolveTerminalSpawnEnvAsync").mockResolvedValue(env);
      const inspect = vi.spyOn(claudeExecutable, "inspectClaudeInstallation")
        .mockResolvedValue({ authStatus, executable: "/fake/claude" });
      const listRecentDirectories = vi.fn(async () => ({
        complete: true,
        directories: [{ cwd: project, updatedAt: 50 }],
      }));
      const close = vi.fn();
      const open = vi.spyOn(claudeSessionReader, "openClaudeSessionReader").mockReturnValue({
        listRecentDirectories, close,
        getSessionInfo: vi.fn(), getSessionMessages: vi.fn(), getSubagentMessages: vi.fn(),
      });

      initializeAppState("bootstrap");
      try {
        registerSettingsIpcHandlers(service);
        const sender = Object.assign(new EventEmitter(), { id: 1 });
        const result = await handlers.get(SETTINGS_DISCOVER_RECENT_PROJECTS_CHANNEL)!({ sender }, { includeCodex: false });
        const available = authStatus === "signed-in";
        expect(getDesktopBackendRegistryMock).not.toHaveBeenCalled();
        expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ env: expect.objectContaining(env) }));
        if (available) {
          expect(open).toHaveBeenCalledWith(expect.objectContaining(env), expect.anything());
          expect(listRecentDirectories).toHaveBeenCalledOnce();
          expect(close).toHaveBeenCalledOnce();
        } else {
          expect(open).not.toHaveBeenCalled();
        }
        expect(result).toEqual({
          sources: [
            expect.objectContaining({ agent: "codex", status: "skipped" }),
            { agent: "claude", label: "Claude Code", status: available ? "complete" : "skipped" },
          ],
          observations: available ? [{ path: project.replaceAll("\\", "/"), agent: "claude", lastActiveAt: 50 }] : [],
        });
      } finally {
        open.mockRestore();
        inspect.mockRestore();
        resolveEnv.mockRestore();
        disposeSettingsIpcHandlers();
        disposeAppState();
      }
    },
  );

  it("excludes a previously installed Claude ACP adapter from the settings catalog", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-settings-ipc-"));
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const { initializeAppState, disposeAppState, getAppStateDb } = await import("../state/app-state");
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    initializeAppState("bootstrap");
    try {
      const store = new AcpAgentStore(getAppStateDb());
      store.upsertInstalledAgent({
        backendId: "acp:claude-acp", registryId: "claude-acp", name: "Claude Agent",
        distributionKind: "npx", distributionSource: "@agentclientprotocol/claude-agent-acp",
        installStatus: "installed", authStatus: "authenticated", verificationStatus: "not-applicable",
        allowlistRuleId: "legacy-claude-acp",
        installedAt: 1, updatedAt: 1,
      });
      registerSettingsIpcHandlers(service);
      const response = await handlers.get(ACP_AGENTS_LIST_CHANNEL)!({}, { refresh: false }) as {
        entries: AcpAgentSettingsEntry[];
      };
      expect(response.entries.map((entry) => entry.registryId).sort()).toEqual(["antigravity", "gemini", "grok", "kimi", "opencode", "qwen"]);
      expect(response.entries.find((entry) => entry.registryId === "antigravity")?.unavailableReason)
        .toMatch(/enable Antigravity CLI.*Check again in Setup/);
      expect(localAcpDiscoveryMock.discoverLocalAcpAgentRecords).not.toHaveBeenCalled();
      // Hiding a retired provider must not delete the user's persisted state.
      expect(store.getInstalledAgent("acp:claude-acp")).toBeDefined();
    } finally {
      disposeAppState();
    }
  });

  it("never serves a vendor Grok update status for a PwrAgent build", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState("bootstrap");
    try {
      // A vendor update status left in the durable record from a session where
      // ~/.grok/bin/grok was the runtime, now that a PwrAgent build is active.
      new AcpAgentStore(getAppStateDb()).upsertInstalledAgent({
        backendId: "acp:grok",
        registryId: "grok",
        name: "Grok",
        version: "1.0.4-pwragent.2",
        distributionKind: "local",
        distributionSource: "grok agent stdio",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-grok-cli",
        installedAt: 1234,
        updatedAt: 1234,
        activeCommand: "/pwragent/agents/grok/versions/latest/grok",
        launchDescriptor: {
          backendId: "acp:grok",
          registryId: "grok",
          distributionKind: "local",
          command: "/pwragent/agents/grok/versions/latest/grok",
          args: ["agent", "stdio"],
          env: { GROK_INSTALLER: "pwragent", NO_COLOR: "1" },
        },
        update: {
          status: "available",
          checkedAt: 1000,
          currentVersion: "1.0.3",
          latestVersion: "1.0.5",
        },
        updateCommand: "/Users/me/.grok/bin/grok",
      });
      registerSettingsIpcHandlers(service);

      // `refresh: false` serves the durable record without a discovery pass —
      // the read path the update notice uses, and where the stale vendor
      // status used to reach the renderer.
      const response = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: false },
      )) as
        | {
            entries?: Array<{
              registryId: string;
              pwrAgentManagedRuntime?: boolean;
              update?: unknown;
            }>;
          }
        | undefined;
      const grok = response?.entries?.find(
        (entry) => entry.registryId === "grok",
      );
      expect(grok).toMatchObject({ pwrAgentManagedRuntime: true });
      expect(grok?.update).toBeUndefined();
    } finally {
      disposeAppState();
    }
  });

  it("marks a managed Grok runtime as PwrAgent-managed even without GROK_INSTALLER stamped", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const managedCommand = path.join(
      tempRoot,
      "agents",
      "grok",
      "versions",
      "1.0.92-0123456789abcdef",
      "grok",
    );

    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState("bootstrap");
    try {
      new AcpAgentStore(getAppStateDb()).upsertInstalledAgent({
        backendId: "acp:grok",
        registryId: "grok",
        name: "Grok",
        version: "1.0.92",
        distributionKind: "local",
        distributionSource: "grok agent stdio",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-grok-cli",
        installedAt: 1234,
        updatedAt: 1234,
        activeCommand: managedCommand,
        instances: [
          { command: managedCommand, version: "1.0.92", source: "fallback" },
          { command: "/Users/me/.grok/bin/grok", version: "1.0.90", source: "path" },
        ],
        launchDescriptor: {
          backendId: "acp:grok",
          registryId: "grok",
          distributionKind: "local",
          command: managedCommand,
          args: ["agent", "stdio"],
          env: { NO_COLOR: "1" },
        },
      });
      registerSettingsIpcHandlers(service);

      const response = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: false },
      )) as { entries?: AcpAgentSettingsEntry[] } | undefined;
      const grok = response?.entries?.find(
        (entry) => entry.registryId === "grok",
      );

      expect(grok).toMatchObject({ pwrAgentManagedRuntime: true });
      expect(grok?.update).toBeUndefined();
    } finally {
      disposeAppState();
    }
  });

  it("persists legacy Kimi diagnostics without probing or retaining models", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const legacyPath = "/Users/me/.local/bin/kimi";
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      {
        backendId: "acp:kimi",
        registryId: "kimi",
        name: "Kimi Code CLI",
        version: "1.46.0",
        distributionKind: "local",
        distributionSource: `${legacyPath} (legacy kimi-cli ignored)`,
        installStatus: "unavailable",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-kimi-cli",
        installedAt: 1234,
        updatedAt: 1234,
        lastError: "Legacy Python kimi-cli was found and ignored.",
        instances: [],
        incompatibleInstances: [
          { command: legacyPath, version: "1.46.0", source: "path" },
        ],
      },
    ]);
    const { initializeAppState, disposeAppState } = await import(
      "../state/app-state"
    );
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState("bootstrap");
    try {
      registerSettingsIpcHandlers(service);
      const refreshed = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action" },
      )) as { entries?: Array<Record<string, unknown>> } | undefined;
      expect(refreshed?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            backendId: "acp:kimi",
            installed: false,
            installStatus: "unavailable",
            runtime: undefined,
            incompatibleInstances: [
              expect.objectContaining({ command: legacyPath }),
            ],
          }),
        ]),
      );
      expect(
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities,
      ).not.toHaveBeenCalled();
    } finally {
      disposeAppState();
    }
  });

  it("passes configured ACP CLI overrides to explicit local discovery refreshes", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    vi.stubEnv("PWRAGENT_ACP_AGENTS_GROK_CLI_PATH", "/opt/pwragent/bin/grok");
    vi.stubEnv("PWRAGENT_ACP_AGENTS_QWEN_CLI_PATH", "/opt/pwragent/bin/qwen");
    const { initializeAppState, disposeAppState } = await import(
      "../state/app-state"
    );
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: { PATH: "/electron/bin:/usr/bin" },
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
      resolveCodexShellEnv: () => ({
        PATH: "/opt/homebrew/bin:/usr/bin",
      }),
    });

    initializeAppState();
    try {
      registerSettingsIpcHandlers(service);
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.({}, { refresh: true, discoveryIntent: "settings-user-action" });

      expect(
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledRegistryIds: ["gemini", "grok", "kimi", "opencode", "qwen", "antigravity"],
          useManagedGrok: true,
          preferences: {
            grok: { overridePath: "/opt/pwragent/bin/grok" },
            qwen: { overridePath: "/opt/pwragent/bin/qwen" },
          },
          env: expect.objectContaining({
            PATH: bundledGitEnvironment({ PATH: "/opt/homebrew/bin:/usr/bin" }).PATH,
          }),
        }),
      );
    } finally {
      disposeAppState();
    }
    // Dynamic `import()` of the main app-state graph + IPC discovery round-trip
    // runs right at the 5s default under CI load; give it headroom so the slow
    // setup doesn't flake the suite.
  }, 20_000);

  it("skips local discovery and runtime probes for disabled ACP agents", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const profileConfigPath = path.join(
      tempRoot,
      "profiles",
      "default",
      "config.toml",
    );
    fs.mkdirSync(path.dirname(profileConfigPath), { recursive: true });
    fs.writeFileSync(
      profileConfigPath,
      [
        "[acp_agents.gemini]",
        "enabled = false",
        "",
        "[acp_agents.kimi]",
        "cli_path = \"/opt/pwragent/bin/kimi\"",
        "",
      ].join("\n"),
    );
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockImplementation(
      async () => [],
    );
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: profileConfigPath,
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState();
    try {
      new AcpAgentStore(getAppStateDb()).upsertInstalledAgent({
        backendId: "acp:gemini",
        registryId: "gemini",
        name: "Gemini CLI",
        version: "0.42.0",
        distributionKind: "local",
        distributionSource: "gemini --acp --skip-trust",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1234,
        updatedAt: 1234,
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--acp", "--skip-trust"],
          env: {},
        },
      });
      registerSettingsIpcHandlers(service);

      const refreshed = (await handlers
        .get(ACP_AGENTS_LIST_CHANNEL)
        ?.({}, { refresh: true, discoveryIntent: "settings-user-action", force: true })) as
        | { entries?: Array<{ registryId: string; installed: boolean }> }
        | undefined;

      expect(
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          enabledRegistryIds: ["grok", "kimi", "opencode", "qwen", "antigravity"],
          preferences: {
            kimi: { overridePath: "/opt/pwragent/bin/kimi" },
          },
        }),
      );
      expect(
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords,
      ).toHaveBeenCalledWith(
        expect.not.objectContaining({
          preferences: expect.objectContaining({
            gemini: expect.anything(),
          }),
        }),
      );
      expect(
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities,
      ).not.toHaveBeenCalled();
      expect(refreshed?.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            registryId: "gemini",
            installed: true,
          }),
        ]),
      );
    } finally {
      disposeAppState();
    }
  }, 20_000);

  it("reuses cached ACP capabilities across refreshes and re-probes only when forced", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      {
        backendId: "acp:gemini",
        registryId: "gemini",
        name: "Gemini CLI",
        version: "0.42.0",
        distributionKind: "local",
        distributionSource: "gemini --acp --skip-trust",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1234,
        updatedAt: 1234,
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--acp", "--skip-trust"],
          env: {},
        },
      },
    ]);
    // A recent probe timestamp so the persisted capabilities stay "fresh"
    // across the subsequent refreshes within this test.
    const probedAt = Date.now();
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValue({
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: probedAt,
        checkedAt: probedAt,
        source: "session-new",
        configOptions: [],
      },
    });
    const { initializeAppState, disposeAppState } = await import(
      "../state/app-state"
    );
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState();
    try {
      registerSettingsIpcHandlers(service);
      const probe =
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities;

      // First refresh: the agent is undiscovered → it must be probed once.
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.({}, { refresh: true, discoveryIntent: "settings-user-action" });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.not.objectContaining({ requestTimeoutMs: expect.anything() }),
      );

      // Second refresh: cached capabilities are fresh + version-matched → the
      // expensive probe must be skipped (no new launch).
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.({}, { refresh: true, discoveryIntent: "settings-user-action" });
      expect(probe).toHaveBeenCalledTimes(1);

      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
        {
          backendId: "acp:gemini",
          registryId: "gemini",
          name: "Gemini CLI",
          version: "0.43.0",
          distributionKind: "local",
          distributionSource: "gemini --acp --skip-trust",
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
          allowlistRuleId: "local-gemini-cli",
          installedAt: 1234,
          updatedAt: 1234,
          launchDescriptor: {
            backendId: "acp:gemini",
            registryId: "gemini",
            distributionKind: "local",
            command: "gemini",
            args: ["--acp", "--skip-trust"],
            env: {},
          },
        },
      ]);
      const discoveredOnly = (await handlers
        .get(ACP_AGENTS_LIST_CHANNEL)
        ?.({}, { refresh: true, discoveryIntent: "settings-user-action", probeCapabilities: false })) as
        | {
            entries?: Array<{
              registryId: string;
              runtime?: unknown;
              lastDiscoveredAt?: number;
              version?: string;
            }>;
          }
        | undefined;
      expect(probe).toHaveBeenCalledTimes(1);
      expect(
        discoveredOnly?.entries?.find((entry) => entry.registryId === "gemini"),
      ).toMatchObject({
        version: "0.43.0",
        runtime: undefined,
        lastDiscoveredAt: undefined,
      });

      // A discovery-only version change invalidates the old runtime cache, so
      // the next ordinary refresh must probe the upgraded CLI.
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.({}, { refresh: true, discoveryIntent: "settings-user-action" });
      expect(probe).toHaveBeenCalledTimes(2);

      // A forced refresh arriving immediately after that probe reuses its
      // result. "Discover new" may bypass older capability freshness, but it
      // must not create a rapid-fire sequential launch.
      await handlers
        .get(ACP_AGENTS_LIST_CHANNEL)
        ?.({}, { refresh: true, discoveryIntent: "settings-user-action", force: true });
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      disposeAppState();
    }
    // See the override-discovery test above: the app-state import + repeated
    // discovery round-trips need headroom over the 5s default under CI load.
  }, 20_000);

  it("keeps the model choices available when a managed Antigravity upgrade completes", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-antigravity-upgrade-"));
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { initializeAppState, disposeAppState } = await import("../state/app-state");
    const { AcpAgentService } = await import("../acp/acp-agent-service");
    const { refreshAcpRuntimeCapabilities } = await import("../acp/acp-capability-probe");
    const { AcpBackendAdapter, describeInstalledAcpBackend } = await import("../app-server/acp-backend-adapter");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ANTIGRAVITY_SETUP_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });
    const agent = (version: string) => ({
      backendId: "acp:antigravity" as const,
      registryId: "antigravity",
      name: "Antigravity",
      version,
      distributionKind: "local" as const,
      distributionSource: "agy acp",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-antigravity-cli",
      installedAt: 1,
      updatedAt: Date.now(),
      launchDescriptor: {
        backendId: "acp:antigravity" as const,
        registryId: "antigravity",
        distributionKind: "local" as const,
        command: path.join(tempRoot, "versions", version, "agy"),
        args: ["acp", "--process-per-session"],
        env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
        managedAntigravityFallback: true,
      },
    });
    initializeAppState("bootstrap");
    const store = new AcpAgentService();
    const discovered = Promise.withResolvers<{ runtimeCapabilities?: BackendAcpRuntimeCapabilities }>();
    const published = Promise.withResolvers<void>();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpSessionStore: null,
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      probeAcpRuntimeCapabilities: (record) => refreshAcpRuntimeCapabilities(record, tempRoot),
      emit: async (event) => {
        if (event.notification.method === "backend/acpRuntimeCapabilities/updated") published.resolve();
      },
      handleServerRequest: async () => ({}),
    });
    try {
      registerSettingsIpcHandlers(service);
      refreshManagedAntigravityCatalogMock.mockImplementation((command: string) => adapter.refreshManagedAntigravityCatalog(command));
      const previous = agent("1.5.15");
      store.upsertInstalledAgent({
        ...previous,
        lastDiscoveredAt: previous.updatedAt,
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          models: { currentModelId: "model-a", availableModels: [{ id: "model-a", label: "Model A" }] },
        },
      });
      const previousModels = describeInstalledAcpBackend(store.getInstalledAgent("acp:antigravity")!)
        .launchpadOptions?.models;
      const updated = agent("1.5.16");
      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([updated]);
      managedAntigravityInstallMock.mockResolvedValueOnce({ version: updated.version, command: updated.launchDescriptor.command });
      acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockReturnValueOnce(discovered.promise);

      const handleSetup = handlers.get(ANTIGRAVITY_SETUP_CHANNEL)!;
      const { writes } = await measureSqliteWrites(async () => {
        await expect(handleSetup({ senderFrame: { parent: null } }, { action: "install" }))
          .resolves.toMatchObject({ ok: true, runtime: { status: "installed", runtime: { version: updated.version } } });

        // The shared picker catalog remains usable while the new CLI is being probed.
        const installed = store.getInstalledAgent("acp:antigravity")!;
        expect(installed.version).toBe(updated.version);
        expect(installed.lastDiscoveredAt).toBeUndefined();
        expect(describeInstalledAcpBackend(installed).launchpadOptions?.models).toEqual(previousModels);
        expect(refreshManagedAntigravityCatalogMock).toHaveBeenCalledExactlyOnceWith(updated.launchDescriptor.command);
        expect(acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities)
          .toHaveBeenCalledWith(expect.objectContaining({ version: updated.version }), expect.anything());

        discovered.resolve({
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            models: { currentModelId: "model-b", availableModels: [{ id: "model-b", label: "Model B" }] },
          },
        });
        await published.promise;
        expect(adapter.getLaunchpadOptions("acp:antigravity")?.models)
          .toMatchObject([{ id: "model-b", current: true }]);
      });
      expectSqliteWriteBudget({
        scenario: "managed-antigravity-catalog-update",
        note: "Managed Antigravity update after initial setup, including local discovery and two provider record writes.",
        writes,
      });
    } finally {
      discovered.resolve({});
      await adapter.close();
      disposeSettingsIpcHandlers();
      disposeAppState();
    }
  });

  it("coalesces forced ACP refreshes across overlapping provider scopes", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      {
        backendId: "acp:gemini",
        registryId: "gemini",
        name: "Gemini CLI",
        version: "0.42.0",
        distributionKind: "local",
        distributionSource: "gemini --acp --skip-trust",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-gemini-cli",
        installedAt: 1234,
        updatedAt: 1234,
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: "gemini",
          args: ["--acp", "--skip-trust"],
          env: {},
        },
      },
    ]);
    const probedAt = Date.now();
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValue({
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: probedAt,
        checkedAt: probedAt,
        source: "session-new",
        configOptions: [],
      },
    });
    const { initializeAppState, disposeAppState } = await import(
      "../state/app-state"
    );
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });

    initializeAppState();
    try {
      registerSettingsIpcHandlers(service);
      const probe = acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities;
      const handler = handlers.get(ACP_AGENTS_LIST_CHANNEL);

      let releaseProbe: (() => void) | undefined;
      probe.mockImplementationOnce(
        async () => await new Promise((resolve) => {
          releaseProbe = () => resolve({});
        }),
      );

      // Force bypasses an old cache, but a forced caller that arrives while
      // the same ordinary probe is active must ride that pass instead of
      // launching the same runtime in parallel.
      const regular = handler?.({}, { refresh: true, discoveryIntent: "settings-user-action" });
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      const forcedFollower = handler?.({}, { refresh: true, discoveryIntent: "settings-user-action", force: true });
      const regularFollower = handler?.({}, { refresh: true, discoveryIntent: "settings-user-action" });
      const targetedForced = handler?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", force: true, registryIds: ["gemini"] },
      );
      releaseProbe?.();
      await Promise.all([
        regular,
        forcedFollower,
        regularFollower,
        targetedForced,
      ]);
      expect(probe).toHaveBeenCalledTimes(1);

      // A late duplicate that arrives just after the shared pass completed
      // reuses that same result instead of starting a sequential second probe.
      await handler?.({}, { refresh: true, discoveryIntent: "settings-user-action", force: true });
      expect(probe).toHaveBeenCalledTimes(1);

      // The reverse ordering also coordinates the actual per-provider probe:
      // an all-provider pass may still discover the remaining providers, but
      // it must not launch Gemini again while targeted login is in flight.
      probe.mockImplementationOnce(
        async () => await new Promise((resolve) => {
          releaseProbe = () => resolve({});
        }),
      );
      const targetedFirst = handler?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", force: true, registryIds: ["gemini"] },
      );
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([]);
      const allProvidersSecond = handler?.({}, { refresh: true, discoveryIntent: "settings-user-action", force: true });
      releaseProbe?.();
      await Promise.all([targetedFirst, allProvidersSecond]);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({
          enabledRegistryIds: ["grok", "kimi", "opencode", "qwen", "antigravity"],
        }),
      );
    } finally {
      disposeAppState();
    }
  });

  it("probes providers together and cancels the one that hangs", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const localRecord = (registryId: "grok" | "kimi", name: string) => ({
      backendId: `acp:${registryId}` as const,
      registryId,
      name,
      version: registryId === "grok" ? "1.0.92" : "0.30.0",
      distributionKind: "local" as const,
      distributionSource: `${registryId} acp`,
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: `local-${registryId}-cli`,
      installedAt: 1234,
      updatedAt: 1234,
      launchDescriptor: {
        backendId: `acp:${registryId}` as const,
        registryId,
        distributionKind: "local" as const,
        command: registryId,
        args: ["acp"],
        env: {},
      },
    });
    const grok = localRecord("grok", "Grok");
    const kimi = localRecord("kimi", "Kimi Code CLI");
    // Grok first: a sequential pass would never reach Kimi.
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([
      grok,
      kimi,
    ]);
    // Codex connects, then stalls on its model and account reads.
    listBackendsMock.mockImplementationOnce(async (...args: unknown[]) => {
      (args[2] as { onCodexConnected?: () => void } | undefined)
        ?.onCodexConnected?.();
      return await new Promise<never>(() => undefined);
    });
    const previousGrokCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 500,
      models: { availableModels: [{ id: "grok-4" }] },
      configOptions: [
        {
          id: "permission_mode",
          label: "Permissions",
          category: "mode",
          type: "select" as const,
          currentValue: "default",
          values: [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
          ],
        },
      ],
    };
    let grokSignal: AbortSignal | undefined;
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockImplementation(
      (async (
        agent: { registryId: string },
        options: { signal?: AbortSignal; onStage?: (stage: string) => void },
      ) => {
        if (agent.registryId === "kimi") {
          return {
            runtimeCapabilities: {
              schemaVersion: 1,
              status: "discovered",
              discoveredAt: Date.now(),
              models: { availableModels: [{ id: "k3" }, { id: "k2.7" }] },
            },
          };
        }
        grokSignal = options.signal;
        options.onStage?.("Opening a session");
        return await new Promise((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => {
            reject(options.signal?.reason);
          });
        });
      }) as never,
    );
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const {
      PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
      PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
      PROVIDER_CATALOG_REFRESH_START_CHANNEL,
    } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    const providerState = (
      state: ProviderCatalogRefreshState | undefined,
      id: string,
    ) => state?.providers.find((provider) => provider.id === id);

    initializeAppState();
    const upsert = vi.spyOn(AcpAgentStore.prototype, "upsertInstalledAgent");
    try {
      new AcpAgentStore(getAppStateDb()).upsertInstalledAgent({
        ...grok,
        runtimeCapabilities: previousGrokCapabilities,
        lastDiscoveredAt: 500,
      });
      registerSettingsIpcHandlers(service);
      const readState = async () =>
        ((await handlers.get(PROVIDER_CATALOG_REFRESH_READ_CHANNEL)!({})) as
          ReadProviderCatalogRefreshResponse).state;

      const started = (await handlers
        .get(PROVIDER_CATALOG_REFRESH_START_CHANNEL)
        ?.({})) as ProviderCatalogRefreshState;
      expect(started.providers.map((provider) => provider.id)).toEqual([
        "codex",
        "claude",
        "gemini",
        "grok",
        "kimi",
        "opencode",
        "qwen",
        "antigravity",
      ]);

      await vi.waitFor(async () => {
        const state = await readState();
        expect(providerState(state, "kimi")).toMatchObject({
          status: "succeeded",
          modelCount: 2,
        });
        expect(providerState(state, "grok")).toMatchObject({
          status: "running",
          detail: "Opening a session",
        });
        expect(providerState(state, "codex")).toMatchObject({
          status: "running",
          detail: "Reading models and account",
        });
        expect(state?.status).toBe("running");
      });

      const cancelled = (await handlers
        .get(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL)
        ?.({}, { runId: started.runId })) as ReadProviderCatalogRefreshResponse;
      expect(cancelled.state?.status).toBe("cancelled");
      expect(providerState(cancelled.state, "grok")?.status).toBe("cancelled");
      expect(providerState(cancelled.state, "codex")?.status).toBe("cancelled");
      expect(grokSignal?.aborted).toBe(true);

      // The cancelled probe writes Grok back as it was: no discovery error,
      // and the capabilities the last completed probe found.
      const grokWrites = () =>
        upsert.mock.calls
          .map(([record]) => record)
          .filter((record) => record.registryId === "grok");
      await vi.waitFor(() => expect(grokWrites()).toHaveLength(2));
      expect(grokWrites()[1]).toMatchObject({
        runtimeCapabilities: previousGrokCapabilities,
        lastDiscoveredAt: 500,
      });
      expect(grokWrites()[1]?.lastDiscoveryError).toBeUndefined();
    } finally {
      upsert.mockRestore();
      disposeAppState();
    }
  }, 20_000);

  it("evicts stale Grok catalogs on Settings refresh without probing so startup recovers once after timeouts while preserving actionable errors", async () => {
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { AcpBackendAdapter } = await import("../app-server/acp-backend-adapter");
    const { formatGrokMissingPermissionModeError } = await import("../acp/acp-discovery-error");
    const { issueProviderDiscoveryPermit } = await import("../settings/provider-discovery-permit");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const baseGrok = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      distributionKind: "local" as const,
      distributionSource: "grok agent stdio",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-grok-cli",
      installedAt: 100,
      updatedAt: 100,
      launchDescriptor: {
        backendId: "acp:grok" as const,
        registryId: "grok",
        distributionKind: "local" as const,
        command: "/usr/local/bin/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const planningOnlyCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 500,
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      },
    };
    const validCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 2_000,
      configOptions: [
        {
          id: "permission_mode",
          label: "Permissions",
          category: "mode",
          type: "select" as const,
          currentValue: "default",
          values: [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
          ],
        },
      ],
    };
    const actionableError = formatGrokMissingPermissionModeError("1.0.70");

    for (const scenario of [
      { kind: "timeout" as const, priorError: "ACP request timed out" },
      { kind: "actionable" as const, priorError: actionableError },
    ]) {
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `pwragent-settings-grok-evict-${scenario.kind}-`),
      );
      tempRoots.push(tempRoot);
      vi.stubEnv("PWRAGENT_HOME", tempRoot);
      const service = new DesktopSettingsService({
        configPath: path.join(tempRoot, "config.toml"),
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
        now: () => 20,
      });
      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([baseGrok]);
      initializeAppState();
      try {
        registerSettingsIpcHandlers(service);
        const store = new AcpAgentStore(getAppStateDb());
        store.upsertInstalledAgent({
          ...baseGrok,
          lastDiscoveredAt: 500,
          lastDiscoveryError: scenario.priorError,
          runtimeCapabilities: planningOnlyCapabilities,
        });

        await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          { refresh: true, discoveryIntent: "settings-user-action", probeCapabilities: false },
        );
        const afterEviction = store.getInstalledAgent("acp:grok");
        expect(afterEviction?.runtimeCapabilities).toBeUndefined();
        expect(afterEviction?.lastDiscoveredAt).toBeUndefined();
        expect(afterEviction?.lastDiscoveryError).toBe(
          scenario.kind === "timeout" ? undefined : actionableError,
        );

        const probed: unknown[] = [];
        const probeDone = Promise.withResolvers<void>();
        const adapter = new AcpBackendAdapter({
          acpAgentStore: store,
          acpRolloutStore: null,
          acpSessionStore: null,
          captureStores: [],
          checkGrokCliUpdate: null,
          discoverLocalAcpAgents: async () => [baseGrok],
          probeAcpRuntimeCapabilities: async (agent) => {
            probed.push(agent);
            probeDone.resolve();
            return {
              ...agent,
              runtimeCapabilities: validCapabilities,
              lastDiscoveredAt: 2_000,
              lastDiscoveryError: undefined,
            };
          },
          emit: async () => undefined,
          handleServerRequest: async () => ({ decision: "accept" }),
        });
        try {
          await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
          if (scenario.kind === "timeout") {
            await probeDone.promise;
            expect(probed).toHaveLength(1);
          } else {
            expect(probed).toHaveLength(0);
            expect(store.getInstalledAgent("acp:grok")?.lastDiscoveryError).toBe(
              actionableError,
            );
          }
        } finally {
          await adapter.close();
        }
      } finally {
        disposeSettingsIpcHandlers();
        disposeAppState();
      }
    }
  }, 20_000);

  it("preserves a concurrent Grok incompatibility restriction when a late Settings probe times out", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-grok-race-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { AcpBackendAdapter, describeInstalledAcpBackend } = await import(
      "../app-server/acp-backend-adapter"
    );
    const { formatGrokMissingPermissionModeError } = await import("../acp/acp-discovery-error");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    const baseGrok = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      distributionKind: "local" as const,
      distributionSource: "grok agent stdio",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-grok-cli",
      installedAt: 100,
      updatedAt: 100,
      launchDescriptor: {
        backendId: "acp:grok" as const,
        registryId: "grok",
        distributionKind: "local" as const,
        command: "/usr/local/bin/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const actionableError = formatGrokMissingPermissionModeError("1.0.70");
    const probeStarted = Promise.withResolvers<void>();
    const finishSettingsProbeWithTimeout = Promise.withResolvers<void>();

    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([baseGrok]);
    acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockImplementationOnce(async () => {
      probeStarted.resolve();
      await finishSettingsProbeWithTimeout.promise;
      throw new Error("ACP request timed out");
    });

    initializeAppState();
    try {
      registerSettingsIpcHandlers(service);
      const store = new AcpAgentStore(getAppStateDb());
      store.upsertInstalledAgent(baseGrok);

      const settingsRefresh = handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action" },
      );
      await probeStarted.promise;

      // Simulate startup discovery finishing first with an actionable Grok
      // incompatibility restriction while Settings's probe is still in-flight.
      store.upsertInstalledAgent({
        ...baseGrok,
        runtimeCapabilities: undefined,
        lastDiscoveryError: actionableError,
        updatedAt: 200,
      });

      finishSettingsProbeWithTimeout.resolve();
      await settingsRefresh;

      const persisted = store.getInstalledAgent("acp:grok");
      expect(persisted?.runtimeCapabilities).toBeUndefined();
      expect(persisted?.lastDiscoveryError).toBe(actionableError);
      expect(describeInstalledAcpBackend(persisted!)).toMatchObject({
        available: false,
        unavailableReason: actionableError,
      });

      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [],
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
          actionableError,
        );
      } finally {
        await adapter.close();
      }
    } finally {
      disposeSettingsIpcHandlers();
      disposeAppState();
    }
  }, 20_000);

  it("retains explicit below-floor runtime version evidence through same-runtime Settings eviction and timeouts until compatible recovery", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-grok-runtime-floor-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { AcpBackendAdapter, describeInstalledAcpBackend } = await import(
      "../app-server/acp-backend-adapter"
    );
    const { formatGrokUnsupportedVersionError } = await import("../acp/acp-discovery-error");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
      now: () => 20,
    });
    const baseGrok = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      distributionKind: "local" as const,
      distributionSource: "grok agent stdio",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-grok-cli",
      installedAt: 100,
      updatedAt: 100,
      launchDescriptor: {
        backendId: "acp:grok" as const,
        registryId: "grok",
        distributionKind: "local" as const,
        command: "/usr/local/bin/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const validPermissionOptions = [
      {
        id: "permission_mode",
        label: "Permissions",
        category: "mode",
        type: "select" as const,
        currentValue: "default",
        values: [
          { value: "default", label: "Default" },
          { value: "auto", label: "Auto" },
        ],
      },
    ];
    const expectedRestriction = formatGrokUnsupportedVersionError("1.0.69");
    localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([baseGrok]);

    initializeAppState();
    try {
      registerSettingsIpcHandlers(service);
      const store = new AcpAgentStore(getAppStateDb());
      store.upsertInstalledAgent({
        ...baseGrok,
        lastDiscoveredAt: 500,
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          discoveredAt: 500,
          agentInfo: { name: "grok", version: "1.0.69" },
          configOptions: validPermissionOptions,
        },
      });

      // 1. Settings refresh with probeCapabilities: false evicts the stale
      // catalog while preserving the derived below-floor restriction.
      await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
        {},
        { refresh: true, discoveryIntent: "settings-user-action", probeCapabilities: false },
      );
      const afterDisabledProbe = store.getInstalledAgent("acp:grok")!;
      expect(afterDisabledProbe.runtimeCapabilities).toBeUndefined();
      expect(afterDisabledProbe.lastDiscoveryError).toBe(expectedRestriction);
      expect(describeInstalledAcpBackend(afterDisabledProbe).available).toBe(false);

      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [],
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
          expectedRestriction,
        );

        // 2. A subsequent transient probe timeout keeps the restriction active.
        disposeSettingsIpcHandlers();
        registerSettingsIpcHandlers(service);
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockRejectedValueOnce(
          new Error("ACP request timed out"),
        );
        await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          { refresh: true, force: true, discoveryIntent: "settings-user-action" },
        );
        const afterTimeout = store.getInstalledAgent("acp:grok")!;
        expect(afterTimeout.runtimeCapabilities).toBeUndefined();
        expect(afterTimeout.lastDiscoveryError).toBe(expectedRestriction);
        await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
          expectedRestriction,
        );

        // 3. A successful compatible probe clears the restriction and restores launchability.
        disposeSettingsIpcHandlers();
        registerSettingsIpcHandlers(service);
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockResolvedValueOnce({
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            discoveredAt: 3_000,
            agentInfo: { name: "grok", version: "1.0.70" },
            configOptions: validPermissionOptions,
          },
        });
        await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          { refresh: true, force: true, discoveryIntent: "settings-user-action" },
        );
        const afterRecovery = store.getInstalledAgent("acp:grok")!;
        expect(afterRecovery.lastDiscoveryError).toBeUndefined();
        expect(afterRecovery.runtimeCapabilities?.agentInfo?.version).toBe("1.0.70");
        expect(describeInstalledAcpBackend(afterRecovery).available).toBe(true);
        await expect(adapter.resolveInstalledAgent("acp:grok")).resolves.toMatchObject({
          backendId: "acp:grok",
          version: "1.0.70",
        });
      } finally {
        await adapter.close();
      }
    } finally {
      disposeSettingsIpcHandlers();
      disposeAppState();
    }
  }, 20_000);

  it("preserves a concurrent successful Grok discovery when a late Settings probe times out or is cancelled", async () => {
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const {
      ACP_AGENTS_LIST_CHANNEL,
      PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
      PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
      PROVIDER_CATALOG_REFRESH_START_CHANNEL,
    } = await import("../../shared/ipc");
    const { formatGrokMissingPermissionModeError } = await import(
      "../acp/acp-discovery-error"
    );
    const baseGrok = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      name: "Grok",
      version: "1.0.70",
      distributionKind: "local" as const,
      distributionSource: "grok agent stdio",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-grok-cli",
      installedAt: 100,
      updatedAt: 100,
      launchDescriptor: {
        backendId: "acp:grok" as const,
        registryId: "grok",
        distributionKind: "local" as const,
        command: "/usr/local/bin/grok",
        args: ["agent", "stdio"],
        env: {},
      },
    };
    const freshCatalog = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 2_500,
      agentInfo: { name: "grok", version: "1.0.70" },
      configOptions: [
        {
          id: "permission_mode",
          label: "Permissions",
          category: "mode",
          type: "select" as const,
          currentValue: "default",
          values: [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
          ],
        },
      ],
    };

    const priorRestriction = formatGrokMissingPermissionModeError("1.0.70");

    for (const seedKind of ["clean", "prior-restriction"] as const) {
      for (const outcomeKind of ["timeout", "cancel"] as const) {
        const tempRoot = fs.mkdtempSync(
          path.join(os.tmpdir(), `pwragent-settings-grok-fresh-${seedKind}-${outcomeKind}-`),
        );
        tempRoots.push(tempRoot);
        vi.stubEnv("PWRAGENT_HOME", tempRoot);
        const service = new DesktopSettingsService({
          configPath: path.join(tempRoot, "config.toml"),
          env: {},
          secretStore: new MemoryDesktopSecretStore(),
          now: () => 20,
        });
        const probeStarted = Promise.withResolvers<void>();
        const releaseTimeout = Promise.withResolvers<void>();
        localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([baseGrok]);
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockImplementationOnce(
          (async (_agent: unknown, options?: { signal?: AbortSignal }) => {
            probeStarted.resolve();
            if (outcomeKind === "timeout") {
              await releaseTimeout.promise;
              throw new Error("ACP request timed out");
            }
            await new Promise<void>((_, reject) => {
              options?.signal?.addEventListener(
                "abort",
                () => reject(options.signal?.reason ?? new Error("Aborted")),
                { once: true },
              );
            });
            return {};
          }) as never,
        );

        initializeAppState();
        const upsertSpy = vi.spyOn(AcpAgentStore.prototype, "upsertInstalledAgent");
        try {
          registerSettingsIpcHandlers(service);
          const store = new AcpAgentStore(getAppStateDb());
          store.upsertInstalledAgent({
            ...baseGrok,
            ...(seedKind === "prior-restriction"
              ? { lastDiscoveryError: priorRestriction }
              : {}),
          });

          let settingsDone: Promise<unknown>;
          let runId: number | undefined;
          if (outcomeKind === "timeout") {
            settingsDone = Promise.resolve(
              handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
                {},
                { refresh: true, discoveryIntent: "settings-user-action" },
              ),
            );
          } else {
            const started = (await handlers
              .get(PROVIDER_CATALOG_REFRESH_START_CHANNEL)
              ?.({})) as ProviderCatalogRefreshState;
            runId = started.runId;
            settingsDone = Promise.resolve();
          }
          await probeStarted.promise;

          // Concurrent startup discovery succeeds and persists a fresh catalog.
          store.upsertInstalledAgent({
            ...baseGrok,
            runtimeCapabilities: freshCatalog,
            lastDiscoveredAt: 2_500,
            providerEnvRevision: "rev-concurrent",
            lastDiscoveryError: undefined,
            updatedAt: 2_500,
          });
          const writesAfterConcurrentSuccess = upsertSpy.mock.calls.filter(
            ([record]) => record.registryId === "grok",
          ).length;

          if (outcomeKind === "timeout") {
            releaseTimeout.resolve();
            await settingsDone;
          } else {
            await handlers.get(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL)?.({}, { runId });
            await vi.waitFor(async () => {
              const read = (await handlers.get(PROVIDER_CATALOG_REFRESH_READ_CHANNEL)?.({})) as {
                state?: ProviderCatalogRefreshState;
              };
              expect(read.state?.status).toBe("cancelled");
              const grokWrites = upsertSpy.mock.calls.filter(
                ([record]) => record.registryId === "grok",
              ).length;
              expect(grokWrites).toBeGreaterThan(writesAfterConcurrentSuccess);
            });
          }

          const persisted = store.getInstalledAgent("acp:grok");
          expect(persisted, `${seedKind}/${outcomeKind}`).toMatchObject({
            runtimeCapabilities: freshCatalog,
            lastDiscoveredAt: 2_500,
            providerEnvRevision: "rev-concurrent",
          });
          expect(persisted?.lastDiscoveryError, `${seedKind}/${outcomeKind}`).toBeUndefined();
        } finally {
          upsertSpy.mockRestore();
          disposeSettingsIpcHandlers();
          disposeAppState();
        }
      }
    }
  }, 20_000);

  it("clears a stale below-floor restriction when Settings refresh upgrades an unversioned Grok record to 1.0.70+", async () => {
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
      "../shell/ipc/settings"
    );
    const { ACP_AGENTS_LIST_CHANNEL } = await import("../../shared/ipc");
    const { formatGrokUnsupportedVersionError } = await import(
      "../acp/acp-discovery-error"
    );

    const staleFloorError = formatGrokUnsupportedVersionError("1.0.69");
    const sharedLaunch = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      distributionKind: "local" as const,
      command: "/usr/local/bin/grok",
      args: ["agent", "stdio"],
      env: {},
    };
    const unversionedStaleGrok = {
      backendId: "acp:grok" as const,
      registryId: "grok",
      name: "Grok",
      version: undefined,
      distributionKind: "local" as const,
      distributionSource: "grok agent stdio",
      installStatus: "installed" as const,
      authStatus: "not-required" as const,
      verificationStatus: "not-applicable" as const,
      allowlistRuleId: "local-grok-cli",
      installedAt: 1_000,
      updatedAt: 1_000,
      lastDiscoveryError: staleFloorError,
      runtimeCapabilities: {
        schemaVersion: 1 as const,
        status: "discovered" as const,
        discoveredAt: 1_000,
        agentInfo: { name: "grok", version: "1.0.69" },
      },
      launchDescriptor: sharedLaunch,
    };
    const upgradedGrok = {
      ...unversionedStaleGrok,
      version: "1.0.70",
      lastDiscoveryError: undefined,
      runtimeCapabilities: undefined,
      updatedAt: 2_000,
    };

    for (const mode of ["no-probe", "probe-timeout"] as const) {
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), `pwragent-settings-grok-unversioned-${mode}-`),
      );
      tempRoots.push(tempRoot);
      vi.stubEnv("PWRAGENT_HOME", tempRoot);
      const service = new DesktopSettingsService({
        configPath: path.join(tempRoot, "config.toml"),
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
        now: () => 20,
      });
      localAcpDiscoveryMock.discoverLocalAcpAgentRecords.mockResolvedValue([upgradedGrok]);
      if (mode === "probe-timeout") {
        acpRuntimeDiscoveryMock.discoverAcpRuntimeCapabilities.mockRejectedValueOnce(
          new Error("ACP request timed out"),
        );
      }

      initializeAppState();
      try {
        registerSettingsIpcHandlers(service);
        const store = new AcpAgentStore(getAppStateDb());
        store.upsertInstalledAgent(unversionedStaleGrok);

        await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(
          {},
          {
            refresh: true,
            probeCapabilities: mode === "probe-timeout",
            discoveryIntent: "settings-user-action",
          },
        );

        const persisted = store.getInstalledAgent("acp:grok");
        expect(persisted?.version, mode).toBe("1.0.70");
        expect(persisted?.lastDiscoveryError, mode).not.toBe(staleFloorError);
        if (mode === "no-probe") {
          expect(persisted?.lastDiscoveryError).toBeUndefined();
        } else {
          expect(persisted?.lastDiscoveryError).toBe("ACP request timed out");
        }
      } finally {
        disposeSettingsIpcHandlers();
        disposeAppState();
      }
    }
  }, 20_000);

  it("persists a version-keyed Grok update acknowledgement", async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "pwragent-settings-ipc-"),
    );
    tempRoots.push(tempRoot);
    vi.stubEnv("PWRAGENT_HOME", tempRoot);
    const { initializeAppState, disposeAppState, getAppStateDb } = await import(
      "../state/app-state"
    );
    const { AcpAgentStore } = await import("../storage/acp-agent-store");
    const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
    const { ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL } = await import(
      "../../shared/ipc"
    );
    const service = new DesktopSettingsService({
      configPath: path.join(tempRoot, "config.toml"),
      env: {},
      secretStore: new MemoryDesktopSecretStore(),
    });

    initializeAppState();
    try {
      const store = new AcpAgentStore(getAppStateDb());
      store.upsertInstalledAgent({
        backendId: "acp:grok",
        registryId: "grok",
        name: "Grok",
        version: "0.2.118",
        distributionKind: "local",
        distributionSource: "grok agent stdio",
        installStatus: "installed",
        authStatus: "not-required",
        verificationStatus: "not-applicable",
        allowlistRuleId: "local-grok-cli",
        installedAt: 100,
        updatedAt: 100,
        update: {
          status: "available",
          checkedAt: 200,
          currentVersion: "0.2.118",
          latestVersion: "1.0.0",
        },
      });
      registerSettingsIpcHandlers(service);

      await expect(handlers.get(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL)?.(
        {},
        {
          action: "dismiss",
          backendId: "acp:grok",
          latestVersion: "0.2.119",
        },
      )).resolves.toEqual({ applied: false });
      const response = await handlers.get(
        ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL,
      )?.(
        {},
        {
          action: "snooze",
          backendId: "acp:grok",
          latestVersion: "1.0.0",
        },
      ) as { applied: boolean; update: { snoozedUntil?: number } };

      expect(response.applied).toBe(true);
      expect(response.update.snoozedUntil).toBeGreaterThan(Date.now());
      expect(
        store.getInstalledAgent("acp:grok")?.update?.snoozedUntil,
      ).toBe(response.update.snoozedUntil);
    } finally {
      disposeAppState();
    }
  });

  // The wizard PR (#491) calls this IPC the moment the operator picks
  // a Codex profile model. The handler must (1) persist the wizard
  // signal idempotently, (2) fire the same thread-list prefetch the
  // startup path would have done, and (3) honor `connect: false` for
  // the skip path.
  describe("completeOnboardingCodexBootstrap", () => {
    async function setupOnboardingHandler(initialConfig?: string): Promise<{
      configPath: string;
      onConfigPatchWritten: ReturnType<typeof vi.fn>;
    }> {
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "pwragent-onboarding-ipc-"),
      );
      tempRoots.push(tempRoot);
      const configPath = path.join(tempRoot, "config.toml");
      if (initialConfig !== undefined) {
        fs.writeFileSync(configPath, initialConfig, "utf8");
      }
      const service = new DesktopSettingsService({
        configPath,
        env: {},
        secretStore: new MemoryDesktopSecretStore(),
      });
      const onConfigPatchWritten = vi.fn(async () => undefined);
      const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
      registerSettingsIpcHandlers(service, { onConfigPatchWritten });
      return { configPath, onConfigPatchWritten };
    }

    it("persists the wizard signal and fires the thread-list prefetch", async () => {
      const { configPath, onConfigPatchWritten } =
        await setupOnboardingHandler(
          ["[onboarding]", "completed = false", ""].join("\n"),
        );
      const { ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL } = await import(
        "../../shared/ipc"
      );

      const response = (await handlers.get(
        ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
      )?.({})) as { connectInitiated: boolean };

      const onDisk = fs.readFileSync(configPath, "utf8");
      expect(onDisk).toContain("completed = true");
      expect(onDisk).toContain('completed_source = "wizard"');
      // Fire-and-forget prefetch; flush the microtask queue so the
      // promise chain inside the handler has a chance to schedule it.
      await new Promise((resolve) => setImmediate(resolve));
      expect(listThreadsMock).toHaveBeenCalledExactlyOnceWith({
        callerReason: "onboarding-bootstrap",
      });
      expect(listBackendsMock).toHaveBeenCalledExactlyOnceWith(
        { includeUnavailable: true, refreshModels: true },
        expect.objectContaining({ intent: "setup-user-action" }),
      );
      expect(response.connectInitiated).toBe(true);
      expect(onConfigPatchWritten).toHaveBeenCalledTimes(1);
    });

    it("skips the prefetch when connect = false (skip path)", async () => {
      const { configPath } = await setupOnboardingHandler(
        ["[onboarding]", "completed = false", ""].join("\n"),
      );
      const { ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL } = await import(
        "../../shared/ipc"
      );

      const response = (await handlers.get(
        ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
      )?.({}, { connect: false })) as { connectInitiated: boolean };

      expect(fs.readFileSync(configPath, "utf8")).toContain("completed = true");
      await new Promise((resolve) => setImmediate(resolve));
      expect(listBackendsMock).not.toHaveBeenCalled();
      expect(listThreadsMock).not.toHaveBeenCalled();
      expect(response.connectInitiated).toBe(false);
    });

    it("is idempotent — calling twice does not double-write or double-prefetch on a no-op", async () => {
      // Already-completed config: the patch writer detects the no-op
      // and skips disk I/O entirely, but the handler still fires the
      // prefetch (the wizard might be re-triggering bootstrap because
      // the renderer lost its prior state).
      const { configPath } = await setupOnboardingHandler(
        [
          "[onboarding]",
          "completed = true",
          'completed_source = "wizard"',
          "",
        ].join("\n"),
      );
      const { ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL } = await import(
        "../../shared/ipc"
      );
      const originalBytes = fs.readFileSync(configPath, "utf8");

      await handlers.get(ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL)?.({});
      await handlers.get(ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL)?.({});

      expect(fs.readFileSync(configPath, "utf8")).toBe(originalBytes);
      await new Promise((resolve) => setImmediate(resolve));
      expect(listThreadsMock).toHaveBeenCalledTimes(2);
      expect(listBackendsMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("refreshCodexDiscovery runtime invalidation", () => {
    async function setupCodexDiscoveryHandler(params: {
      codexConfig?: string;
      before?: { command?: string; version?: string };
      after?: { command: string; version: string };
    }) {
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "pwragent-codex-refresh-ipc-"),
      );
      tempRoots.push(tempRoot);
      const codexHome = path.join(tempRoot, "codex");
      if (params.codexConfig) {
        fs.mkdirSync(codexHome);
        fs.writeFileSync(path.join(codexHome, "config.toml"), params.codexConfig);
      }
      const service = new DesktopSettingsService({
        configPath: path.join(tempRoot, "config.toml"),
        env: { CODEX_HOME: codexHome },
        secretStore: new MemoryDesktopSecretStore(),
      });
      const base = await service.readSettingsProjection();
      vi.spyOn(service, "readSelectedCodexSelection").mockReturnValue(
        params.before ?? {},
      );
      const refreshCodexDiscovery = vi.spyOn(service, "refreshCodexDiscovery").mockResolvedValue({
        ...base,
        models: {
          ...base.models,
          codex: {
            ...base.models.codex,
            discovery: params.after
              ? {
                  selectedCommand: params.after.command,
                  candidates: [{
                    command: params.after.command,
                    source: "path",
                    executable: true,
                    selected: true,
                    version: params.after.version,
                  }],
                }
              : { candidates: [] },
          },
        },
      });
      const { registerSettingsIpcHandlers } = await import("../shell/ipc/settings");
      const { SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL } = await import("../../shared/ipc");
      registerSettingsIpcHandlers(service);
      invalidateProviderRuntimeSelectionsMock.mockClear();
      return {
        channel: SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
        service,
        tempRoot,
        refreshCodexDiscovery,
      };
    }

    it("invalidates Codex runtime when installOpenAiCodex or discovery selects a new binary or version", async () => {
      const { channel } = await setupCodexDiscoveryHandler({
        before: { command: "/opt/homebrew/bin/codex", version: "0.150.0" },
        after: {
          command: "/Users/me/.pwragent/runtimes/openai-codex/0.165.0/bin/codex",
          version: "0.165.0",
        },
      });

      await handlers.get(channel)?.({}, {
        discoveryIntent: "setup-user-action",
        installOpenAiCodex: true,
      });

      expect(invalidateProviderRuntimeSelectionsMock).toHaveBeenCalledTimes(1);
      expect(invalidateProviderRuntimeSelectionsMock).toHaveBeenCalledWith({
        acp: false,
        codex: true,
      });
    });

    it("invalidates Codex runtime when discovery detects a newer version at the same path", async () => {
      const { channel } = await setupCodexDiscoveryHandler({
        before: { command: "/opt/homebrew/bin/codex", version: "0.150.0" },
        after: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
      });

      await handlers.get(channel)?.({}, {
        discoveryIntent: "setup-user-action",
      });

      expect(invalidateProviderRuntimeSelectionsMock).toHaveBeenCalledTimes(1);
      expect(invalidateProviderRuntimeSelectionsMock).toHaveBeenCalledWith({
        acp: false,
        codex: true,
      });
    });

    it("does not clear a cached unavailable Codex summary when the binary and version are unchanged", async () => {
      const { channel } = await setupCodexDiscoveryHandler({
        before: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
        after: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
      });
      listBackendsMock.mockResolvedValueOnce({
        backends: [{
          kind: "codex",
          available: false,
          unavailableReason: "Codex app-server exited.",
        }],
        fetchedAt: 1,
      });

      await handlers.get(channel)?.({}, {
        discoveryIntent: "setup-user-action",
      });

      expect(invalidateProviderRuntimeSelectionsMock).not.toHaveBeenCalled();
    });

    it("does not disturb a healthy unchanged Codex runtime on refresh", async () => {
      const { channel } = await setupCodexDiscoveryHandler({
        before: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
        after: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
      });
      listBackendsMock.mockResolvedValueOnce({
        backends: [{ kind: "codex", available: true }],
        fetchedAt: 1,
      });

      await handlers.get(channel)?.({}, {
        discoveryIntent: "setup-user-action",
      });

      expect(invalidateProviderRuntimeSelectionsMock).not.toHaveBeenCalled();
    });

    it("isolates local harness setup, progress, and update handlers from federation viewer windows", async () => {
      const { channel, service, tempRoot, refreshCodexDiscovery } = await setupCodexDiscoveryHandler({
        codexConfig: "[model_providers.fixture]\nbase_url = \"http://127.0.0.1:18080/v1\"\n",
        before: { command: "/opt/homebrew/bin/codex", version: "0.150.0" },
        after: { command: "/opt/homebrew/bin/codex", version: "0.165.0" },
      });
      vi.stubEnv("PWRAGENT_HOME", tempRoot);
      const { disposeAppState, initializeAppState } = await import("../state/app-state");
      const { AcpAgentService } = await import("../acp/acp-agent-service");
      const { createManagedRuntimeProgressReporter } = await import("../managed-runtime-progress");
      const { registerFederationWindowWebContents } = await import("../shell/federation-window-registry");
      const {
        ACP_AGENTS_LIST_CHANNEL,
        ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL,
        MANAGED_RUNTIME_PROGRESS_READ_CHANNEL,
        PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL,
        PROVIDER_CATALOG_REFRESH_READ_CHANNEL,
        PROVIDER_CATALOG_REFRESH_START_CHANNEL,
        SETTINGS_MANAGED_GIT_ACTION_CHANNEL,
        SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL,
        SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL,
        SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL,
        SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL,
      } = await import("../../shared/ipc");

      initializeAppState("bootstrap");
      const progress = createManagedRuntimeProgressReporter("grok");
      const unregister = registerFederationWindowWebContents(9123, {
        scope: "remote",
        instanceId: "pwr_m4_mini",
      });
      const viewerEvent = { sender: { id: 9123 } };
      const localEvent = { sender: { id: 9124 } };
      try {
        const store = new AcpAgentService();
        store.upsertInstalledAgent({
          backendId: "acp:grok",
          registryId: "grok",
          name: "Grok",
          version: "1.0.103",
          distributionKind: "local",
          distributionSource: "grok agent stdio",
          installStatus: "installed",
          authStatus: "not-required",
          verificationStatus: "not-applicable",
          allowlistRuleId: "local-grok-cli",
          installedAt: 1000,
          updatedAt: 1000,
          activeCommand: "/Users/me/.grok/bin/grok",
          launchDescriptor: {
            backendId: "acp:grok",
            registryId: "grok",
            distributionKind: "local",
            command: "/Users/me/.grok/bin/grok",
            args: ["agent", "stdio"],
            env: { NO_COLOR: "1" },
          },
          update: {
            status: "available",
            checkedAt: 1000,
            currentVersion: "1.0.103",
            latestVersion: "1.0.104",
          },
        });
        progress.downloading("1.0.104", 1024);
        const trackTags = {
          latestTag: "codex-v0.165.0",
          prereleaseTag: "codex-v0.166.0-alpha.1",
          observedAt: 1234,
        };
        const readTrackTags = vi
          .spyOn(service, "readManagedCodexTrackTags")
          .mockResolvedValue(trackTags);

        // Remote viewer receives empty/refused answers without mutating or calling local state.
        await expect(
          handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(viewerEvent, { refresh: false }),
        ).resolves.toEqual({ fetchedAt: 0, entries: [] });
        await expect(
          handlers.get(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL)?.(viewerEvent, {
            action: "dismiss",
            backendId: "acp:grok",
            latestVersion: "1.0.104",
          }),
        ).resolves.toEqual({ applied: false });
        expect(store.getInstalledAgent("acp:grok")?.update?.dismissedAt).toBeUndefined();
        expect(handlers.get(MANAGED_RUNTIME_PROGRESS_READ_CHANNEL)?.(viewerEvent)).toEqual([]);
        await expect(
          handlers.get(SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL)?.(viewerEvent),
        ).resolves.toBeUndefined();
        expect(readTrackTags).not.toHaveBeenCalled();
        await expect(
          handlers.get(channel)?.(viewerEvent, {
            discoveryIntent: "settings-user-action",
            installOpenAiCodex: true,
          }),
        ).rejects.toThrow("A remote window cannot refresh or install this machine's Codex.");
        expect(refreshCodexDiscovery).not.toHaveBeenCalled();

        // Additional local-only provider-catalog, Git, and Codex provider-import channels
        // are also refused or return empty results for remote viewer windows.
        // Start a real active provider-catalog refresh from localEvent so removing the
        // remote-viewer guards on READ or CANCEL would expose or cancel the live run.
        let releaseCatalogRefresh: (() => void) | undefined;
        listBackendsMock.mockImplementationOnce(
          async () =>
            await new Promise<{ backends: []; fetchedAt: number }>((resolve) => {
              releaseCatalogRefresh = () => resolve({ backends: [], fetchedAt: 1 });
            }),
        );
        const refreshGitDiscovery = vi.spyOn(service, "refreshGitDiscovery");
        const managedGitAction = vi.spyOn(service, "managedGitAction");
        const refreshProviderCatalogs = vi.spyOn(service, "refreshCodexModelProviderCatalogs");
        const readCodexProfiles = vi.spyOn(service, "readCodexProfiles").mockReturnValue({
          profileRoot: path.join(tempRoot, "profiles"),
          effectiveCodexHome: path.join(tempRoot, "codex"),
          profiles: [],
        });

        const activeRefresh = (await handlers.get(PROVIDER_CATALOG_REFRESH_START_CHANNEL)?.(
          localEvent,
        )) as { runId: number; status: string };
        expect(activeRefresh.status).toBe("running");

        await expect(
          handlers.get(PROVIDER_CATALOG_REFRESH_START_CHANNEL)?.(viewerEvent),
        ).rejects.toThrow("A remote window cannot refresh this machine's provider catalog.");
        await expect(
          handlers.get(PROVIDER_CATALOG_REFRESH_READ_CHANNEL)?.(viewerEvent),
        ).resolves.toEqual({});
        await expect(
          handlers.get(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL)?.(viewerEvent, {
            runId: activeRefresh.runId,
          }),
        ).resolves.toEqual({});
        // Local window still sees the active running refresh, proving viewer CANCEL was a no-op.
        await expect(
          handlers.get(PROVIDER_CATALOG_REFRESH_READ_CHANNEL)?.(localEvent),
        ).resolves.toEqual({
          state: expect.objectContaining({
            runId: activeRefresh.runId,
            status: "running",
          }),
        });
        // Positive control: local window cancels the active refresh cleanly.
        await expect(
          handlers.get(PROVIDER_CATALOG_REFRESH_CANCEL_CHANNEL)?.(localEvent, {
            runId: activeRefresh.runId,
          }),
        ).resolves.toEqual({
          state: expect.objectContaining({
            runId: activeRefresh.runId,
            status: "cancelled",
          }),
        });
        releaseCatalogRefresh?.();

        await expect(
          handlers.get(SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL)?.(viewerEvent),
        ).rejects.toThrow("A remote window cannot refresh this machine's Git discovery.");
        await expect(
          handlers.get(SETTINGS_MANAGED_GIT_ACTION_CHANNEL)?.(viewerEvent, { action: "cancel" }),
        ).rejects.toThrow("A remote window cannot update or manage this machine's Git.");
        await expect(
          handlers.get(SETTINGS_REFRESH_CODEX_MODEL_PROVIDER_CATALOGS_CHANNEL)?.(viewerEvent, {}),
        ).rejects.toThrow("A remote window cannot refresh this machine's Codex model providers.");
        await expect(
          handlers.get(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL)?.(viewerEvent),
        ).resolves.toEqual({ candidates: [], skipped: [] });
        expect(readCodexProfiles).not.toHaveBeenCalled();
        expect(refreshGitDiscovery).not.toHaveBeenCalled();
        expect(managedGitAction).not.toHaveBeenCalled();
        expect(refreshProviderCatalogs).not.toHaveBeenCalled();

        // Positive control: local sender invokes Codex profile discovery for import scan.
        await expect(
          handlers.get(SETTINGS_SCAN_CODEX_MODEL_PROVIDER_IMPORTS_CHANNEL)?.(localEvent),
        ).resolves.toMatchObject({
          candidates: [{ sourceId: "fixture", baseUrl: "http://127.0.0.1:18080/v1", local: true }],
          skipped: [],
        });
        expect(readCodexProfiles).toHaveBeenCalledTimes(1);

        // A local sender against the same seeded state observes all five non-empty results.
        const localAgents = (await handlers.get(ACP_AGENTS_LIST_CHANNEL)?.(localEvent, {
          refresh: false,
        })) as { entries: Array<{ backendId: string }> };
        expect(localAgents.entries.some((entry) => entry.backendId === "acp:grok")).toBe(true);
        expect(handlers.get(MANAGED_RUNTIME_PROGRESS_READ_CHANNEL)?.(localEvent)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ runtime: "grok", phase: "downloading", tag: "1.0.104" }),
          ]),
        );
        await expect(
          handlers.get(SETTINGS_READ_MANAGED_CODEX_TRACK_TAGS_CHANNEL)?.(localEvent),
        ).resolves.toEqual(trackTags);
        expect(readTrackTags).toHaveBeenCalledTimes(1);
        await expect(
          handlers.get(ACP_AGENT_UPDATE_ACKNOWLEDGE_CHANNEL)?.(localEvent, {
            action: "dismiss",
            backendId: "acp:grok",
            latestVersion: "1.0.104",
          }),
        ).resolves.toMatchObject({
          applied: true,
          update: { dismissedAt: expect.any(Number) },
        });
        await expect(
          handlers.get(channel)?.(localEvent, {
            discoveryIntent: "settings-user-action",
            installOpenAiCodex: true,
          }),
        ).resolves.toHaveProperty("snapshot");
        expect(refreshCodexDiscovery).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
        progress.idle();
        disposeAppState();
      }
    });
  });
});
